// Persists one immutable MLflow result payload, its send claim, and its local confirmation.

import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
	type MlflowPublicationIntent,
	MlflowPublicationStore,
	MlflowPublicationStoreError,
	type MlflowRunPublicationState,
} from "./mlflow-publication-store.ts";
import { type MlflowResultProjection, projectMlflowResult } from "./mlflow-result-projection.ts";
import type { MlflowKeyValue, MlflowLogBatchInput, MlflowMetric } from "./mlflow-tracking-client.ts";
import { MlEvaluationRunError, type MlEvaluationRunRecord, MlEvaluationRunStore } from "./run-store.ts";

const directoryParts = ["ml", "evaluation", "mlflow-result-publications", "operations"] as const;
const recordLimitBytes = 16 * 1024;
const hashPattern = /^[a-f0-9]{64}$/;
const evaluationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const experimentIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const remoteRunIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const metricKeyPattern = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,249}$/;

/** Describes the durable local state of one fixed MLflow result publication. */
export type MlflowResultPublicationState =
	| { kind: "missing" }
	| { kind: "outcome_unknown"; operationId: string; projection: MlflowResultProjection }
	| { kind: "confirmed"; operationId: string; projection: MlflowResultProjection };

/** Reports whether this caller created the permanent result send claim. */
export type MlflowResultClaimResult =
	| { kind: "first_claim"; operationId: string; projection: MlflowResultProjection }
	| { kind: "existing"; state: Exclude<MlflowResultPublicationState, { kind: "missing" }> };

/** Carries a safe status for local MLflow result publication failures. */
export class MlflowResultStoreError extends Error {
	readonly status: 400 | 404 | 409 | 500;

	constructor(status: 400 | 404 | 409 | 500) {
		super(resultStoreMessage(status));
		this.name = "MlflowResultStoreError";
		this.status = status;
	}
}

interface StoredClaim {
	schemaVersion: 1;
	kind: "mlflow_result_claim";
	operationId: string;
	evaluationId: string;
	intentHash: string;
	experimentId: string;
	remoteRunId: string;
	projection: MlflowResultProjection;
	claimedAt: string;
}

interface StoredReceipt {
	schemaVersion: 1;
	kind: "mlflow_result_receipt";
	operationId: string;
	evaluationId: string;
	intentHash: string;
	payloadHash: string;
	confirmedAt: string;
}

interface CurrentOperation {
	operationId: string;
	intent: MlflowPublicationIntent;
	run: Extract<MlflowRunPublicationState, { kind: "linked" }>;
	projection: MlflowResultProjection;
	claim: StoredClaim | null;
	state: MlflowResultPublicationState;
}

/** Stores a fixed result projection behind an immutable claim and confirmation. */
export class MlflowResultStore {
	private readonly agentDir: string;
	private readonly runStore: MlEvaluationRunStore;
	private readonly publicationStore: MlflowPublicationStore;

	constructor(agentDir: string) {
		this.agentDir = agentDir;
		this.runStore = new MlEvaluationRunStore(agentDir);
		this.publicationStore = new MlflowPublicationStore(agentDir);
	}

	/** Reads the local result publication state after validating its current source binding. */
	async read(evaluationId: string): Promise<MlflowResultPublicationState> {
		return (await this.readCurrent(evaluationId)).state;
	}

	/** Permanently claims the one send opportunity or returns its existing local state. */
	async claim(evaluationId: string): Promise<MlflowResultClaimResult> {
		const current = await this.readCurrent(evaluationId);
		if (current.state.kind !== "missing") return { kind: "existing", state: current.state };

		const claim: StoredClaim = {
			schemaVersion: 1,
			kind: "mlflow_result_claim",
			operationId: current.operationId,
			evaluationId,
			intentHash: current.intent.intentHash,
			experimentId: current.run.experimentId,
			remoteRunId: current.run.remoteRunId,
			projection: current.projection,
			claimedAt: new Date().toISOString(),
		};
		await ensureDirectory(this.directory());
		const created = await publishImmutable(this.claimPath(current.operationId), claim);
		const published = await this.readCurrent(evaluationId);
		if (published.state.kind === "missing") throw storageError();
		if (
			created &&
			published.state.kind === "outcome_unknown" &&
			published.claim &&
			sameClaim(published.claim, claim)
		) {
			return { kind: "first_claim", operationId: published.operationId, projection: published.projection };
		}
		return { kind: "existing", state: published.state };
	}

