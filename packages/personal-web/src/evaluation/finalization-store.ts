// Persists the one immutable target status for an Opik experiment finalization.

import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { isOpikUuid, normalizeEvaluationTarget, validateOpikVersionHash } from "../platforms/opik-evaluation.ts";
import type { EvaluationRemoteRunIntent } from "./remote-run-store.ts";
import type { EvaluationDatasetSnapshot, EvaluationRunRecord, EvaluationTarget } from "./types.ts";

const intentLimitBytes = 16 * 1024;
const hashPattern = /^[a-f0-9]{64}$/;
const runIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const uuidV7Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const invalidIntentMessage = "Evaluation finalization intent is invalid or corrupted";

/** Names the terminal Opik status permanently bound to one local run. */
export type EvaluationExperimentTerminalStatus = "completed" | "failed" | "cancelled";

/** Binds a terminal status to the immutable local run, snapshot, target, and remote experiment. */
export interface EvaluationExperimentFinalizationIntent {
	kind: "experiment_finalization_intent";
	schemaVersion: 1;
	runId: string;
	runCreatedAt: string;
	deadlineAt: string;
	snapshotId: string;
	contentHash: string;
	target: EvaluationTarget;
	datasetId: string;
	projectId: string;
	versionId: string;
	versionHash: string;
	experimentId: string;
	status: EvaluationExperimentTerminalStatus;
	createdAt: string;
}

/** Reports whether the caller created the immutable intent or reused its matching winner. */
export type EvaluationExperimentFinalizationIntentResult =
	| { kind: "created"; intent: EvaluationExperimentFinalizationIntent }
	| { kind: "existing"; intent: EvaluationExperimentFinalizationIntent };

/** Stores and validates one immutable finalization intent per canonical run UUID. */
export class EvaluationFinalizationStore {
	private readonly directory: string;

	constructor(agentDir: string) {
		this.directory = join(agentDir, "platforms", "opik", "evaluations", "finalizations");
	}

	/** Creates the first terminal-status intent or reuses the identical immutable winner. */
	async createIntent(
		run: EvaluationRunRecord,
		snapshot: EvaluationDatasetSnapshot,
		remoteIntent: EvaluationRemoteRunIntent,
		status: EvaluationExperimentTerminalStatus,
	): Promise<EvaluationExperimentFinalizationIntentResult> {
		assertRunSnapshotRemoteBinding(run, snapshot, remoteIntent);
		const existing = await this.readIntent(run, snapshot, remoteIntent);
		if (existing) {
			if (existing.status !== status)
				throw new Error("Evaluation finalization status conflicts with its immutable intent");
			return { kind: "existing", intent: existing };
		}
		assertFirstFinalization(run, status);

		const intent: EvaluationExperimentFinalizationIntent = {
			kind: "experiment_finalization_intent",
			schemaVersion: 1,
			runId: run.runId.toLowerCase(),
			runCreatedAt: run.createdAt,
			deadlineAt: run.deadlineAt!,
			snapshotId: run.snapshotId,
			contentHash: run.contentHash,
			target: normalizeEvaluationTarget(run.target),
			datasetId: run.datasetId,
			projectId: run.projectId,
			versionId: run.versionId,
			versionHash: run.versionHash,
			experimentId: remoteIntent.experimentId,
			status,
			createdAt: new Date().toISOString(),
		};
		validateIntentShape(intent);
		if (Date.parse(intent.deadlineAt) <= Date.parse(intent.createdAt))
			throw new Error("Evaluation finalization deadline has expired");
		const path = this.intentPath(intent.runId);
		await mkdir(this.directory, { recursive: true, mode: 0o700 });
		const created = await publishImmutable(path, intent);
		const winner = await this.readIntent(run, snapshot, remoteIntent);
		if (!winner) throw new Error(invalidIntentMessage);
		assertSameIntentBinding(winner, intent);
		if (created && winner.createdAt !== intent.createdAt) throw new Error(invalidIntentMessage);
		return { kind: created ? "created" : "existing", intent: winner };
	}

	/** Reads an existing intent without re-deriving its status from the current aggregate state. */
	async readIntent(
		run: EvaluationRunRecord,
		snapshot: EvaluationDatasetSnapshot,
		remoteIntent: EvaluationRemoteRunIntent,
	): Promise<EvaluationExperimentFinalizationIntent | null> {
		assertRunSnapshotRemoteBinding(run, snapshot, remoteIntent);
		const intent = await readStoredFile(this.intentPath(run.runId), parseIntent);
		if (!intent) return null;
		assertIntentMatchesRun(intent, run, snapshot, remoteIntent);
		return intent;
	}

