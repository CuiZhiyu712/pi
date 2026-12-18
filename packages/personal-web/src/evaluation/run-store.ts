// Persists validated evaluation run records and per-run fail-closed leases.

import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { link, lstat, mkdir, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isOpikUuid, normalizeEvaluationTarget, validateOpikVersionHash } from "../platforms/opik-evaluation.ts";
import type {
	EvaluationRunItemRecord,
	EvaluationRunItemState,
	EvaluationRunRecord,
	EvaluationRunState,
	EvaluationTarget,
} from "./types.ts";

const runLimitBytes = 4 * 1024 * 1024;
const predictionLimitBytes = 8 * 1024;
const runIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hashPattern = /^[a-f0-9]{64}$/;
const invalidRecordMessage = "Evaluation run record is invalid or corrupted";

export type EvaluationRunRead =
	| { kind: "missing" }
	| { kind: "ready"; record: EvaluationRunRecord }
	| { kind: "recovery_required"; record: EvaluationRunRecord; leasePath: string };

/** Reports whether exclusive publication created a run or found an existing record. */
export type EvaluationRunCreateResult =
	| { kind: "created"; record: EvaluationRunRecord }
	| { kind: "existing"; inspection: Exclude<EvaluationRunRead, { kind: "missing" }> };

/** Represents a lease created by one store instance and released only by its owner. */
export interface EvaluationRunLease {
	runId: string;
	release(): Promise<void>;
}

/** Stores evaluation records below the server-owned Opik evaluation directory. */
export class EvaluationRunStore {
	private readonly directory: string;
	private readonly leases = new WeakSet<EvaluationRunLease>();

	constructor(agentDir: string) {
		this.directory = join(agentDir, "platforms", "opik", "evaluations");
	}

	/** Publishes a new run record atomically without replacing an existing run ID. */
	async create(record: EvaluationRunRecord): Promise<void> {
		const result = await this.publishRecord(record);
		if (result === "existing") throw new Error("Evaluation run already exists");
	}

	/** Creates one run record or reads the record that already owns its run ID. */
	async createOrRead(record: EvaluationRunRecord): Promise<EvaluationRunCreateResult> {
		const result = await this.publishRecord(record);
		if (result === "created") return { kind: "created", record };
		const inspection = await this.read(record.runId);
		if (inspection.kind === "missing") throw new Error("Evaluation run disappeared during creation");
		return { kind: "existing", inspection };
	}

	/** Reads one run and reports an existing lease without guessing its owner. */
	async read(runId: string): Promise<EvaluationRunRead> {
		const record = await this.readRecord(runId);
		if (!record) return { kind: "missing" };
		const leasePath = this.leasePath(runId);
		try {
			await lstat(leasePath);
			return { kind: "recovery_required", record, leasePath };
		} catch (error) {
			if (!isNodeError(error, "ENOENT")) throw new Error("Evaluation run lease could not be inspected");
			return { kind: "ready", record };
		}
	}

	private async publishRecord(record: EvaluationRunRecord): Promise<"created" | "existing"> {
		assertRunId(record.runId);
		const content = JSON.stringify(record);
		this.validateSize(content);
		await mkdir(this.directory, { recursive: true, mode: 0o700 });
		const path = this.recordPath(record.runId);
		const temporary = `${path}.${randomUUID()}.tmp`;
		try {
			await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
			try {
				await link(temporary, path);
				return "created";
			} catch (error) {
				if (isNodeError(error, "EEXIST")) return "existing";
				throw new Error("Evaluation run could not be created");
			}
		} finally {
			await rm(temporary, { force: true }).catch(() => undefined);
		}
	}

	/** Lists persisted records in creation order and surfaces every unknown lease. */
	async list(): Promise<EvaluationRunRead[]> {
		let entries: Dirent[];
		try {
			entries = await readdir(this.directory, { withFileTypes: true });
		} catch (error) {
			if (isNodeError(error, "ENOENT")) return [];
			throw new Error("Evaluation runs could not be listed");
		}
		const runIds = entries
			.filter(
				(entry) => entry.isFile() && entry.name.endsWith(".json") && runIdPattern.test(entry.name.slice(0, -5)),
			)
			.map((entry) => entry.name.slice(0, -5));
		const records = await Promise.all(runIds.map((runId) => this.read(runId)));
		return records.sort((left, right) => {
			if (left.kind === "missing") return 1;
			if (right.kind === "missing") return -1;
			return (
				left.record.createdAt.localeCompare(right.record.createdAt) ||
				left.record.runId.localeCompare(right.record.runId)
			);
		});
	}