	/** Records a local confirmation for an existing claim without releasing its send permit. */
	async confirm(evaluationId: string): Promise<Extract<MlflowResultPublicationState, { kind: "confirmed" }>> {
		const current = await this.readCurrent(evaluationId);
		if (current.state.kind === "missing") throw conflictError();
		if (current.state.kind === "confirmed") return current.state;
		if (!current.claim) throw storageError();

		const receipt: StoredReceipt = {
			schemaVersion: 1,
			kind: "mlflow_result_receipt",
			operationId: current.operationId,
			evaluationId,
			intentHash: current.intent.intentHash,
			payloadHash: current.projection.payloadHash,
			confirmedAt: new Date().toISOString(),
		};
		await ensureDirectory(this.directory());
		await publishImmutable(this.receiptPath(current.operationId), receipt);
		const published = await this.readCurrent(evaluationId);
		if (published.state.kind !== "confirmed") throw storageError();
		return published.state;
	}

	private async readCurrent(evaluationId: string): Promise<CurrentOperation> {
		assertEvaluationId(evaluationId);
		const source = await readSource(this.runStore, evaluationId);
		const intent = await readIntent(this.publicationStore, evaluationId);
		if (!intent) throw notFoundError();
		if (intent.evaluationId !== source.runId || intent.localRunContentHash !== source.contentHash)
			throw storageError();
		const run = await readRun(this.publicationStore, evaluationId);
		if (run.kind !== "linked") throw conflictError();

		let projection: MlflowResultProjection;
		try {
			projection = projectMlflowResult(source, run.remoteRunId);
		} catch {
			throw storageError();
		}
		const operationId = operationIdForEvaluation(evaluationId);
		const claim = await readStoredFile(this.agentDir, this.claimPath(operationId), (value) =>
			parseClaim(value, operationId, evaluationId),
		);
		const receipt = await readStoredFile(this.agentDir, this.receiptPath(operationId), (value) =>
			parseReceipt(value, operationId, evaluationId),
		);

		if (!claim) {
			if (receipt) throw storageError();
			return {
				operationId,
				intent,
				run,
				projection,
				claim: null,
				state: { kind: "missing" },
			};
		}
		if (
			claim.intentHash !== intent.intentHash ||
			claim.experimentId !== run.experimentId ||
			claim.remoteRunId !== run.remoteRunId ||
			!sameProjection(claim.projection, projection)
		)
			throw storageError();
		if (!receipt) {
			return {
				operationId,
				intent,
				run,
				projection,
				claim,
				state: { kind: "outcome_unknown", operationId, projection: claim.projection },
			};
		}
		if (
			receipt.operationId !== claim.operationId ||
			receipt.evaluationId !== claim.evaluationId ||
			receipt.intentHash !== claim.intentHash ||
			receipt.payloadHash !== claim.projection.payloadHash
		)
			throw storageError();
		return {
			operationId,
			intent,
			run,
			projection,
			claim,
			state: { kind: "confirmed", operationId, projection: claim.projection },
		};
	}

	private directory(): string {
		return join(this.agentDir, ...directoryParts);
	}

	private claimPath(operationId: string): string {
		return join(this.directory(), `${operationId}.claim.json`);
	}

	private receiptPath(operationId: string): string {
		return join(this.directory(), `${operationId}.confirmed.json`);
	}
}

async function readSource(store: MlEvaluationRunStore, evaluationId: string): Promise<MlEvaluationRunRecord> {
	try {
		const source = await store.read(evaluationId);
		if (!source) throw notFoundError();
		return source;
	} catch (error) {
		if (error instanceof MlflowResultStoreError) throw error;
		if (error instanceof MlEvaluationRunError && error.status === 404) throw notFoundError();
		throw storageError();
	}
}

async function readIntent(
	store: MlflowPublicationStore,
	evaluationId: string,
): Promise<MlflowPublicationIntent | null> {
	try {
		return await store.readIntent(evaluationId);
	} catch (error) {
		if (error instanceof MlflowPublicationStoreError && error.status === 404) throw notFoundError();
		throw storageError();
	}
}

async function readRun(store: MlflowPublicationStore, evaluationId: string): Promise<MlflowRunPublicationState> {
	try {
		return await store.readRun(evaluationId);
	} catch (error) {
		if (error instanceof MlflowPublicationStoreError && error.status === 404) throw notFoundError();
		throw storageError();
	}
}

function parseClaim(value: unknown, operationId: string, evaluationId: string): StoredClaim {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, [
			"schemaVersion",
			"kind",
			"operationId",
			"evaluationId",
			"intentHash",
			"experimentId",
			"remoteRunId",
			"projection",
			"claimedAt",
		]) ||
		value.schemaVersion !== 1 ||
		value.kind !== "mlflow_result_claim" ||
		value.operationId !== operationId ||
		value.evaluationId !== evaluationId ||
		!evaluationIdPattern.test(evaluationId) ||
		typeof value.intentHash !== "string" ||
		!hashPattern.test(value.intentHash) ||
		typeof value.experimentId !== "string" ||
		!experimentIdPattern.test(value.experimentId) ||
		typeof value.remoteRunId !== "string" ||
		!remoteRunIdPattern.test(value.remoteRunId) ||
		typeof value.claimedAt !== "string" ||
		!isIsoTimestamp(value.claimedAt)
	)
		throw storageError();
	return {
		schemaVersion: 1,
		kind: "mlflow_result_claim",
		operationId,
		evaluationId,
		intentHash: value.intentHash,
		experimentId: value.experimentId,
		remoteRunId: value.remoteRunId,
		projection: parseProjection(value.projection),
		claimedAt: value.claimedAt,
	};
}

