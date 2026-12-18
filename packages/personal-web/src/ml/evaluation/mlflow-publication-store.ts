// Persists immutable MLflow publication intents, claims, and linked receipts.

import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { type MlEvaluationRunRecord, MlEvaluationRunStore } from "./run-store.ts";

const publicationDirectoryParts = ["ml", "evaluation", "mlflow-publications"] as const;
const intentLimitBytes = 16 * 1024;
const hashPattern = /^[a-f0-9]{64}$/;
const evaluationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const experimentIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const runIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const experimentName = "personal-agent-ml-evaluation-v1";

/** Binds one local ML evaluation to its fixed MLflow target and run identity. */
export interface MlflowPublicationIntent {
	schemaVersion: 1;
	kind: "mlflow_publication_intent";
	evaluationId: string;
	localRunContentHash: string;
	origin: string;
	experimentName: "personal-agent-ml-evaluation-v1";
	runName: string;
	startTime: number;
	intentHash: string;
}

/** Describes the durable state of one shared experiment creation. */
export type MlflowExperimentPublicationState =
	| { kind: "missing" }
	| { kind: "outcome_unknown"; operationId: string }
	| { kind: "linked"; operationId: string; experimentId: string };

/** Describes the durable state of one evaluation run creation. */
export type MlflowRunPublicationState =
	| { kind: "missing" }
	| { kind: "outcome_unknown"; operationId: string; experimentId: string }
	| { kind: "linked"; operationId: string; experimentId: string; remoteRunId: string };

/** Reports whether a shared experiment claim was first published or already existed. */
export type MlflowExperimentClaimResult =
	| { kind: "first_claim"; operationId: string }
	| { kind: "existing"; state: Exclude<MlflowExperimentPublicationState, { kind: "missing" }> };

/** Reports whether an evaluation run claim was first published or already existed. */
export type MlflowRunClaimResult =
	| { kind: "first_claim"; operationId: string; experimentId: string }
	| { kind: "existing"; state: Exclude<MlflowRunPublicationState, { kind: "missing" }> };

/** Carries a safe HTTP-like status for local MLflow publication input and storage failures. */
export class MlflowPublicationStoreError extends Error {
	readonly status: 400 | 404 | 409 | 500;

	constructor(status: 400 | 404 | 409 | 500) {
		super(publicationMessage(status));
		this.name = "MlflowPublicationStoreError";
		this.status = status;
	}
}

interface ExperimentDescriptor {
	kind: "experiment_create";
	origin: string;
	experimentName: "personal-agent-ml-evaluation-v1";
	payloadHash: string;
}

interface RunDescriptor {
	kind: "run_create";
	evaluationId: string;
	intentHash: string;
	experimentOperationId: string;
	experimentId: string;
	payloadHash: string;
}

type PublicationDescriptor = ExperimentDescriptor | RunDescriptor;

interface StoredClaim {
	schemaVersion: 1;
	kind: "mlflow_write_claim";
	operationId: string;
	descriptor: PublicationDescriptor;
	claimedAt: string;
}

interface StoredReceipt {
	schemaVersion: 1;
	kind: "mlflow_link_receipt";
	operationId: string;
	descriptor: PublicationDescriptor;
	remoteId: string;
	linkedAt: string;
}

interface ExperimentRecords {
	state: MlflowExperimentPublicationState;
	claim: StoredClaim | null;
	receipt: StoredReceipt | null;
}

interface RunRecords {
	state: MlflowRunPublicationState;
	claim: StoredClaim | null;
	receipt: StoredReceipt | null;
}

/** Stores one immutable intent and its one-time MLflow write claims and receipts. */
export class MlflowPublicationStore {
	private readonly agentDir: string;
	private readonly directory: string;

	constructor(agentDir: string) {
		this.agentDir = agentDir;
		this.directory = join(agentDir, ...publicationDirectoryParts);
	}