	private intentPath(runId: string): string {
		if (!isCanonicalRunId(runId)) throw new Error("Evaluation run ID is invalid");
		return join(this.directory, `${runId.toLowerCase()}.json`);
	}
}

function assertFirstFinalization(run: EvaluationRunRecord, status: EvaluationExperimentTerminalStatus): void {
	if (!matchesRunTerminalStatus(run, status))
		throw new Error("Evaluation finalization requires the matching terminal run status");
	if (run.deadlineAt === null) throw new Error("Evaluation finalization requires the original run deadline");
	if (Date.parse(run.deadlineAt) <= Date.now()) throw new Error("Evaluation finalization deadline has expired");
	if (run.items.some((item) => item.state.kind === "pending" || item.state.kind === "running"))
		throw new Error("Evaluation finalization requires every run item to be terminal");
}

function matchesRunTerminalStatus(run: EvaluationRunRecord, status: EvaluationExperimentTerminalStatus): boolean {
	switch (status) {
		case "completed":
			return run.state.kind === "completed";
		case "failed":
			return run.state.kind === "failed";
		case "cancelled":
			return run.state.kind === "cancelled";
	}
}

function validateIntentShape(intent: EvaluationExperimentFinalizationIntent): void {
	if (
		!isCanonicalRunId(intent.runId) ||
		!isIsoTimestamp(intent.runCreatedAt) ||
		!isIsoTimestamp(intent.deadlineAt) ||
		Date.parse(intent.deadlineAt) <= Date.parse(intent.runCreatedAt) ||
		!hashPattern.test(intent.snapshotId) ||
		!hashPattern.test(intent.contentHash) ||
		!uuidV7Pattern.test(intent.datasetId) ||
		!uuidV7Pattern.test(intent.projectId) ||
		!uuidV7Pattern.test(intent.versionId) ||
		!uuidV7Pattern.test(intent.experimentId) ||
		!isIsoTimestamp(intent.createdAt)
	)
		throw new Error(invalidIntentMessage);
	let target: EvaluationTarget;
	try {
		target = normalizeEvaluationTarget(intent.target);
		validateOpikVersionHash(intent.versionHash);
	} catch {
		throw new Error(invalidIntentMessage);
	}
	if (!sameTarget(target, intent.target)) throw new Error(invalidIntentMessage);
}

function assertRunSnapshotRemoteBinding(
	run: EvaluationRunRecord,
	snapshot: EvaluationDatasetSnapshot,
	remoteIntent: EvaluationRemoteRunIntent,
): void {
	if (
		!isCanonicalRunId(run.runId) ||
		!isIsoTimestamp(run.createdAt) ||
		run.deadlineAt === null ||
		!isIsoTimestamp(run.deadlineAt) ||
		Date.parse(run.deadlineAt) <= Date.parse(run.createdAt) ||
		!hashPattern.test(run.snapshotId) ||
		!hashPattern.test(run.contentHash) ||
		!hashPattern.test(snapshot.snapshotId) ||
		!hashPattern.test(snapshot.contentHash) ||
		run.runId.toLowerCase() !== remoteIntent.runId ||
		run.createdAt !== remoteIntent.runCreatedAt ||
		run.deadlineAt !== remoteIntent.deadlineAt ||
		run.snapshotId !== snapshot.snapshotId ||
		run.contentHash !== snapshot.contentHash ||
		run.snapshotId !== remoteIntent.snapshotId ||
		run.contentHash !== remoteIntent.snapshotContentHash ||
		run.items.length !== snapshot.itemsTotal ||
		run.items.length !== snapshot.itemIds.length ||
		snapshot.items.length !== snapshot.itemsTotal ||
		run.datasetId !== snapshot.datasetId ||
		run.datasetName !== snapshot.datasetName ||
		run.projectId !== snapshot.projectId ||
		run.projectName !== snapshot.projectName ||
		run.versionId !== snapshot.versionId ||
		run.versionHash !== snapshot.versionHash ||
		run.runner.kind !== remoteIntent.runner.kind ||
		run.runner.version !== remoteIntent.runner.version ||
		run.evaluator.kind !== remoteIntent.evaluator.kind ||
		run.evaluator.version !== remoteIntent.evaluator.version ||
		remoteIntent.experimentId !== remoteIntent.experimentId.toLowerCase() ||
		!uuidV7Pattern.test(remoteIntent.experimentId) ||
		!sameTarget(normalizeEvaluationTarget(run.target), snapshot.target) ||
		!sameTarget(normalizeEvaluationTarget(run.target), remoteIntent.target) ||
		run.items.some(
			(item, index) =>
				item.sampleId !== snapshot.itemIds[index] || item.sampleId !== remoteIntent.items[index]?.datasetItemId,
		) ||
		remoteIntent.items.length !== run.items.length ||
		remoteIntent.datasetId !== snapshot.datasetId ||
		remoteIntent.datasetName !== snapshot.datasetName ||
		remoteIntent.projectId !== snapshot.projectId ||
		remoteIntent.projectName !== snapshot.projectName ||
		remoteIntent.versionId !== snapshot.versionId ||
		remoteIntent.versionHash !== snapshot.versionHash
	)
		throw new Error("Evaluation finalization conflicts with its immutable run, snapshot, or remote intent binding");
	try {
		validateOpikVersionHash(snapshot.versionHash);
	} catch {
		throw new Error("Evaluation finalization conflicts with its immutable run, snapshot, or remote intent binding");
	}
}