function parseReceipt(value: unknown, operationId: string, evaluationId: string): StoredReceipt {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, [
			"schemaVersion",
			"kind",
			"operationId",
			"evaluationId",
			"intentHash",
			"payloadHash",
			"confirmedAt",
		]) ||
		value.schemaVersion !== 1 ||
		value.kind !== "mlflow_result_receipt" ||
		value.operationId !== operationId ||
		value.evaluationId !== evaluationId ||
		!evaluationIdPattern.test(evaluationId) ||
		typeof value.intentHash !== "string" ||
		!hashPattern.test(value.intentHash) ||
		typeof value.payloadHash !== "string" ||
		!hashPattern.test(value.payloadHash) ||
		typeof value.confirmedAt !== "string" ||
		!isIsoTimestamp(value.confirmedAt)
	)
		throw storageError();
	return {
		schemaVersion: 1,
		kind: "mlflow_result_receipt",
		operationId,
		evaluationId,
		intentHash: value.intentHash,
		payloadHash: value.payloadHash,
		confirmedAt: value.confirmedAt,
	};
}

function parseProjection(value: unknown): MlflowResultProjection {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, [
			"schemaVersion",
			"kind",
			"evaluationId",
			"localRunContentHash",
			"payload",
			"payloadHash",
		]) ||
		value.schemaVersion !== 1 ||
		value.kind !== "mlflow_result_projection" ||
		typeof value.evaluationId !== "string" ||
		!evaluationIdPattern.test(value.evaluationId) ||
		typeof value.localRunContentHash !== "string" ||
		!hashPattern.test(value.localRunContentHash) ||
		typeof value.payloadHash !== "string" ||
		!hashPattern.test(value.payloadHash)
	)
		throw storageError();
	return {
		schemaVersion: 1,
		kind: "mlflow_result_projection",
		evaluationId: value.evaluationId,
		localRunContentHash: value.localRunContentHash,
		payload: parsePayload(value.payload),
		payloadHash: value.payloadHash,
	};
}

function parsePayload(value: unknown): MlflowLogBatchInput {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, ["runId", "metrics", "params", "tags"]) ||
		typeof value.runId !== "string" ||
		!remoteRunIdPattern.test(value.runId) ||
		!isUnknownArray(value.metrics) ||
		value.metrics.length !== 2 ||
		!isUnknownArray(value.params) ||
		value.params.length !== 8 ||
		!isUnknownArray(value.tags) ||
		value.tags.length !== 0
	)
		throw storageError();
	const metrics: MlflowMetric[] = [];
	for (const metric of value.metrics) metrics.push(parseMetric(metric));
	const params: MlflowKeyValue[] = [];
	for (const param of value.params) params.push(parseKeyValue(param));
	return { runId: value.runId, metrics, params, tags: [] };
}

function parseMetric(value: unknown): MlflowMetric {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, ["key", "value", "timestamp", "step"]) ||
		typeof value.key !== "string" ||
		!metricKeyPattern.test(value.key) ||
		typeof value.value !== "number" ||
		!Number.isFinite(value.value) ||
		typeof value.timestamp !== "number" ||
		!Number.isSafeInteger(value.timestamp) ||
		value.timestamp < 0 ||
		typeof value.step !== "number" ||
		!Number.isSafeInteger(value.step)
	)
		throw storageError();
	return { key: value.key, value: value.value, timestamp: value.timestamp, step: value.step };
}

function parseKeyValue(value: unknown): MlflowKeyValue {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, ["key", "value"]) ||
		typeof value.key !== "string" ||
		!metricKeyPattern.test(value.key) ||
		typeof value.value !== "string"
	)
		throw storageError();
	return { key: value.key, value: value.value };
}

function sameClaim(left: StoredClaim, right: StoredClaim): boolean {
	return (
		left.schemaVersion === right.schemaVersion &&
		left.kind === right.kind &&
		left.operationId === right.operationId &&
		left.evaluationId === right.evaluationId &&
		left.intentHash === right.intentHash &&
		left.experimentId === right.experimentId &&
		left.remoteRunId === right.remoteRunId &&
		sameProjection(left.projection, right.projection) &&
		left.claimedAt === right.claimedAt
	);
}