	/** Acquires one exclusive lease or refuses to take over an existing lease. */
	async acquireLease(runId: string): Promise<EvaluationRunLease> {
		if (!runIdPattern.test(runId)) throw new Error("Evaluation run ID is invalid");
		if (!(await this.readRecord(runId))) throw new Error("Evaluation run does not exist");
		const path = this.leasePath(runId);
		try {
			await writeFile(path, "", { flag: "wx", mode: 0o600 });
		} catch (error) {
			if (isNodeError(error, "EEXIST")) throw new Error("Evaluation run lease already exists");
			throw new Error("Evaluation run lease could not be acquired");
		}
		let lease: EvaluationRunLease;
		lease = {
			runId,
			release: async () => {
				if (!this.leases.has(lease)) return;
				try {
					await unlink(path);
				} catch (error) {
					if (!isNodeError(error, "ENOENT")) throw new Error("Evaluation run lease could not be released");
				}
				this.leases.delete(lease);
			},
		};
		this.leases.add(lease);
		return lease;
	}

	/** Reads a record while verifying the caller still holds its in-process lease capability. */
	async readOwned(runId: string, lease: EvaluationRunLease): Promise<EvaluationRunRecord | null> {
		this.assertLease(runId, lease);
		return this.readRecord(runId);
	}

	/** Atomically replaces a record after validating its immutable identity and held lease. */
	async update(record: EvaluationRunRecord, lease: EvaluationRunLease): Promise<void> {
		assertRunId(record.runId);
		this.assertLease(record.runId, lease);
		const content = JSON.stringify(record);
		this.validateSize(content);
		const existing = await this.readRecord(record.runId);
		if (!existing) throw new Error("Evaluation run does not exist");
		assertSameIdentity(existing, record);
		await this.assertLeaseFile(lease);
		const path = this.recordPath(record.runId);
		const temporary = `${path}.${randomUUID()}.tmp`;
		try {
			await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
			await rename(temporary, path);
		} catch {
			throw new Error("Evaluation run could not be updated");
		} finally {
			await rm(temporary, { force: true }).catch(() => undefined);
		}
	}

	private async readRecord(runId: string): Promise<EvaluationRunRecord | null> {
		if (!runIdPattern.test(runId)) throw new Error("Evaluation run ID is invalid");
		const path = this.recordPath(runId);
		try {
			const metadata = await lstat(path);
			if (!metadata.isFile() || metadata.size > runLimitBytes) throw new Error(invalidRecordMessage);
			const raw = await readFile(path, "utf8");
			if (Buffer.byteLength(raw, "utf8") > runLimitBytes) throw new Error(invalidRecordMessage);
			const value: unknown = JSON.parse(raw);
			return parseRunRecord(value, runId);
		} catch (error) {
			if (isNodeError(error, "ENOENT")) return null;
			if (error instanceof Error && error.message === invalidRecordMessage) throw error;
			throw new Error(invalidRecordMessage);
		}
	}

	private assertLease(runId: string, lease: EvaluationRunLease): void {
		if (lease.runId !== runId || !this.leases.has(lease))
			throw new Error("Evaluation run update requires its active lease");
	}

	private async assertLeaseFile(lease: EvaluationRunLease): Promise<void> {
		try {
			const metadata = await lstat(this.leasePath(lease.runId));
			if (!metadata.isFile()) throw new Error();
		} catch {
			throw new Error("Evaluation run lease is no longer present");
		}
	}

	private validateSize(content: string): void {
		if (Buffer.byteLength(content, "utf8") > runLimitBytes)
			throw new Error("Evaluation run record exceeds the 4 MiB size limit");
	}

	private recordPath(runId: string): string {
		return join(this.directory, `${runId}.json`);
	}

	private leasePath(runId: string): string {
		return join(this.directory, `${runId}.lease`);
	}
}

