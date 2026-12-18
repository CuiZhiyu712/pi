// Stores immutable task-set publication intents and completed receipts.

import { randomBytes, randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	isOpikUuid,
	normalizeEvaluationTarget,
	validateOpikUuid,
	validateOpikVersionHash,
} from "../platforms/opik-evaluation.ts";
import { EvaluationTaskSetStore } from "./task-set.ts";
import type { EvaluationDatasetSnapshot, EvaluationTarget, StoredEvaluationTaskSet } from "./types.ts";

const recordLimitBytes = 256 * 1024;
const taskSetIdPattern = /^[a-f0-9]{64}$/;
const hashPattern = /^[a-f0-9]{64}$/;
const uuidV7Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const invalidRecordMessage = "Evaluation publication record is invalid or corrupted";
const maximumSamples = 200;

/** Describes the immutable IDs assigned before a task set's first remote mutation. */
export interface EvaluationTaskSetPublicationIntent {
	kind: "intent";
	schemaVersion: 1;
	taskSetId: string;
	contentHash: string;
	target: EvaluationTarget;
	projectId: string;
	projectName: string;
	datasetId: string;
	datasetName: string;
	createdAt: string;
	rowIds: string[];
}

/** Describes a successfully read-back dataset version and its immutable local snapshot. */
export interface EvaluationTaskSetPublicationReceipt extends Omit<EvaluationTaskSetPublicationIntent, "kind"> {
	kind: "receipt";
	versionId: string;
	versionHash: string;
	itemsTotal: number;
	snapshotId: string;
	snapshotContentHash: string;
	completedAt: string;
}

/** Reports whether this call atomically created the intent or reused its winner. */
export type EvaluationTaskSetPublicationIntentResult =
	| { kind: "created"; intent: EvaluationTaskSetPublicationIntent }
	| { kind: "existing"; intent: EvaluationTaskSetPublicationIntent };

/** Stores one publication intent and its optional receipt under a task-set hash. */
export class EvaluationTaskSetPublicationStore {
	private readonly agentDir: string;
	private readonly directory: string;

	constructor(agentDir: string) {
		this.agentDir = agentDir;
		this.directory = join(agentDir, "platforms", "opik", "evaluations", "publications");
	}