function parseIntent(value: unknown): EvaluationExperimentFinalizationIntent {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, [
			"kind",
			"schemaVersion",
			"runId",
			"runCreatedAt",
			"deadlineAt",
			"snapshotId",
			"contentHash",
			"target",
			"datasetId",
			"projectId",
			"versionId",
			"versionHash",
			"experimentId",
			"status",
			"createdAt",
		]) ||
		value.kind !== "experiment_finalization_intent" ||
		value.schemaVersion !== 1 ||
		typeof value.runId !== "string" ||
		!isCanonicalRunId(value.runId) ||
		typeof value.runCreatedAt !== "string" ||
		!isIsoTimestamp(value.runCreatedAt) ||
		typeof value.deadlineAt !== "string" ||
		!isIsoTimestamp(value.deadlineAt) ||
		typeof value.snapshotId !== "string" ||
		!hashPattern.test(value.snapshotId) ||
		typeof value.contentHash !== "string" ||
		!hashPattern.test(value.contentHash) ||
		!isRecord(value.target) ||
		!hasExactKeys(value.target, ["url", "workspace"]) ||
		typeof value.target.url !== "string" ||
		typeof value.target.workspace !== "string" ||
		!isOpikUuid(value.datasetId) ||
		!uuidV7Pattern.test(value.datasetId) ||
		!isOpikUuid(value.projectId) ||
		!uuidV7Pattern.test(value.projectId) ||
		!isOpikUuid(value.versionId) ||
		!uuidV7Pattern.test(value.versionId) ||
		typeof value.versionHash !== "string" ||
		typeof value.experimentId !== "string" ||
		!uuidV7Pattern.test(value.experimentId) ||
		!isTerminalStatus(value.status) ||
		typeof value.createdAt !== "string" ||
		!isIsoTimestamp(value.createdAt) ||
		Date.parse(value.deadlineAt) <= Date.parse(value.runCreatedAt) ||
		Date.parse(value.createdAt) >= Date.parse(value.deadlineAt)
	)
		throw new Error(invalidIntentMessage);
	let target: EvaluationTarget;
	try {
		target = normalizeEvaluationTarget({ url: value.target.url, workspace: value.target.workspace });
		validateOpikVersionHash(value.versionHash);
	} catch {
		throw new Error(invalidIntentMessage);
	}
	if (target.url !== value.target.url || target.workspace !== value.target.workspace)
		throw new Error(invalidIntentMessage);
	return {
		kind: "experiment_finalization_intent",
		schemaVersion: 1,
		runId: value.runId,
		runCreatedAt: value.runCreatedAt,
		deadlineAt: value.deadlineAt,
		snapshotId: value.snapshotId,
		contentHash: value.contentHash,
		target,
		datasetId: value.datasetId,
		projectId: value.projectId,
		versionId: value.versionId,
		versionHash: value.versionHash,
		experimentId: value.experimentId,
		status: value.status,
		createdAt: value.createdAt,
	};
}