	/** Creates or reuses an intent bound to the actual stored evaluation winner. */
	async createIntent(
		evaluationId: string,
		origin: string,
	): Promise<{ kind: "created" | "existing"; intent: MlflowPublicationIntent }> {
		assertEvaluationId(evaluationId);
		assertOrigin(origin);
		const source = await readSource(this.agentDir, evaluationId);
		const candidate = createIntent(source, origin);
		const path = this.intentPath(evaluationId);
		await ensureDirectory(join(this.directory, "intents"));
		const created = await publishImmutable(path, candidate);
		const winner = await readIntentFile(this.agentDir, path, evaluationId);
		if (!winner) throw storageError();
		if (!sameIntent(candidate, winner)) {
			if (created) throw storageError();
			throw conflictError();
		}
		return { kind: created ? "created" : "existing", intent: winner };
	}

	/** Reads one intent and verifies that its local source binding still matches. */
	async readIntent(evaluationId: string): Promise<MlflowPublicationIntent | null> {
		assertEvaluationId(evaluationId);
		const intent = await readIntentFile(this.agentDir, this.intentPath(evaluationId), evaluationId);
		if (!intent) return null;
		const source = await readSource(this.agentDir, evaluationId);
		const expected = createIntent(source, intent.origin);
		if (!sameIntent(intent, expected)) throw conflictError();
		return intent;
	}

	/** Publishes the one shared experiment claim, returning first-claim status only to its winner. */
	async claimExperiment(evaluationId: string): Promise<MlflowExperimentClaimResult> {
		assertEvaluationId(evaluationId);
		const intent = await this.requireIntent(evaluationId);
		const current = await readExperimentRecords(this.agentDir, intent);
		if (current.state.kind !== "missing") return { kind: "existing", state: current.state };

		const descriptor = createExperimentDescriptor(intent.origin);
		const operationId = experimentOperationId(intent.origin);
		const claim: StoredClaim = {
			schemaVersion: 1,
			kind: "mlflow_write_claim",
			operationId,
			descriptor,
			claimedAt: new Date().toISOString(),
		};
		await ensureDirectory(join(this.directory, "operations"));
		const created = await publishImmutable(this.operationPath(operationId, "claim"), claim);
		const published = await readExperimentRecords(this.agentDir, intent);
		if (published.state.kind === "missing") throw storageError();
		if (created && published.state.kind === "outcome_unknown" && published.claim?.claimedAt === claim.claimedAt) {
			return { kind: "first_claim", operationId };
		}
		return { kind: "existing", state: published.state };
	}

	/** Reads the current local state of the experiment claim and link receipt. */
	async readExperiment(evaluationId: string): Promise<MlflowExperimentPublicationState> {
		assertEvaluationId(evaluationId);
		const intent = await this.requireIntent(evaluationId);
		return (await readExperimentRecords(this.agentDir, intent)).state;
	}

	/** Links a previously claimed experiment to the ID verified by the caller. */
	async linkExperiment(
		evaluationId: string,
		experimentId: string,
	): Promise<Extract<MlflowExperimentPublicationState, { kind: "linked" }>> {
		assertEvaluationId(evaluationId);
		assertExperimentId(experimentId);
		const intent = await this.requireIntent(evaluationId);
		const current = await readExperimentRecords(this.agentDir, intent);
		if (!current.claim) throw conflictError();
		if (current.receipt) {
			if (current.receipt.remoteId !== experimentId) throw conflictError();
			return linkedExperimentState(current.state);
		}

		const receipt: StoredReceipt = {
			schemaVersion: 1,
			kind: "mlflow_link_receipt",
			operationId: current.claim.operationId,
			descriptor: current.claim.descriptor,
			remoteId: experimentId,
			linkedAt: new Date().toISOString(),
		};
		await ensureDirectory(join(this.directory, "operations"));
		await publishImmutable(this.operationPath(current.claim.operationId, "linked"), receipt);
		const linked = (await readExperimentRecords(this.agentDir, intent)).state;
		if (linked.kind === "missing" || linked.kind === "outcome_unknown") throw storageError();
		if (linked.experimentId !== experimentId) throw conflictError();
		return linked;
	}