	/** Checks publication-directory write and hard-link support before starting network work. */
	async prepare(): Promise<void> {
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
			throw new Error("Evaluation publication storage is unavailable");
		} finally {
			if (ownsLink) await rm(linked, { force: true }).catch(() => undefined);
			if (ownsTemporary) await rm(temporary, { force: true }).catch(() => undefined);
		}
	}

	/** Creates one immutable intent, or reuses the competing instance's IDs when it wins. */
	async createIntent(
		taskSet: StoredEvaluationTaskSet,
		target: EvaluationTarget,
		project: { id: string; name: string },
	): Promise<EvaluationTaskSetPublicationIntentResult> {
		validateTaskSetBinding(taskSet);
		const normalizedTarget = normalizeEvaluationTarget(target);
		validateProject(project);
		const existing = await this.readIntent(taskSet);
		if (existing) {
			assertIntentBinding(existing, taskSet, normalizedTarget, project);
			return { kind: "existing", intent: existing };
		}

		const intent: EvaluationTaskSetPublicationIntent = {
			kind: "intent",
			schemaVersion: 1,
			taskSetId: taskSet.taskSetId,
			contentHash: taskSet.contentHash,
			target: normalizedTarget,
			projectId: project.id.toLowerCase(),
			projectName: project.name,
			datasetId: randomUuidV7(),
			datasetName: datasetName(taskSet.taskSetId),
			createdAt: new Date().toISOString(),
			rowIds: taskSet.samples.map(() => randomUuidV7()),
		};
		validateIntent(intent, taskSet);
		await mkdir(this.directory, { recursive: true, mode: 0o700 });
		const result = await publishImmutable(this.intentPath(taskSet.taskSetId), intent);
		const winner = await this.readIntent(taskSet);
		if (!winner) throw new Error(invalidRecordMessage);
		assertIntentBinding(winner, taskSet, normalizedTarget, project);
		if (result.kind === "created" && !sameIntent(winner, intent)) throw new Error(invalidRecordMessage);
		return { kind: result.kind, intent: winner };
	}

	/** Reads and validates one persisted intent against the original immutable task set. */
	async readIntent(taskSet: StoredEvaluationTaskSet): Promise<EvaluationTaskSetPublicationIntent | null> {
		validateTaskSetBinding(taskSet);
		return readStoredFile(this.intentPath(taskSet.taskSetId), (value) => parseIntent(value, taskSet));
	}

	/** Reads a receipt only when its original intent and task-set binding still exist. */
	async readReceipt(taskSet: StoredEvaluationTaskSet): Promise<EvaluationTaskSetPublicationReceipt | null> {
		validateTaskSetBinding(taskSet);
		const receipt = await readStoredFile(this.receiptPath(taskSet.taskSetId), (value) =>
			parseReceipt(value, taskSet),
		);
		if (!receipt) return null;
		const intent = await this.readIntent(taskSet);
		if (!intent) throw new Error("Evaluation publication receipt is orphaned");
		assertReceiptIntent(receipt, intent);
		return receipt;
	}

	/** Publishes a receipt after a matching snapshot exists, preserving the first completed record. */
	async createReceipt(
		intent: EvaluationTaskSetPublicationIntent,
		snapshot: EvaluationDatasetSnapshot,
	): Promise<EvaluationTaskSetPublicationReceipt> {
		const taskSet = await this.readTaskSet(intent.taskSetId);
		const persisted = await this.readIntent(taskSet);
		if (!persisted) throw new Error("Evaluation publication receipt requires an existing intent");
		if (!sameIntent(intent, persisted))
			throw new Error("Evaluation publication intent conflicts with its stored binding");
		assertSnapshotIntent(snapshot, persisted);
		const receipt: EvaluationTaskSetPublicationReceipt = {
			...persisted,
			kind: "receipt",
			versionId: snapshot.versionId,
			versionHash: snapshot.versionHash,
			itemsTotal: snapshot.itemsTotal,
			snapshotId: snapshot.snapshotId,
			snapshotContentHash: snapshot.contentHash,
			completedAt: new Date().toISOString(),
		};
		validateReceipt(receipt, taskSet);
		const existing = await this.readReceipt(taskSet);
		if (existing) {
			assertSameReceipt(existing, receipt);
			return existing;
		}
		await mkdir(this.directory, { recursive: true, mode: 0o700 });
		const result = await publishImmutable(this.receiptPath(taskSet.taskSetId), receipt);
		const winner = await this.readReceipt(taskSet);
		if (!winner) throw new Error(invalidRecordMessage);
		assertSameReceipt(winner, receipt);
		if (result.kind === "created" && winner.completedAt !== receipt.completedAt)
			throw new Error(invalidRecordMessage);
		return winner;
	}

	private async readTaskSet(taskSetId: string): Promise<StoredEvaluationTaskSet> {
		const taskSet = await new EvaluationTaskSetStore(this.agentDir).read(taskSetId);
		if (!taskSet) throw new Error("Evaluation publication task set is unavailable");
		return taskSet;
	}

	private intentPath(taskSetId: string): string {
		return join(this.directory, `${taskSetId}.intent.json`);
	}

	private receiptPath(taskSetId: string): string {
		return join(this.directory, `${taskSetId}.receipt.json`);
	}
}

function validateTaskSetBinding(taskSet: StoredEvaluationTaskSet): void {
	if (
		!taskSetIdPattern.test(taskSet.taskSetId) ||
		taskSet.contentHash !== taskSet.taskSetId ||
		taskSet.samples.length < 1 ||
		taskSet.samples.length > maximumSamples
	)
		throw new Error("Evaluation publication task-set binding is invalid");
}

function validateProject(project: { id: string; name: string }): void {
	if (!uuidV7Pattern.test(project.id) || !isNonEmptyString(project.name) || project.name.length > 150)
		throw new Error("Evaluation publication project identity is invalid");
}