function parseRunRecord(value: unknown, expectedId: string): EvaluationRunRecord {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, [
			"schemaVersion",
			"runId",
			"snapshotId",
			"contentHash",
			"target",
			"datasetId",
			"datasetName",
			"projectId",
			"projectName",
			"versionId",
			"versionHash",
			"runner",
			"evaluator",
			"createdAt",
			"deadlineAt",
			"state",
			"items",
		]) ||
		value.schemaVersion !== 1 ||
		value.runId !== expectedId ||
		!runIdPattern.test(expectedId) ||
		typeof value.snapshotId !== "string" ||
		!hashPattern.test(value.snapshotId) ||
		typeof value.contentHash !== "string" ||
		!hashPattern.test(value.contentHash) ||
		!isRecord(value.target) ||
		!hasExactKeys(value.target, ["url", "workspace"]) ||
		typeof value.target.url !== "string" ||
		typeof value.target.workspace !== "string" ||
		!isOpikUuid(value.datasetId) ||
		!isNonEmptyString(value.datasetName) ||
		!isOpikUuid(value.projectId) ||
		!isNonEmptyString(value.projectName) ||
		!isOpikUuid(value.versionId) ||
		typeof value.versionHash !== "string" ||
		!isNonEmptyString(value.versionHash) ||
		!isRecord(value.runner) ||
		!hasExactKeys(value.runner, ["kind", "version"]) ||
		value.runner.kind !== "pi-sdk-faux" ||
		value.runner.version !== 1 ||
		!isRecord(value.evaluator) ||
		!hasExactKeys(value.evaluator, ["kind", "version"]) ||
		value.evaluator.kind !== "exact_match" ||
		value.evaluator.version !== 1 ||
		typeof value.createdAt !== "string" ||
		!isIsoTimestamp(value.createdAt) ||
		(value.deadlineAt !== null && (typeof value.deadlineAt !== "string" || !isIsoTimestamp(value.deadlineAt))) ||
		!Array.isArray(value.items)
	)
		throw new Error(invalidRecordMessage);
	let target: EvaluationTarget;
	try {
		target = normalizeEvaluationTarget({ url: value.target.url, workspace: value.target.workspace });
		validateOpikVersionHash(value.versionHash);
	} catch {
		throw new Error(invalidRecordMessage);
	}
	if (target.url !== value.target.url || target.workspace !== value.target.workspace)
		throw new Error(invalidRecordMessage);
	if (value.deadlineAt !== null && Date.parse(value.deadlineAt) <= Date.parse(value.createdAt))
		throw new Error(invalidRecordMessage);
	if (value.items.length > 200) throw new Error(invalidRecordMessage);
	const items: EvaluationRunItemRecord[] = [];
	const sampleIds = new Set<string>();
	for (const item of value.items) {
		const parsed = parseItemRecord(item);
		if (sampleIds.has(parsed.sampleId)) throw new Error(invalidRecordMessage);
		sampleIds.add(parsed.sampleId);
		items.push(parsed);
	}
	const state = parseRunState(value.state);
	if (!state || !validRunSemantics(state, items, value.deadlineAt)) throw new Error(invalidRecordMessage);
	return {
		schemaVersion: 1,
		runId: expectedId,
		snapshotId: value.snapshotId,
		contentHash: value.contentHash,
		target,
		datasetId: value.datasetId,
		datasetName: value.datasetName,
		projectId: value.projectId,
		projectName: value.projectName,
		versionId: value.versionId,
		versionHash: value.versionHash,
		runner: { kind: "pi-sdk-faux", version: 1 },
		evaluator: { kind: "exact_match", version: 1 },
		createdAt: value.createdAt,
		deadlineAt: value.deadlineAt,
		state,
		items,
	};
}

function parseItemRecord(value: unknown): EvaluationRunItemRecord {
	if (!isRecord(value) || !hasExactKeys(value, ["sampleId", "state"]) || !isOpikUuid(value.sampleId))
		throw new Error(invalidRecordMessage);
	const state = parseItemState(value.state);
	if (!state) throw new Error(invalidRecordMessage);
	return { sampleId: value.sampleId, state };
}