	/** Publishes one evaluation run claim after its experiment has been linked. */
	async claimRun(evaluationId: string): Promise<MlflowRunClaimResult> {
		assertEvaluationId(evaluationId);
		const intent = await this.requireIntent(evaluationId);
		const parent = await readExperimentRecords(this.agentDir, intent);
		if (parent.state.kind !== "linked") throw conflictError();
		const current = await readRunRecords(this.agentDir, intent);
		if (current.state.kind !== "missing") return { kind: "existing", state: current.state };

		const descriptor = createRunDescriptor(intent, parent.state.experimentId);
		const operationId = runOperationId(intent.evaluationId);
		const claim: StoredClaim = {
			schemaVersion: 1,
			kind: "mlflow_write_claim",
			operationId,
			descriptor,
			claimedAt: new Date().toISOString(),
		};
		await ensureDirectory(join(this.directory, "operations"));
		const created = await publishImmutable(this.operationPath(operationId, "claim"), claim);
		const published = await readRunRecords(this.agentDir, intent);
		if (published.state.kind === "missing") throw storageError();
		if (created && published.state.kind === "outcome_unknown" && published.claim?.claimedAt === claim.claimedAt) {
			return { kind: "first_claim", operationId, experimentId: parent.state.experimentId };
		}
		return { kind: "existing", state: published.state };
	}

	/** Reads the current local state of one evaluation run claim and link receipt. */
	async readRun(evaluationId: string): Promise<MlflowRunPublicationState> {
		assertEvaluationId(evaluationId);
		const intent = await this.requireIntent(evaluationId);
		return (await readRunRecords(this.agentDir, intent)).state;
	}

	/** Links a previously claimed run to the ID verified by the caller. */
	async linkRun(
		evaluationId: string,
		remoteRunId: string,
	): Promise<Extract<MlflowRunPublicationState, { kind: "linked" }>> {
		assertEvaluationId(evaluationId);
		assertRunId(remoteRunId);
		const intent = await this.requireIntent(evaluationId);
		const current = await readRunRecords(this.agentDir, intent);
		if (!current.claim) throw conflictError();
		if (current.receipt) {
			if (current.receipt.remoteId !== remoteRunId) throw conflictError();
			return linkedRunState(current.state);
		}

		const receipt: StoredReceipt = {
			schemaVersion: 1,
			kind: "mlflow_link_receipt",
			operationId: current.claim.operationId,
			descriptor: current.claim.descriptor,
			remoteId: remoteRunId,
			linkedAt: new Date().toISOString(),
		};
		await ensureDirectory(join(this.directory, "operations"));
		await publishImmutable(this.operationPath(current.claim.operationId, "linked"), receipt);
		const linked = (await readRunRecords(this.agentDir, intent)).state;
		if (linked.kind === "missing" || linked.kind === "outcome_unknown") throw storageError();
		if (linked.remoteRunId !== remoteRunId) throw conflictError();
		return linked;
	}

	private intentPath(evaluationId: string): string {
		return join(this.directory, "intents", `${evaluationId}.json`);
	}

	private operationPath(operationId: string, suffix: "claim" | "linked"): string {
		return join(this.directory, "operations", `${operationId}.${suffix}.json`);
	}

	private async requireIntent(evaluationId: string): Promise<MlflowPublicationIntent> {
		const intent = await this.readIntent(evaluationId);
		if (!intent) throw notFoundError();
		return intent;
	}
}

function createIntent(source: MlEvaluationRunRecord, origin: string): MlflowPublicationIntent {
	const startTime = Date.parse(source.createdAt);
	if (!Number.isSafeInteger(startTime) || startTime < 0) throw storageError();
	const runName = `personal-agent-eval-${source.runId}`;
	return {
		schemaVersion: 1,
		kind: "mlflow_publication_intent",
		evaluationId: source.runId,
		localRunContentHash: source.contentHash,
		origin,
		experimentName,
		runName,
		startTime,
		intentHash: sha256([
			"personal-agent:mlflow-publication-intent",
			1,
			source.runId,
			source.contentHash,
			origin,
			experimentName,
			runName,
			startTime,
		]),
	};
}