function validateIntent(intent: EvaluationTaskSetPublicationIntent, taskSet: StoredEvaluationTaskSet): void {
	if (
		intent.kind !== "intent" ||
		intent.schemaVersion !== 1 ||
		intent.taskSetId !== taskSet.taskSetId ||
		intent.contentHash !== taskSet.contentHash ||
		!isUuidV7(intent.projectId) ||
		!isNonEmptyString(intent.projectName) ||
		intent.projectName.length > 150 ||
		!isUuidV7(intent.datasetId) ||
		intent.datasetName !== datasetName(taskSet.taskSetId) ||
		!isIsoTimestamp(intent.createdAt) ||
		intent.rowIds.length !== taskSet.samples.length ||
		intent.rowIds.length < 1 ||
		intent.rowIds.length > maximumSamples
	)
		throw new Error(invalidRecordMessage);
	validateNormalizedTarget(intent.target);
	const rowIds = new Set<string>();
	for (const id of intent.rowIds) {
		if (!isUuidV7(id) || rowIds.has(id)) throw new Error(invalidRecordMessage);
		rowIds.add(id);
	}
}

function validateReceipt(receipt: EvaluationTaskSetPublicationReceipt, taskSet: StoredEvaluationTaskSet): void {
	const intent: EvaluationTaskSetPublicationIntent = { ...receipt, kind: "intent" };
	validateIntent(intent, taskSet);
	if (
		!isOpikUuid(receipt.versionId) ||
		!isNonEmptyString(receipt.versionHash) ||
		!isCount(receipt.itemsTotal) ||
		receipt.itemsTotal !== taskSet.samples.length ||
		!hashPattern.test(receipt.snapshotId) ||
		!hashPattern.test(receipt.snapshotContentHash) ||
		!isIsoTimestamp(receipt.completedAt)
	)
		throw new Error(invalidRecordMessage);
	try {
		validateOpikVersionHash(receipt.versionHash);
	} catch {
		throw new Error(invalidRecordMessage);
	}
}

function parseIntent(value: unknown, taskSet: StoredEvaluationTaskSet): EvaluationTaskSetPublicationIntent {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, [
			"kind",
			"schemaVersion",
			"taskSetId",
			"contentHash",
			"target",
			"projectId",
			"projectName",
			"datasetId",
			"datasetName",
			"createdAt",
			"rowIds",
		]) ||
		value.kind !== "intent" ||
		value.schemaVersion !== 1 ||
		typeof value.taskSetId !== "string" ||
		typeof value.contentHash !== "string" ||
		typeof value.projectId !== "string" ||
		typeof value.projectName !== "string" ||
		typeof value.datasetId !== "string" ||
		typeof value.datasetName !== "string" ||
		typeof value.createdAt !== "string" ||
		!Array.isArray(value.rowIds) ||
		!value.rowIds.every((id: unknown) => typeof id === "string")
	)
		throw new Error(invalidRecordMessage);
	const intent: EvaluationTaskSetPublicationIntent = {
		kind: "intent",
		schemaVersion: 1,
		taskSetId: value.taskSetId,
		contentHash: value.contentHash,
		target: parseNormalizedTarget(value.target),
		projectId: value.projectId,
		projectName: value.projectName,
		datasetId: value.datasetId,
		datasetName: value.datasetName,
		createdAt: value.createdAt,
		rowIds: value.rowIds,
	};
	validateIntent(intent, taskSet);
	return intent;
}