function sameProjection(left: MlflowResultProjection, right: MlflowResultProjection): boolean {
	return (
		left.schemaVersion === right.schemaVersion &&
		left.kind === right.kind &&
		left.evaluationId === right.evaluationId &&
		left.localRunContentHash === right.localRunContentHash &&
		left.payloadHash === right.payloadHash &&
		samePayload(left.payload, right.payload)
	);
}

function samePayload(left: MlflowLogBatchInput, right: MlflowLogBatchInput): boolean {
	if (
		left.runId !== right.runId ||
		left.metrics.length !== right.metrics.length ||
		left.params.length !== right.params.length ||
		left.tags.length !== right.tags.length
	)
		return false;
	for (let index = 0; index < left.metrics.length; index++) {
		const leftMetric = left.metrics[index];
		const rightMetric = right.metrics[index];
		if (
			!leftMetric ||
			!rightMetric ||
			leftMetric.key !== rightMetric.key ||
			leftMetric.value !== rightMetric.value ||
			leftMetric.timestamp !== rightMetric.timestamp ||
			leftMetric.step !== rightMetric.step
		)
			return false;
	}
	for (let index = 0; index < left.params.length; index++) {
		const leftParam = left.params[index];
		const rightParam = right.params[index];
		if (!leftParam || !rightParam || leftParam.key !== rightParam.key || leftParam.value !== rightParam.value)
			return false;
	}
	return left.tags.length === 0;
}

function operationIdForEvaluation(evaluationId: string): string {
	return createHash("sha256")
		.update(JSON.stringify(["personal-agent:mlflow-operation", 1, "result_log_batch", evaluationId]), "utf8")
		.digest("hex");
}

function assertEvaluationId(evaluationId: string): void {
	if (!evaluationIdPattern.test(evaluationId)) throw invalidInputError();
}

async function readStoredFile<T>(agentDir: string, path: string, parse: (value: unknown) => T): Promise<T | null> {
	try {
		if (!(await hasDirectoryChain(agentDir))) return null;
		const metadata = await lstat(path);
		if (!metadata.isFile() || metadata.size > recordLimitBytes) throw storageError();
		const bytes = await readFile(path);
		if (bytes.byteLength > recordLimitBytes) throw storageError();
		const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		const value: unknown = JSON.parse(content);
		return parse(value);
	} catch (error) {
		if (error instanceof MlflowResultStoreError) throw error;
		if (hasErrorCode(error, "ENOENT")) return null;
		throw storageError();
	}
}

async function hasDirectoryChain(agentDir: string): Promise<boolean> {
	let path = agentDir;
	for (const part of directoryParts) {
		if (!(await isDirectoryOrMissing(path))) return false;
		path = join(path, part);
	}
	return isDirectoryOrMissing(path);
}

async function isDirectoryOrMissing(path: string): Promise<boolean> {
	try {
		if (!(await stat(path)).isDirectory()) throw storageError();
		return true;
	} catch (error) {
		if (error instanceof MlflowResultStoreError) throw error;
		if (hasErrorCode(error, "ENOENT")) return false;
		throw storageError();
	}
}

async function ensureDirectory(path: string): Promise<void> {
	try {
		await mkdir(path, { recursive: true, mode: 0o700 });
	} catch {
		throw storageError();
	}
}

async function publishImmutable(path: string, record: StoredClaim | StoredReceipt): Promise<boolean> {
	const content = JSON.stringify(record);
	if (Buffer.byteLength(content, "utf8") > recordLimitBytes) throw storageError();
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
			if (hasErrorCode(error, "EEXIST")) return false;
			throw storageError();
		}
	} catch (error) {
		if (error instanceof MlflowResultStoreError) throw error;
		throw storageError();
	} finally {
		if (ownsTemporary) await rm(temporary, { force: true }).catch(() => undefined);
	}
}

function isIsoTimestamp(value: string): boolean {
	const timestamp = new Date(value);
	return Number.isFinite(timestamp.valueOf()) && timestamp.toISOString() === value;
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
	const keys = Object.keys(value);
	return keys.length === expected.length && keys.every((key) => expected.includes(key));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is unknown[] {
	return Array.isArray(value);
}

function hasErrorCode(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}

function resultStoreMessage(status: 400 | 404 | 409 | 500): string {
	switch (status) {
		case 400:
			return "Invalid MLflow result publication input";
		case 404:
			return "MLflow result publication source or binding not found";
		case 409:
			return "MLflow result publication binding conflict";
		case 500:
			return "MLflow result publication storage operation failed";
	}
}

function invalidInputError(): MlflowResultStoreError {
	return new MlflowResultStoreError(400);
}

function notFoundError(): MlflowResultStoreError {
	return new MlflowResultStoreError(404);
}

function conflictError(): MlflowResultStoreError {
	return new MlflowResultStoreError(409);
}

function storageError(): MlflowResultStoreError {
	return new MlflowResultStoreError(500);
}