async function readSource(agentDir: string, evaluationId: string): Promise<MlEvaluationRunRecord> {
	try {
		const record = await new MlEvaluationRunStore(agentDir).read(evaluationId);
		if (!record) throw notFoundError();
		return record;
	} catch (error) {
		if (error instanceof MlflowPublicationStoreError) throw error;
		throw storageError();
	}
}

async function readIntentFile(
	agentDir: string,
	path: string,
	evaluationId: string,
): Promise<MlflowPublicationIntent | null> {
	return readStoredFile(agentDir, path, "intents", (value) => parseIntent(value, evaluationId));
}

async function readExperimentRecords(agentDir: string, intent: MlflowPublicationIntent): Promise<ExperimentRecords> {
	const operationId = experimentOperationId(intent.origin);
	const expectedDescriptor = createExperimentDescriptor(intent.origin);
	const root = join(agentDir, ...publicationDirectoryParts, "operations");
	const claim = await readStoredFile(agentDir, join(root, `${operationId}.claim.json`), "operations", (value) =>
		parseClaim(value, operationId),
	);
	const receipt = await readStoredFile(agentDir, join(root, `${operationId}.linked.json`), "operations", (value) =>
		parseReceipt(value, operationId),
	);
	if (!claim) {
		if (receipt) throw storageError();
		return { state: { kind: "missing" }, claim: null, receipt: null };
	}
	if (claim.descriptor.kind !== "experiment_create" || !sameExperimentDescriptor(claim.descriptor, expectedDescriptor))
		throw storageError();
	if (!receipt) {
		return {
			state: { kind: "outcome_unknown", operationId },
			claim,
			receipt: null,
		};
	}
	if (
		receipt.descriptor.kind !== "experiment_create" ||
		!sameExperimentDescriptor(receipt.descriptor, claim.descriptor)
	)
		throw storageError();
	return {
		state: { kind: "linked", operationId, experimentId: receipt.remoteId },
		claim,
		receipt,
	};
}

async function readRunRecords(agentDir: string, intent: MlflowPublicationIntent): Promise<RunRecords> {
	const operationId = runOperationId(intent.evaluationId);
	const root = join(agentDir, ...publicationDirectoryParts, "operations");
	const claim = await readStoredFile(agentDir, join(root, `${operationId}.claim.json`), "operations", (value) =>
		parseClaim(value, operationId),
	);
	const receipt = await readStoredFile(agentDir, join(root, `${operationId}.linked.json`), "operations", (value) =>
		parseReceipt(value, operationId),
	);
	if (!claim) {
		if (receipt) throw storageError();
		return { state: { kind: "missing" }, claim: null, receipt: null };
	}
	const parent = await readExperimentRecords(agentDir, intent);
	if (parent.state.kind !== "linked") throw storageError();
	const expectedDescriptor = createRunDescriptor(intent, parent.state.experimentId);
	if (claim.descriptor.kind !== "run_create" || !sameRunDescriptor(claim.descriptor, expectedDescriptor))
		throw storageError();
	if (!receipt) {
		return {
			state: { kind: "outcome_unknown", operationId, experimentId: parent.state.experimentId },
			claim,
			receipt: null,
		};
	}
	if (receipt.descriptor.kind !== "run_create" || !sameRunDescriptor(receipt.descriptor, claim.descriptor))
		throw storageError();
	return {
		state: {
			kind: "linked",
			operationId,
			experimentId: parent.state.experimentId,
			remoteRunId: receipt.remoteId,
		},
		claim,
		receipt,
	};
}

