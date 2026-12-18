// Stores immutable Opik resource identities assigned to one evaluation run.

import { randomBytes, randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	isOpikUuid,
	normalizeEvaluationTarget,
	validateOpikUuid,
	validateOpikVersionHash,
} from "../platforms/opik-evaluation.ts";
import type { EvaluationDatasetSnapshot, EvaluationRunRecord, EvaluationTarget } from "./types.ts";

const recordLimitBytes = 256 * 1024;
const hashPattern = /^[a-f0-9]{64}$/;
const runIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const canonicalUuidV7Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const uuidV7Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const invalidRecordMessage = "Evaluation remote-run intent is invalid or corrupted";
const maximumItems = 200;

/** Keeps the stable Opik IDs assigned to one snapshot row. */
export interface EvaluationRemoteRunItemIds {
	datasetItemId: string;
	traceId: string;
	experimentItemId: string;
}

/** Binds one local run and fixed snapshot to immutable remote experiment resources. */
export interface EvaluationRemoteRunIntent {
	kind: "remote_run_intent";
	schemaVersion: 1;
	runId: string;
	runCreatedAt: string;
	deadlineAt: string | null;
	snapshotId: string;
	snapshotContentHash: string;
	target: EvaluationTarget;
	datasetId: string;
	datasetName: string;
	projectId: string;
	projectName: string;
	versionId: string;
	versionHash: string;
	runner: EvaluationRunRecord["runner"];
	evaluator: EvaluationRunRecord["evaluator"];
	createdAt: string;
	experimentId: string;
	experimentName: string;
	items: EvaluationRemoteRunItemIds[];
}

/** Reports whether this call created the intent or reused a competing immutable winner. */
export type EvaluationRemoteRunIntentResult =
	| { kind: "created"; intent: EvaluationRemoteRunIntent }
	| { kind: "existing"; intent: EvaluationRemoteRunIntent };

/** Stores one immutable remote resource mapping per canonical local run UUID. */
export class EvaluationRemoteRunStore {
	private readonly directory: string;

	constructor(agentDir: string) {
		this.directory = join(agentDir, "platforms", "opik", "evaluations", "remote-runs");
	}

	/** Creates or reuses an intent after validating the run, snapshot, target, and outbound IDs. */
	async createIntent(
		run: EvaluationRunRecord,
		snapshot: EvaluationDatasetSnapshot,
		target: EvaluationTarget,
	): Promise<EvaluationRemoteRunIntentResult> {
		const normalizedTarget = validateRunSnapshotBinding(run, snapshot, target);
		if (run.state.kind !== "running" || run.deadlineAt === null)
			throw new Error("Evaluation remote-run intent requires an active run with an original deadline");
		assertExperimentWriteIds(snapshot);

		const existing = await this.readIntent(run, snapshot, normalizedTarget);
		if (existing) {
			await this.probeStorage();
			return { kind: "existing", intent: existing };
		}

		const intent = createIntent(run, snapshot, normalizedTarget);
		const path = this.path(intent.runId);
		await mkdir(this.directory, { recursive: true, mode: 0o700 });
		const created = await publishImmutable(path, intent);
		const winner = await this.readIntent(run, snapshot, normalizedTarget);
		if (!winner) throw new Error(invalidRecordMessage);
		assertIntentMatchesRun(winner, run, snapshot, normalizedTarget);
		if (created && !sameIntent(intent, winner)) throw new Error(invalidRecordMessage);
		return { kind: created ? "created" : "existing", intent: winner };
	}

	/** Reads one intent only when its persisted binding matches the supplied run, snapshot, and target. */
	async readIntent(
		run: EvaluationRunRecord,
		snapshot: EvaluationDatasetSnapshot,
		target: EvaluationTarget,
	): Promise<EvaluationRemoteRunIntent | null> {
		const normalizedTarget = validateRunSnapshotBinding(run, snapshot, target);
		const intent = await readStoredFile(this.path(run.runId.toLowerCase()), parseIntent);
		if (!intent) return null;
		assertIntentMatchesRun(intent, run, snapshot, normalizedTarget);
		return intent;
	}

	private async probeStorage(): Promise<void> {
		await mkdir(this.directory, { recursive: true, mode: 0o700 });
		const temporary = join(this.directory, `.${randomUUID()}.preflight.tmp`);
		const linked = `${temporary}.link`;
		let ownsTemporary = false;
		let ownsLink = false;
		try {
			const file = await open(temporary, "wx", 0o600);
			ownsTemporary = true;
			await file.close();
			await link(temporary, linked);
			ownsLink = true;
		} catch {
			throw new Error("Evaluation remote-run storage is unavailable");
		} finally {
			if (ownsLink) await rm(linked, { force: true }).catch(() => undefined);
			if (ownsTemporary) await rm(temporary, { force: true }).catch(() => undefined);
		}
	}