function parseReceipt(value: unknown, taskSet: StoredEvaluationTaskSet): EvaluationTaskSetPublicationReceipt {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, [
			"kind",
			"schemaVersion",
			"taskSetId",
			"contentHash",
			"target",
			"projectId",
			"projectName",
			"datasetId",
			"datasetName",
			"createdAt",
			"rowIds",
			"versionId",
			"versionHash",
			"itemsTotal",
			"snapshotId",
			"snapshotContentHash",
			"completedAt",
		]) ||
		value.kind !== "receipt" ||
		typeof value.versionId !== "string" ||
		typeof value.versionHash !== "string" ||
		typeof value.snapshotId !== "string" ||
		typeof value.snapshotContentHash !== "string" ||
		typeof value.completedAt !== "string"
	)
		throw new Error(invalidRecordMessage);
	const intent = parseIntent(
		{
			kind: "intent",
			schemaVersion: value.schemaVersion,
			taskSetId: value.taskSetId,
			contentHash: value.contentHash,
			target: value.target,
			projectId: value.projectId,
			projectName: value.projectName,
			datasetId: value.datasetId,
			datasetName: value.datasetName,
			createdAt: value.createdAt,
			rowIds: value.rowIds,
		},
		taskSet,
	);
	if (!isCount(value.itemsTotal)) throw new Error(invalidRecordMessage);
	const receipt: EvaluationTaskSetPublicationReceipt = {
		...intent,
		kind: "receipt",
		versionId: value.versionId,
		versionHash: value.versionHash,
		itemsTotal: value.itemsTotal,
		snapshotId: value.snapshotId,
		snapshotContentHash: value.snapshotContentHash,
		completedAt: value.completedAt,
	};
	validateReceipt(receipt, taskSet);
	return receipt;
}

function parseNormalizedTarget(value: unknown): EvaluationTarget {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, ["url", "workspace"]) ||
		typeof value.url !== "string" ||
		typeof value.workspace !== "string"
	)
		throw new Error(invalidRecordMessage);
	return validateNormalizedTarget({ url: value.url, workspace: value.workspace });
}

function validateNormalizedTarget(target: EvaluationTarget): EvaluationTarget {
	let normalized: EvaluationTarget;
	try {
		normalized = normalizeEvaluationTarget(target);
	} catch {
		throw new Error(invalidRecordMessage);
	}
	if (normalized.url !== target.url || normalized.workspace !== target.workspace)
		throw new Error(invalidRecordMessage);
	return normalized;
}

function assertIntentBinding(
	intent: EvaluationTaskSetPublicationIntent,
	taskSet: StoredEvaluationTaskSet,
	target: EvaluationTarget,
	project: { id: string; name: string },
): void {
	if (
		intent.taskSetId !== taskSet.taskSetId ||
		intent.contentHash !== taskSet.contentHash ||
		!sameTarget(intent.target, target) ||
		intent.projectId !== project.id.toLowerCase() ||
		intent.projectName !== project.name
	)
		throw new Error("Evaluation publication intent conflicts with its immutable binding");
}

function assertReceiptIntent(
	receipt: EvaluationTaskSetPublicationReceipt,
	intent: EvaluationTaskSetPublicationIntent,
): void {
	if (
		receipt.taskSetId !== intent.taskSetId ||
		receipt.contentHash !== intent.contentHash ||
		!sameTarget(receipt.target, intent.target) ||
		receipt.projectId !== intent.projectId ||
		receipt.projectName !== intent.projectName ||
		receipt.datasetId !== intent.datasetId ||
		receipt.datasetName !== intent.datasetName ||
		receipt.createdAt !== intent.createdAt ||
		!sameStringArray(receipt.rowIds, intent.rowIds)
	)
		throw new Error("Evaluation publication receipt conflicts with its immutable intent");
}

function assertSnapshotIntent(snapshot: EvaluationDatasetSnapshot, intent: EvaluationTaskSetPublicationIntent): void {
	if (
		!sameTarget(snapshot.target, intent.target) ||
		snapshot.datasetId !== intent.datasetId ||
		snapshot.datasetName !== intent.datasetName ||
		snapshot.projectId !== intent.projectId ||
		snapshot.projectName !== intent.projectName ||
		snapshot.itemsTotal !== intent.rowIds.length ||
		snapshot.itemIds.length !== intent.rowIds.length ||
		!snapshot.itemIds.every((id) => intent.rowIds.includes(id)) ||
		new Set(snapshot.itemIds).size !== intent.rowIds.length
	)
		throw new Error("Evaluation snapshot conflicts with its publication intent");
	validateOpikUuid(snapshot.versionId, "version");
	validateOpikVersionHash(snapshot.versionHash);
	if (!hashPattern.test(snapshot.snapshotId) || !hashPattern.test(snapshot.contentHash))
		throw new Error("Evaluation snapshot identity is invalid");
}