function parseClaim(value: unknown, expectedOperationId: string): StoredClaim {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, ["schemaVersion", "kind", "operationId", "descriptor", "claimedAt"]) ||
		value.schemaVersion !== 1 ||
		value.kind !== "mlflow_write_claim" ||
		value.operationId !== expectedOperationId ||
		typeof value.claimedAt !== "string" ||
		!isIsoTimestamp(value.claimedAt)
	)
		throw storageError();
	const descriptor = parseDescriptor(value.descriptor, expectedOperationId);
	return {
		schemaVersion: 1,
		kind: "mlflow_write_claim",
		operationId: expectedOperationId,
		descriptor,
		claimedAt: value.claimedAt,
	};
}

function parseReceipt(value: unknown, expectedOperationId: string): StoredReceipt {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, ["schemaVersion", "kind", "operationId", "descriptor", "remoteId", "linkedAt"]) ||
		value.schemaVersion !== 1 ||
		value.kind !== "mlflow_link_receipt" ||
		value.operationId !== expectedOperationId ||
		typeof value.remoteId !== "string" ||
		typeof value.linkedAt !== "string" ||
		!isIsoTimestamp(value.linkedAt)
	)
		throw storageError();
	const descriptor = parseDescriptor(value.descriptor, expectedOperationId);
	if (!isRemoteIdForDescriptor(descriptor, value.remoteId)) throw storageError();
	return {
		schemaVersion: 1,
		kind: "mlflow_link_receipt",
		operationId: expectedOperationId,
		descriptor,
		remoteId: value.remoteId,
		linkedAt: value.linkedAt,
	};
}

function parseDescriptor(value: unknown, expectedOperationId: string): PublicationDescriptor {
	if (!isRecord(value) || typeof value.kind !== "string") throw storageError();
	switch (value.kind) {
		case "experiment_create": {
			if (
				!hasExactKeys(value, ["kind", "origin", "experimentName", "payloadHash"]) ||
				typeof value.origin !== "string" ||
				!isCanonicalOrigin(value.origin) ||
				value.experimentName !== experimentName ||
				typeof value.payloadHash !== "string" ||
				!hashPattern.test(value.payloadHash)
			)
				throw storageError();
			const descriptor: ExperimentDescriptor = {
				kind: "experiment_create",
				origin: value.origin,
				experimentName,
				payloadHash: value.payloadHash,
			};
			if (
				experimentOperationId(descriptor.origin) !== expectedOperationId ||
				!sameExperimentDescriptor(descriptor, createExperimentDescriptor(descriptor.origin))
			)
				throw storageError();
			return descriptor;
		}
		case "run_create": {
			if (
				!hasExactKeys(value, [
					"kind",
					"evaluationId",
					"intentHash",
					"experimentOperationId",
					"experimentId",
					"payloadHash",
				]) ||
				typeof value.evaluationId !== "string" ||
				!evaluationIdPattern.test(value.evaluationId) ||
				typeof value.intentHash !== "string" ||
				!hashPattern.test(value.intentHash) ||
				typeof value.experimentOperationId !== "string" ||
				!hashPattern.test(value.experimentOperationId) ||
				typeof value.experimentId !== "string" ||
				!experimentIdPattern.test(value.experimentId) ||
				typeof value.payloadHash !== "string" ||
				!hashPattern.test(value.payloadHash) ||
				runOperationId(value.evaluationId) !== expectedOperationId
			)
				throw storageError();
			return {
				kind: "run_create",
				evaluationId: value.evaluationId,
				intentHash: value.intentHash,
				experimentOperationId: value.experimentOperationId,
				experimentId: value.experimentId,
				payloadHash: value.payloadHash,
			};
		}
		default:
			throw storageError();
	}
}

function createExperimentDescriptor(origin: string): ExperimentDescriptor {
	return {
		kind: "experiment_create",
		origin,
		experimentName,
		payloadHash: sha256([
			"personal-agent:mlflow-experiment-create",
			1,
			experimentName,
			"classification_evaluation",
			"1",
		]),
	};
}