	private path(runId: string): string {
		if (!runIdPattern.test(runId)) throw new Error("Evaluation run ID is invalid");
		return join(this.directory, `${runId.toLowerCase()}.json`);
	}
}

function validateRunSnapshotBinding(
	run: EvaluationRunRecord,
	snapshot: EvaluationDatasetSnapshot,
	target: EvaluationTarget,
): EvaluationTarget {
	if (
		!runIdPattern.test(run.runId) ||
		!hashPattern.test(snapshot.snapshotId) ||
		!hashPattern.test(snapshot.contentHash) ||
		run.snapshotId !== snapshot.snapshotId ||
		run.contentHash !== snapshot.contentHash ||
		!isIsoTimestamp(run.createdAt) ||
		(run.deadlineAt !== null &&
			(!isIsoTimestamp(run.deadlineAt) || Date.parse(run.deadlineAt) <= Date.parse(run.createdAt))) ||
		run.datasetId !== snapshot.datasetId ||
		run.datasetName !== snapshot.datasetName ||
		run.projectId !== snapshot.projectId ||
		run.projectName !== snapshot.projectName ||
		run.versionId !== snapshot.versionId ||
		run.versionHash !== snapshot.versionHash ||
		run.items.length !== snapshot.itemsTotal ||
		run.items.length !== snapshot.itemIds.length ||
		snapshot.items.length !== snapshot.itemsTotal
	)
		throw new Error("Evaluation run conflicts with its immutable snapshot binding");

	const normalizedTarget = normalizeEvaluationTarget(target);
	const runTarget = normalizeEvaluationTarget(run.target);
	const snapshotTarget = normalizeEvaluationTarget(snapshot.target);
	if (
		!sameTarget(normalizedTarget, runTarget) ||
		!sameTarget(normalizedTarget, snapshotTarget) ||
		run.items.some((item, index) => item.sampleId !== snapshot.itemIds[index]) ||
		snapshot.items.some((item, index) => item.id !== snapshot.itemIds[index])
	)
		throw new Error("Evaluation run conflicts with its immutable snapshot binding");

	validateOpikUuid(run.runId, "run");
	validateOpikUuid(snapshot.datasetId, "dataset");
	validateOpikUuid(snapshot.projectId, "project");
	validateOpikUuid(snapshot.versionId, "version");
	validateOpikVersionHash(snapshot.versionHash);
	for (const itemId of snapshot.itemIds) validateOpikUuid(itemId, "item");
	if (snapshot.itemsTotal > maximumItems) throw new Error("Evaluation remote-run intent exceeds the 200-item limit");
	return normalizedTarget;
}

function assertExperimentWriteIds(snapshot: EvaluationDatasetSnapshot): void {
	if (!uuidV7Pattern.test(snapshot.projectId)) throw new Error("Evaluation experiment project ID must be UUIDv7");
	if (!uuidV7Pattern.test(snapshot.versionId)) throw new Error("Evaluation experiment version ID must be UUIDv7");
	for (const itemId of snapshot.itemIds) {
		if (!uuidV7Pattern.test(itemId)) throw new Error("Evaluation experiment dataset item ID must be UUIDv7");
	}
}

function createIntent(
	run: EvaluationRunRecord,
	snapshot: EvaluationDatasetSnapshot,
	target: EvaluationTarget,
): EvaluationRemoteRunIntent {
	const runId = run.runId.toLowerCase();
	const usedIds = new Set<string>();
	for (const id of [runId, snapshot.datasetId, snapshot.projectId, snapshot.versionId, ...snapshot.itemIds]) {
		const canonicalId = id.toLowerCase();
		if (usedIds.has(canonicalId)) throw new Error("Evaluation remote-run IDs must be globally unique");
		usedIds.add(canonicalId);
	}
	const experimentId = nextUniqueUuidV7(usedIds);
	const items = snapshot.itemIds.map((datasetItemId) => ({
		datasetItemId,
		traceId: nextUniqueUuidV7(usedIds),
		experimentItemId: nextUniqueUuidV7(usedIds),
	}));
	const intent: EvaluationRemoteRunIntent = {
		kind: "remote_run_intent",
		schemaVersion: 1,
		runId,
		runCreatedAt: run.createdAt,
		deadlineAt: run.deadlineAt,
		snapshotId: snapshot.snapshotId,
		snapshotContentHash: snapshot.contentHash,
		target,
		datasetId: snapshot.datasetId,
		datasetName: snapshot.datasetName,
		projectId: snapshot.projectId,
		projectName: snapshot.projectName,
		versionId: snapshot.versionId,
		versionHash: snapshot.versionHash,
		runner: run.runner,
		evaluator: run.evaluator,
		createdAt: new Date().toISOString(),
		experimentId,
		experimentName: `pa-eval-${runId}`,
		items,
	};
	validateIntentBinding(intent, run, snapshot, target);
	return intent;
}