function assertIntentMatchesRun(
	intent: EvaluationExperimentFinalizationIntent,
	run: EvaluationRunRecord,
	snapshot: EvaluationDatasetSnapshot,
	remoteIntent: EvaluationRemoteRunIntent,
): void {
	if (
		intent.runId !== run.runId.toLowerCase() ||
		intent.runCreatedAt !== run.createdAt ||
		intent.deadlineAt !== run.deadlineAt ||
		intent.snapshotId !== snapshot.snapshotId ||
		intent.contentHash !== snapshot.contentHash ||
		!sameTarget(intent.target, normalizeEvaluationTarget(run.target)) ||
		intent.datasetId !== snapshot.datasetId ||
		intent.projectId !== snapshot.projectId ||
		intent.versionId !== snapshot.versionId ||
		intent.versionHash !== snapshot.versionHash ||
		intent.experimentId !== remoteIntent.experimentId
	)
		throw new Error("Evaluation finalization intent conflicts with its immutable run or remote binding");
}

function assertSameIntentBinding(
	left: EvaluationExperimentFinalizationIntent,
	right: EvaluationExperimentFinalizationIntent,
): void {
	if (
		left.kind !== right.kind ||
		left.schemaVersion !== right.schemaVersion ||
		left.runId !== right.runId ||
		left.runCreatedAt !== right.runCreatedAt ||
		left.deadlineAt !== right.deadlineAt ||
		left.snapshotId !== right.snapshotId ||
		left.contentHash !== right.contentHash ||
		!sameTarget(left.target, right.target) ||
		left.datasetId !== right.datasetId ||
		left.projectId !== right.projectId ||
		left.versionId !== right.versionId ||
		left.versionHash !== right.versionHash ||
		left.experimentId !== right.experimentId ||
		left.status !== right.status
	)
		throw new Error("Evaluation finalization intent conflicts with its immutable binding");
}

async function publishImmutable(path: string, intent: EvaluationExperimentFinalizationIntent): Promise<boolean> {
	const content = JSON.stringify(intent);
	if (Buffer.byteLength(content, "utf8") > intentLimitBytes)
		throw new Error("Evaluation finalization intent exceeds the 16 KiB size limit");
	const temporary = `${path}.${randomUUID()}.tmp`;
	let ownsTemporary = false;
	try {
		const file = await open(temporary, "wx", 0o600);
		ownsTemporary = true;
		try {
			await file.writeFile(content, "utf8");
		} finally {
			await file.close();
		}
		try {
			await link(temporary, path);
			return true;
		} catch (error) {
			if (isNodeError(error, "EEXIST")) return false;
			throw new Error("Evaluation finalization intent could not be created");
		}
	} catch (error) {
		if (error instanceof Error && error.message === "Evaluation finalization intent could not be created")
			throw error;
		throw new Error("Evaluation finalization intent could not be created");
	} finally {
		if (ownsTemporary) await rm(temporary, { force: true }).catch(() => undefined);
	}
}

async function readStoredFile(
	path: string,
	parse: (value: unknown) => EvaluationExperimentFinalizationIntent,
): Promise<EvaluationExperimentFinalizationIntent | null> {
	try {
		const metadata = await lstat(path);
		if (!metadata.isFile() || metadata.size > intentLimitBytes) throw new Error(invalidIntentMessage);
		const content = await readFile(path, "utf8");
		if (Buffer.byteLength(content, "utf8") > intentLimitBytes) throw new Error(invalidIntentMessage);
		return parse(JSON.parse(content) as unknown);
	} catch (error) {
		if (isNodeError(error, "ENOENT")) return null;
		if (error instanceof Error && error.message === invalidIntentMessage) throw error;
		throw new Error(invalidIntentMessage);
	}
}

function isTerminalStatus(value: unknown): value is EvaluationExperimentTerminalStatus {
	return value === "completed" || value === "failed" || value === "cancelled";
}

function isCanonicalRunId(value: string): boolean {
	return isOpikUuid(value) && runIdPattern.test(value) && value === value.toLowerCase();
}

function sameTarget(left: EvaluationTarget, right: EvaluationTarget): boolean {
	return left.url === right.url && left.workspace === right.workspace;
}

function isIsoTimestamp(value: string): boolean {
	const timestamp = new Date(value);
	return Number.isFinite(timestamp.valueOf()) && timestamp.toISOString() === value;
}

function hasExactKeys(value: Record<string, unknown>, expected: string[]): boolean {
	return Object.keys(value).length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNodeError(error: unknown, code: string): boolean {
	// Node filesystem errors cross the local finalization-intent trust boundary here.
	return error instanceof Error && "code" in error && error.code === code;
}