function parseItemState(value: unknown): EvaluationRunItemState | null {
	if (!isRecord(value) || typeof value.kind !== "string") return null;
	switch (value.kind) {
		case "pending":
			return hasExactKeys(value, ["kind"]) ? { kind: "pending" } : null;
		case "running":
			return hasExactKeys(value, ["kind", "startedAt"]) && isIsoTimestamp(value.startedAt)
				? { kind: "running", startedAt: value.startedAt }
				: null;
		case "scored": {
			const startedAt = value.startedAt;
			return hasExactKeys(value, ["kind", "output", "score", "durationMs"], ["startedAt"]) &&
				isOptionalStartedAt(startedAt) &&
				typeof value.output === "string" &&
				Buffer.byteLength(value.output, "utf8") <= predictionLimitBytes &&
				(value.score === 0 || value.score === 1) &&
				isDuration(value.durationMs)
				? {
						kind: "scored",
						output: value.output,
						score: value.score,
						durationMs: value.durationMs,
						...(startedAt === undefined ? {} : { startedAt }),
					}
				: null;
		}
		case "task_failed": {
			const startedAt = value.startedAt;
			return hasExactKeys(value, ["kind", "code"], ["durationMs", "startedAt"]) &&
				(value.code === "invalid_input" || value.code === "output_too_large") &&
				(value.durationMs === undefined || isDuration(value.durationMs)) &&
				isOptionalStartedAt(startedAt)
				? {
						kind: "task_failed",
						code: value.code,
						...(value.durationMs === undefined ? {} : { durationMs: value.durationMs }),
						...(startedAt === undefined ? {} : { startedAt }),
					}
				: null;
		}
		case "infrastructure_failed": {
			const startedAt = value.startedAt;
			return hasExactKeys(value, ["kind", "code"], ["durationMs", "startedAt"]) &&
				isInfrastructureCode(value.code) &&
				(value.durationMs === undefined || isDuration(value.durationMs)) &&
				isOptionalStartedAt(startedAt)
				? {
						kind: "infrastructure_failed",
						code: value.code,
						...(value.durationMs === undefined ? {} : { durationMs: value.durationMs }),
						...(startedAt === undefined ? {} : { startedAt }),
					}
				: null;
		}
		case "cancelled": {
			const startedAt = value.startedAt;
			return hasExactKeys(value, ["kind"], ["durationMs", "startedAt"]) &&
				(value.durationMs === undefined || isDuration(value.durationMs)) &&
				isOptionalStartedAt(startedAt)
				? {
						kind: "cancelled",
						...(value.durationMs === undefined ? {} : { durationMs: value.durationMs }),
						...(startedAt === undefined ? {} : { startedAt }),
					}
				: null;
		}
		case "interrupted": {
			const startedAt = value.startedAt;
			return hasExactKeys(value, ["kind", "reason"], ["durationMs", "startedAt"]) &&
				isInterruptionReason(value.reason) &&
				(value.durationMs === undefined || isDuration(value.durationMs)) &&
				isOptionalStartedAt(startedAt)
				? {
						kind: "interrupted",
						reason: value.reason,
						...(value.durationMs === undefined ? {} : { durationMs: value.durationMs }),
						...(startedAt === undefined ? {} : { startedAt }),
					}
				: null;
		}
		default:
			return null;
	}
}

function parseRunState(value: unknown): EvaluationRunState | null {
	if (!isRecord(value) || typeof value.kind !== "string") return null;
	switch (value.kind) {
		case "pending":
			return hasExactKeys(value, ["kind"]) ? { kind: "pending" } : null;
		case "running":
			return hasExactKeys(value, ["kind"]) ? { kind: "running" } : null;
		case "completed":
			return hasExactKeys(value, ["kind"]) ? { kind: "completed" } : null;
		case "failed":
			return hasExactKeys(value, ["kind", "code"]) && isInfrastructureCode(value.code)
				? { kind: "failed", code: value.code }
				: null;
		case "cancelled":
			return hasExactKeys(value, ["kind"]) ? { kind: "cancelled" } : null;
		case "interrupted":
			return hasExactKeys(value, ["kind", "reason"]) && isRunInterruptionReason(value.reason)
				? { kind: "interrupted", reason: value.reason }
				: null;
		default:
			return null;
	}
}