function parseIntent(value: unknown): EvaluationRemoteRunIntent {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, [
			"kind",
			"schemaVersion",
			"runId",
			"runCreatedAt",
			"deadlineAt",
			"snapshotId",
			"snapshotContentHash",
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
			"experimentId",
			"experimentName",
			"items",
		]) ||
		value.kind !== "remote_run_intent" ||
		value.schemaVersion !== 1 ||
		typeof value.runId !== "string" ||
		!canonicalUuid(value.runId) ||
		typeof value.runCreatedAt !== "string" ||
		!isIsoTimestamp(value.runCreatedAt) ||
		(value.deadlineAt !== null && (typeof value.deadlineAt !== "string" || !isIsoTimestamp(value.deadlineAt))) ||
		typeof value.snapshotId !== "string" ||
		!hashPattern.test(value.snapshotId) ||
		typeof value.snapshotContentHash !== "string" ||
		!hashPattern.test(value.snapshotContentHash) ||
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
		typeof value.experimentId !== "string" ||
		!canonicalUuidV7Pattern.test(value.experimentId) ||
		typeof value.experimentName !== "string" ||
		!Array.isArray(value.items) ||
		value.items.length > maximumItems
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

	const items: EvaluationRemoteRunItemIds[] = [];
	for (const entry of value.items) {
		if (
			!isRecord(entry) ||
			!hasExactKeys(entry, ["datasetItemId", "traceId", "experimentItemId"]) ||
			typeof entry.datasetItemId !== "string" ||
			!uuidV7Pattern.test(entry.datasetItemId) ||
			typeof entry.traceId !== "string" ||
			!canonicalUuidV7Pattern.test(entry.traceId) ||
			typeof entry.experimentItemId !== "string" ||
			!canonicalUuidV7Pattern.test(entry.experimentItemId)
		)
			throw new Error(invalidRecordMessage);
		items.push({
			datasetItemId: entry.datasetItemId,
			traceId: entry.traceId,
			experimentItemId: entry.experimentItemId,
		});
	}
	const intent: EvaluationRemoteRunIntent = {
		kind: "remote_run_intent",
		schemaVersion: 1,
		runId: value.runId,
		runCreatedAt: value.runCreatedAt,
		deadlineAt: value.deadlineAt,
		snapshotId: value.snapshotId,
		snapshotContentHash: value.snapshotContentHash,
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
		experimentId: value.experimentId,
		experimentName: value.experimentName,
		items,
	};
	validateIntentShape(intent);
	return intent;
}

function validateIntentShape(intent: EvaluationRemoteRunIntent): void {
	if (
		intent.runId !== intent.runId.toLowerCase() ||
		intent.experimentName !== `pa-eval-${intent.runId}` ||
		intent.items.length > maximumItems ||
		intent.deadlineAt === null ||
		Date.parse(intent.deadlineAt) <= Date.parse(intent.runCreatedAt) ||
		!uuidV7Pattern.test(intent.projectId) ||
		!uuidV7Pattern.test(intent.versionId)
	)
		throw new Error(invalidRecordMessage);
	const ids = new Set<string>();
	for (const id of [intent.runId, intent.datasetId, intent.projectId, intent.versionId, intent.experimentId]) {
		const canonicalId = id.toLowerCase();
		if (ids.has(canonicalId)) throw new Error(invalidRecordMessage);
		ids.add(canonicalId);
	}
	for (const item of intent.items) {
		for (const id of [item.datasetItemId, item.traceId, item.experimentItemId]) {
			const canonicalId = id.toLowerCase();
			if (ids.has(canonicalId)) throw new Error(invalidRecordMessage);
			ids.add(canonicalId);
		}
	}
}

function validateIntentBinding(
	intent: EvaluationRemoteRunIntent,
	run: EvaluationRunRecord,
	snapshot: EvaluationDatasetSnapshot,
	target: EvaluationTarget,
): void {
	validateIntentShape(intent);
	if (
		intent.runId !== run.runId.toLowerCase() ||
		intent.runCreatedAt !== run.createdAt ||
		intent.deadlineAt !== run.deadlineAt ||
		intent.snapshotId !== snapshot.snapshotId ||
		intent.snapshotContentHash !== snapshot.contentHash ||
		!sameTarget(intent.target, target) ||
		intent.datasetId !== snapshot.datasetId ||
		intent.datasetName !== snapshot.datasetName ||
		intent.projectId !== snapshot.projectId ||
		intent.projectName !== snapshot.projectName ||
		intent.versionId !== snapshot.versionId ||
		intent.versionHash !== snapshot.versionHash ||
		intent.runner.kind !== run.runner.kind ||
		intent.runner.version !== run.runner.version ||
		intent.evaluator.kind !== run.evaluator.kind ||
		intent.evaluator.version !== run.evaluator.version ||
		intent.experimentName !== `pa-eval-${run.runId.toLowerCase()}` ||
		intent.items.length !== snapshot.itemsTotal ||
		intent.items.some((item, index) => item.datasetItemId !== snapshot.itemIds[index])
	)
		throw new Error("Evaluation remote-run intent conflicts with its immutable run or snapshot binding");
}