function createRunDescriptor(intent: MlflowPublicationIntent, experimentId: string): RunDescriptor {
	return {
		kind: "run_create",
		evaluationId: intent.evaluationId,
		intentHash: intent.intentHash,
		experimentOperationId: experimentOperationId(intent.origin),
		experimentId,
		payloadHash: sha256([
			"personal-agent:mlflow-run-create",
			1,
			experimentId,
			intent.runName,
			intent.startTime,
			intent.evaluationId,
			intent.localRunContentHash,
			"classification_evaluation",
			"1",
		]),
	};
}

function experimentOperationId(origin: string): string {
	return sha256(["personal-agent:mlflow-operation", 1, "experiment_create", origin, experimentName]);
}

function runOperationId(evaluationId: string): string {
	return sha256(["personal-agent:mlflow-operation", 1, "run_create", evaluationId]);
}

function sameExperimentDescriptor(left: ExperimentDescriptor, right: ExperimentDescriptor): boolean {
	return (
		left.kind === right.kind &&
		left.origin === right.origin &&
		left.experimentName === right.experimentName &&
		left.payloadHash === right.payloadHash
	);
}

function sameRunDescriptor(left: RunDescriptor, right: RunDescriptor): boolean {
	return (
		left.kind === right.kind &&
		left.evaluationId === right.evaluationId &&
		left.intentHash === right.intentHash &&
		left.experimentOperationId === right.experimentOperationId &&
		left.experimentId === right.experimentId &&
		left.payloadHash === right.payloadHash
	);
}

function isRemoteIdForDescriptor(descriptor: PublicationDescriptor, remoteId: string): boolean {
	switch (descriptor.kind) {
		case "experiment_create":
			return experimentIdPattern.test(remoteId);
		case "run_create":
			return runIdPattern.test(remoteId);
	}
}

function linkedExperimentState(
	state: MlflowExperimentPublicationState,
): Extract<MlflowExperimentPublicationState, { kind: "linked" }> {
	if (state.kind !== "linked") throw storageError();
	return state;
}

function linkedRunState(state: MlflowRunPublicationState): Extract<MlflowRunPublicationState, { kind: "linked" }> {
	if (state.kind !== "linked") throw storageError();
	return state;
}

function parseIntent(value: unknown, evaluationId: string): MlflowPublicationIntent {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, [
			"schemaVersion",
			"kind",
			"evaluationId",
			"localRunContentHash",
			"origin",
			"experimentName",
			"runName",
			"startTime",
			"intentHash",
		]) ||
		value.schemaVersion !== 1 ||
		value.kind !== "mlflow_publication_intent" ||
		typeof value.evaluationId !== "string" ||
		value.evaluationId !== evaluationId ||
		!evaluationIdPattern.test(value.evaluationId) ||
		typeof value.localRunContentHash !== "string" ||
		!hashPattern.test(value.localRunContentHash) ||
		typeof value.origin !== "string" ||
		!isCanonicalOrigin(value.origin) ||
		value.experimentName !== experimentName ||
		typeof value.runName !== "string" ||
		value.runName !== `personal-agent-eval-${evaluationId}` ||
		typeof value.startTime !== "number" ||
		!Number.isSafeInteger(value.startTime) ||
		value.startTime < 0 ||
		typeof value.intentHash !== "string" ||
		!hashPattern.test(value.intentHash)
	)
		throw storageError();
	const intent: MlflowPublicationIntent = {
		schemaVersion: 1,
		kind: "mlflow_publication_intent",
		evaluationId: value.evaluationId,
		localRunContentHash: value.localRunContentHash,
		origin: value.origin,
		experimentName,
		runName: value.runName,
		startTime: value.startTime,
		intentHash: value.intentHash,
	};
	if (intentHash(intent) !== intent.intentHash) throw storageError();
	return intent;
}