function validRunSemantics(
	state: EvaluationRunState,
	items: EvaluationRunItemRecord[],
	deadlineAt: string | null,
): boolean {
	const runningCount = items.filter((item) => item.state.kind === "running").length;
	if (runningCount > 1) return false;
	if (state.kind === "pending") return deadlineAt === null && items.every((item) => item.state.kind === "pending");
	if (deadlineAt === null) return false;
	if (state.kind === "running") return true;
	if (runningCount > 0) return false;
	if (state.kind === "interrupted" && state.reason === "remote_results_unresolved") return true;
	let firstInterruptedReason: "process_restarted" | "deadline_exceeded" | null = null;
	let firstInfrastructureCode: "runner_initialization_failed" | "provider_failed" | "cleanup_failed" | null = null;
	let hasCancelledItem = false;
	let hasPendingItem = false;
	for (const item of items) {
		switch (item.state.kind) {
			case "interrupted":
				firstInterruptedReason ??= item.state.reason;
				break;
			case "infrastructure_failed":
				firstInfrastructureCode ??= item.state.code;
				break;
			case "cancelled":
				hasCancelledItem = true;
				break;
			case "pending":
				hasPendingItem = true;
				break;
		}
	}
	if (firstInterruptedReason !== null) return state.kind === "interrupted" && state.reason === firstInterruptedReason;
	if (firstInfrastructureCode !== null) return state.kind === "failed" && state.code === firstInfrastructureCode;
	if (hasCancelledItem) return state.kind === "cancelled";
	if (hasPendingItem)
		return state.kind === "cancelled" || (state.kind === "interrupted" && state.reason === "deadline_exceeded");
	return state.kind === "completed";
}

function assertSameIdentity(left: EvaluationRunRecord, right: EvaluationRunRecord): void {
	if (
		left.runId !== right.runId ||
		left.snapshotId !== right.snapshotId ||
		left.contentHash !== right.contentHash ||
		left.target.url !== right.target.url ||
		left.target.workspace !== right.target.workspace ||
		left.datasetId !== right.datasetId ||
		left.datasetName !== right.datasetName ||
		left.projectId !== right.projectId ||
		left.projectName !== right.projectName ||
		left.versionId !== right.versionId ||
		left.versionHash !== right.versionHash ||
		left.runner.kind !== right.runner.kind ||
		left.runner.version !== right.runner.version ||
		left.evaluator.kind !== right.evaluator.kind ||
		left.evaluator.version !== right.evaluator.version ||
		left.createdAt !== right.createdAt ||
		(left.deadlineAt !== null && left.deadlineAt !== right.deadlineAt) ||
		left.items.length !== right.items.length ||
		left.items.some((item, index) => item.sampleId !== right.items[index]?.sampleId)
	)
		throw new Error("Evaluation run snapshot or identity cannot be changed");
}

function hasExactKeys(value: Record<string, unknown>, required: string[], optional: string[] = []): boolean {
	const allowed = new Set([...required, ...optional]);
	return required.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => allowed.has(key));
}

function assertRunId(runId: string): void {
	if (!runIdPattern.test(runId)) throw new Error("Evaluation run ID is invalid");
}

function isInfrastructureCode(
	value: unknown,
): value is "runner_initialization_failed" | "provider_failed" | "cleanup_failed" {
	return value === "runner_initialization_failed" || value === "provider_failed" || value === "cleanup_failed";
}

function isInterruptionReason(value: unknown): value is "process_restarted" | "deadline_exceeded" {
	return value === "process_restarted" || value === "deadline_exceeded";
}

function isRunInterruptionReason(
	value: unknown,
): value is "process_restarted" | "deadline_exceeded" | "remote_results_unresolved" {
	return isInterruptionReason(value) || value === "remote_results_unresolved";
}

function isDuration(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isIsoTimestamp(value: unknown): value is string {
	if (typeof value !== "string") return false;
	const timestamp = new Date(value);
	return Number.isFinite(timestamp.valueOf()) && timestamp.toISOString() === value;
}

function isOptionalStartedAt(value: unknown): value is string | undefined {
	return value === undefined || isIsoTimestamp(value);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNodeError(error: unknown, code: string): boolean {
	// Node filesystem errors cross the local file trust boundary here.
	return error instanceof Error && "code" in error && error.code === code;
}