function assertIntentMatchesRun(
	intent: EvaluationRemoteRunIntent,
	run: EvaluationRunRecord,
	snapshot: EvaluationDatasetSnapshot,
	target: EvaluationTarget,
): void {
	validateIntentBinding(intent, run, snapshot, normalizeEvaluationTarget(target));
}

function sameIntent(left: EvaluationRemoteRunIntent, right: EvaluationRemoteRunIntent): boolean {
	return (
		left.kind === right.kind &&
		left.schemaVersion === right.schemaVersion &&
		left.runId === right.runId &&
		left.runCreatedAt === right.runCreatedAt &&
		left.deadlineAt === right.deadlineAt &&
		left.snapshotId === right.snapshotId &&
		left.snapshotContentHash === right.snapshotContentHash &&
		sameTarget(left.target, right.target) &&
		left.datasetId === right.datasetId &&
		left.datasetName === right.datasetName &&
		left.projectId === right.projectId &&
		left.projectName === right.projectName &&
		left.versionId === right.versionId &&
		left.versionHash === right.versionHash &&
		left.runner.kind === right.runner.kind &&
		left.runner.version === right.runner.version &&
		left.evaluator.kind === right.evaluator.kind &&
		left.evaluator.version === right.evaluator.version &&
		left.createdAt === right.createdAt &&
		left.experimentId === right.experimentId &&
		left.experimentName === right.experimentName &&
		left.items.length === right.items.length &&
		left.items.every((item, index) => {
			const other = right.items[index];
			return (
				other !== undefined &&
				item.datasetItemId === other.datasetItemId &&
				item.traceId === other.traceId &&
				item.experimentItemId === other.experimentItemId
			);
		})
	);
}

async function publishImmutable(path: string, intent: EvaluationRemoteRunIntent): Promise<boolean> {
	const content = JSON.stringify(intent);
	if (Buffer.byteLength(content, "utf8") > recordLimitBytes)
		throw new Error("Evaluation remote-run intent exceeds the 256 KiB size limit");
	const temporary = `${path}.${randomUUID()}.tmp`;
	const file = await open(temporary, "wx", 0o600);
	try {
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
			throw new Error("Evaluation remote-run intent could not be created");
		}
	} catch (error) {
		if (error instanceof Error && error.message === "Evaluation remote-run intent could not be created") throw error;
		throw new Error("Evaluation remote-run intent could not be created");
	} finally {
		await rm(temporary, { force: true }).catch(() => undefined);
	}
}

async function readStoredFile<T>(path: string, parse: (value: unknown) => T): Promise<T | null> {
	try {
		const metadata = await lstat(path);
		if (!metadata.isFile() || metadata.size > recordLimitBytes) throw new Error(invalidRecordMessage);
		const content = await readFile(path, "utf8");
		if (Buffer.byteLength(content, "utf8") > recordLimitBytes) throw new Error(invalidRecordMessage);
		const value: unknown = JSON.parse(content);
		return parse(value);
	} catch (error) {
		if (isNodeError(error, "ENOENT")) return null;
		if (error instanceof Error && error.message === invalidRecordMessage) throw error;
		throw new Error(invalidRecordMessage);
	}
}

function nextUniqueUuidV7(usedIds: Set<string>): string {
	let id = randomUuidV7();
	while (usedIds.has(id)) id = randomUuidV7();
	usedIds.add(id);
	return id;
}

function randomUuidV7(): string {
	const bytes = randomBytes(16);
	let timestamp = Date.now();
	for (let index = 5; index >= 0; index--) {
		bytes[index] = timestamp & 0xff;
		timestamp = Math.floor(timestamp / 256);
	}
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const hex = bytes.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function sameTarget(left: EvaluationTarget, right: EvaluationTarget): boolean {
	return left.url === right.url && left.workspace === right.workspace;
}

function canonicalUuid(value: string): boolean {
	return runIdPattern.test(value) && value === value.toLowerCase();
}

function isIsoTimestamp(value: string): boolean {
	const timestamp = new Date(value);
	return Number.isFinite(timestamp.valueOf()) && timestamp.toISOString() === value;
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function hasExactKeys(value: Record<string, unknown>, expected: string[]): boolean {
	const keys = Object.keys(value);
	return keys.length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNodeError(error: unknown, code: string): boolean {
	// Node filesystem errors cross the local record trust boundary here.
	return error instanceof Error && "code" in error && error.code === code;
}