async function readStoredFile<T>(
	agentDir: string,
	path: string,
	subdirectory: "intents" | "operations",
	parse: (value: unknown) => T,
): Promise<T | null> {
	try {
		if (!(await hasDirectoryChain(agentDir, subdirectory))) return null;
		const metadata = await lstat(path);
		if (!metadata.isFile() || metadata.size > intentLimitBytes) throw storageError();
		const bytes = await readFile(path);
		if (bytes.byteLength > intentLimitBytes) throw storageError();
		const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		const value: unknown = JSON.parse(content);
		return parse(value);
	} catch (error) {
		if (error instanceof MlflowPublicationStoreError) throw error;
		if (hasErrorCode(error, "ENOENT")) return null;
		throw storageError();
	}
}

async function hasDirectoryChain(agentDir: string, subdirectory: "intents" | "operations"): Promise<boolean> {
	let path = agentDir;
	for (const part of [...publicationDirectoryParts, subdirectory]) {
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
		if (error instanceof MlflowPublicationStoreError) throw error;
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

async function publishImmutable(path: string, record: unknown): Promise<boolean> {
	const content = JSON.stringify(record);
	if (Buffer.byteLength(content, "utf8") > intentLimitBytes) throw storageError();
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
		if (error instanceof MlflowPublicationStoreError) throw error;
		throw storageError();
	} finally {
		if (ownsTemporary) await rm(temporary, { force: true }).catch(() => undefined);
	}
}

function sameIntent(left: MlflowPublicationIntent, right: MlflowPublicationIntent): boolean {
	return (
		left.schemaVersion === right.schemaVersion &&
		left.kind === right.kind &&
		left.evaluationId === right.evaluationId &&
		left.localRunContentHash === right.localRunContentHash &&
		left.origin === right.origin &&
		left.experimentName === right.experimentName &&
		left.runName === right.runName &&
		left.startTime === right.startTime &&
		left.intentHash === right.intentHash
	);
}

function intentHash(intent: MlflowPublicationIntent): string {
	return sha256([
		"personal-agent:mlflow-publication-intent",
		1,
		intent.evaluationId,
		intent.localRunContentHash,
		intent.origin,
		intent.experimentName,
		intent.runName,
		intent.startTime,
	]);
}

function assertEvaluationId(evaluationId: string): void {
	if (!evaluationIdPattern.test(evaluationId)) throw invalidInputError();
}

function assertExperimentId(remoteId: string): void {
	if (!experimentIdPattern.test(remoteId)) throw invalidInputError();
}

function assertRunId(remoteId: string): void {
	if (!runIdPattern.test(remoteId)) throw invalidInputError();
}

function assertOrigin(origin: string): void {
	if (!isCanonicalOrigin(origin)) throw invalidInputError();
}

function isCanonicalOrigin(origin: string): boolean {
	const match = /^http:\/\/(127\.0\.0\.1|localhost)(?::([1-9][0-9]{0,4}))?$/.exec(origin);
	if (!match) return false;
	if (match[2] !== undefined) {
		const port = Number(match[2]);
		if (!Number.isInteger(port) || port > 65535 || port === 80) return false;
	}
	try {
		return new URL(origin).origin === origin;
	} catch {
		return false;
	}
}

function sha256(parts: unknown[]): string {
	return createHash("sha256").update(JSON.stringify(parts), "utf8").digest("hex");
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

function hasErrorCode(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}

function publicationMessage(status: 400 | 404 | 409 | 500): string {
	switch (status) {
		case 400:
			return "Invalid MLflow publication input";
		case 404:
			return "MLflow publication source or intent not found";
		case 409:
			return "MLflow publication binding conflict";
		case 500:
			return "MLflow publication storage operation failed";
	}
}

function invalidInputError(): MlflowPublicationStoreError {
	return new MlflowPublicationStoreError(400);
}

function notFoundError(): MlflowPublicationStoreError {
	return new MlflowPublicationStoreError(404);
}

function conflictError(): MlflowPublicationStoreError {
	return new MlflowPublicationStoreError(409);
}

function storageError(): MlflowPublicationStoreError {
	return new MlflowPublicationStoreError(500);
}