function assertSameReceipt(
	left: EvaluationTaskSetPublicationReceipt,
	right: EvaluationTaskSetPublicationReceipt,
): void {
	if (
		left.taskSetId !== right.taskSetId ||
		left.contentHash !== right.contentHash ||
		!sameTarget(left.target, right.target) ||
		left.projectId !== right.projectId ||
		left.projectName !== right.projectName ||
		left.datasetId !== right.datasetId ||
		left.datasetName !== right.datasetName ||
		left.createdAt !== right.createdAt ||
		!sameStringArray(left.rowIds, right.rowIds) ||
		left.versionId !== right.versionId ||
		left.versionHash !== right.versionHash ||
		left.itemsTotal !== right.itemsTotal ||
		left.snapshotId !== right.snapshotId ||
		left.snapshotContentHash !== right.snapshotContentHash
	)
		throw new Error("Evaluation publication receipt conflicts with immutable content");
}

function sameIntent(left: EvaluationTaskSetPublicationIntent, right: EvaluationTaskSetPublicationIntent): boolean {
	return (
		left.taskSetId === right.taskSetId &&
		left.contentHash === right.contentHash &&
		sameTarget(left.target, right.target) &&
		left.projectId === right.projectId &&
		left.projectName === right.projectName &&
		left.datasetId === right.datasetId &&
		left.datasetName === right.datasetName &&
		left.createdAt === right.createdAt &&
		sameStringArray(left.rowIds, right.rowIds)
	);
}

function sameTarget(left: EvaluationTarget, right: EvaluationTarget): boolean {
	return left.url === right.url && left.workspace === right.workspace;
}

function sameStringArray(left: string[], right: string[]): boolean {
	return left.length === right.length && left.every((value, index) => value === right[index]);
}

function datasetName(taskSetId: string): string {
	return evaluationPublicationDatasetName(taskSetId);
}

/** Builds the short database name that retains the complete task-set content hash. */
export function evaluationPublicationDatasetName(taskSetId: string): string {
	if (!taskSetIdPattern.test(taskSetId)) throw new Error("Evaluation publication task-set ID is invalid");
	return `pa-eval-${taskSetId}`;
}

/** Builds the bounded remote marker used to recognize this immutable publication. */
export function evaluationPublicationDatasetDescription(taskSetId: string): string {
	if (!taskSetIdPattern.test(taskSetId)) throw new Error("Evaluation publication task-set ID is invalid");
	return `personal-agent:task-set:v1:${taskSetId}`;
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

async function publishImmutable(
	path: string,
	record: EvaluationTaskSetPublicationIntent | EvaluationTaskSetPublicationReceipt,
): Promise<{ kind: "created" | "existing" }> {
	const content = JSON.stringify(record);
	if (Buffer.byteLength(content, "utf8") > recordLimitBytes)
		throw new Error("Evaluation publication record exceeds the 256 KiB size limit");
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
			return { kind: "created" };
		} catch (error) {
			if (isNodeError(error, "EEXIST")) return { kind: "existing" };
			throw new Error("Evaluation publication record could not be created");
		}
	} catch (error) {
		if (error instanceof Error && error.message === "Evaluation publication record could not be created") throw error;
		throw new Error("Evaluation publication record could not be created");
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
		if (isNodeError(error, "ENOTDIR")) throw new Error(invalidRecordMessage);
		if (error instanceof Error && error.message === invalidRecordMessage) throw error;
		throw new Error(invalidRecordMessage);
	}
}

function isUuidV7(value: unknown): value is string {
	return typeof value === "string" && uuidV7Pattern.test(value);
}

function isIsoTimestamp(value: string): boolean {
	const timestamp = new Date(value);
	return Number.isFinite(timestamp.valueOf()) && timestamp.toISOString() === value;
}

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function hasExactKeys(value: Record<string, unknown>, allowed: string[]): boolean {
	return Object.keys(value).length === allowed.length && allowed.every((key) => Object.hasOwn(value, key));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNodeError(error: unknown, code: string): boolean {
	// Filesystem errors cross the local persistence trust boundary here.
	return error instanceof Error && "code" in error && error.code === code;
}
