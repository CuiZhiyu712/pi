// Persists permanent, immutable claims before Opik mutations may be sent.

import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { isOpikUuid, normalizeEvaluationTarget } from "../platforms/opik-evaluation.ts";
import type { EvaluationTarget } from "./types.ts";

const claimLimitBytes = 16 * 1024;
const operationIdPattern = /^[a-f0-9]{64}$/;
const hashPattern = /^[a-f0-9]{64}$/;
const canonicalUuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const uuidV7Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const invalidRecordMessage = "Evaluation write claim is invalid or corrupted";

type PublicationOwner = { kind: "publication"; taskSetId: string };
type RunOwner = { kind: "run"; runId: string };
type RunItemOwner = { kind: "run_item"; runId: string; datasetItemId: string };

/** Describes one write without storing payload, expected output, or credentials. */
export type EvaluationWriteDescriptor =
	| {
			schemaVersion: 1;
			kind: "dataset_create" | "dataset_items";
			owner: PublicationOwner;
			target: EvaluationTarget;
			resourceId: string;
			payloadHash: string;
	  }
	| {
			schemaVersion: 1;
			kind: "experiment_create" | "experiment_finalize";
			owner: RunOwner;
			target: EvaluationTarget;
			resourceId: string;
			payloadHash: string;
	  }
	| {
			schemaVersion: 1;
			kind: "trace_create" | "feedback_score" | "experiment_item";
			owner: RunItemOwner;
			target: EvaluationTarget;
			resourceId: string;
			payloadHash: string;
	  };

interface StoredClaim {
	schemaVersion: 1;
	operationId: string;
	descriptor: EvaluationWriteDescriptor;
	claimedAt: string;
}

interface StoredConfirmation {
	schemaVersion: 1;
	operationId: string;
	descriptor: EvaluationWriteDescriptor;
	confirmedAt: string;
}

/** Describes the durable state of one operation without inferring remote success. */
export type EvaluationWriteClaimRead =
	| { kind: "missing" }
	| {
			kind: "claimed_outcome_unknown";
			operationId: string;
			descriptor: EvaluationWriteDescriptor;
			claimedAt: string;
	  }
	| {
			kind: "confirmed";
			operationId: string;
			descriptor: EvaluationWriteDescriptor;
			claimedAt: string;
			confirmedAt: string;
	  };

/** Computes a stable SHA-256 ID from only the operation kind and its correlated owner. */
export function evaluationWriteOperationId(descriptor: EvaluationWriteDescriptor): string {
	return operationIdForDescriptor(normalizeDescriptor(descriptor));
}

/** Stores one-time write permits and immutable confirmations below the Opik evaluation directory. */
export class EvaluationWriteClaimStore {
	private readonly directory: string;

	constructor(agentDir: string) {
		this.directory = join(agentDir, "platforms", "opik", "evaluations", "write-claims");
	}

	/** Publishes one permanent claim; only this operation's atomic first publication permits sending. */
	async claim(
		descriptor: EvaluationWriteDescriptor,
	): Promise<{ kind: "first_claim" | "existing"; operationId: string }> {
		const normalized = normalizeDescriptor(descriptor);
		const operationId = operationIdForDescriptor(normalized);
		const current = await this.read(operationId);
		if (current.kind !== "missing") {
			assertSameDescriptor(current.descriptor, normalized);
			return { kind: "existing", operationId };
		}

		await mkdir(this.directory, { recursive: true, mode: 0o700 });
		const record: StoredClaim = {
			schemaVersion: 1,
			operationId,
			descriptor: normalized,
			claimedAt: new Date().toISOString(),
		};
		const created = await publishImmutable(
			this.claimPath(operationId),
			record,
			"Evaluation write claim could not be created",
		);
		const stored = await readStoredFile(this.claimPath(operationId), (value) => parseClaim(value, operationId));
		if (!stored) throw new Error(invalidRecordMessage);
		assertSameDescriptor(stored.descriptor, normalized);
		if (created) {
			if (stored.claimedAt !== record.claimedAt) throw new Error(invalidRecordMessage);
			return { kind: "first_claim", operationId };
		}
		return { kind: "existing", operationId };
	}

	/** Reads a claim as unknown until a separate confirmation marker has been recorded. */
	async read(operationId: string): Promise<EvaluationWriteClaimRead> {
		assertOperationId(operationId);
		const claim = await readStoredFile(this.claimPath(operationId), (value) => parseClaim(value, operationId));
		const confirmation = await readStoredFile(this.confirmationPath(operationId), (value) =>
			parseConfirmation(value, operationId),
		);
		if (!claim) {
			if (confirmation) throw new Error("Evaluation write confirmation is orphaned");
			return { kind: "missing" };
		}
		if (!confirmation)
			return {
				kind: "claimed_outcome_unknown",
				operationId,
				descriptor: claim.descriptor,
				claimedAt: claim.claimedAt,
			};
		assertSameDescriptor(claim.descriptor, confirmation.descriptor);
		return {
			kind: "confirmed",
			operationId,
			descriptor: claim.descriptor,
			claimedAt: claim.claimedAt,
			confirmedAt: confirmation.confirmedAt,
		};
	}

	/** Stores a caller's prior verified readback as a separate immutable marker; performs no network check. */
	async confirm(
		descriptor: EvaluationWriteDescriptor,
	): Promise<Extract<EvaluationWriteClaimRead, { kind: "confirmed" }>> {
		const normalized = normalizeDescriptor(descriptor);
		const operationId = operationIdForDescriptor(normalized);
		const current = await this.read(operationId);
		if (current.kind === "missing") throw new Error("Evaluation write confirmation requires an existing claim");
		assertSameDescriptor(current.descriptor, normalized);
		if (current.kind === "confirmed") return current;

		await mkdir(this.directory, { recursive: true, mode: 0o700 });
		const record: StoredConfirmation = {
			schemaVersion: 1,
			operationId,
			descriptor: normalized,
			confirmedAt: new Date().toISOString(),
		};
		const created = await publishImmutable(
			this.confirmationPath(operationId),
			record,
			"Evaluation write confirmation could not be created",
		);
		const result = await this.read(operationId);
		if (result.kind !== "confirmed") throw new Error(invalidRecordMessage);
		if (created && result.confirmedAt !== record.confirmedAt) throw new Error(invalidRecordMessage);
		return result;
	}

	private claimPath(operationId: string): string {
		return join(this.directory, `${operationId}.claim.json`);
	}

	private confirmationPath(operationId: string): string {
		return join(this.directory, `${operationId}.confirmed.json`);
	}
}

function normalizeDescriptor(descriptor: EvaluationWriteDescriptor): EvaluationWriteDescriptor {
	if (!uuidV7Pattern.test(descriptor.resourceId)) throw new Error("Evaluation write resource ID must be UUIDv7");
	if (!hashPattern.test(descriptor.payloadHash)) throw new Error("Evaluation write payload hash is invalid");
	const target = normalizeEvaluationTarget(descriptor.target);
	switch (descriptor.kind) {
		case "dataset_create":
		case "dataset_items":
			if (!hashPattern.test(descriptor.owner.taskSetId)) throw new Error("Evaluation publication owner is invalid");
			return { ...descriptor, target };
		case "experiment_create":
		case "experiment_finalize":
			if (!isOpikUuid(descriptor.owner.runId)) throw new Error("Evaluation run owner is invalid");
			return {
				...descriptor,
				owner: { ...descriptor.owner, runId: descriptor.owner.runId.toLowerCase() },
				target,
			};
		case "trace_create":
		case "feedback_score":
		case "experiment_item":
			if (!isOpikUuid(descriptor.owner.runId) || !isOpikUuid(descriptor.owner.datasetItemId))
				throw new Error("Evaluation run-item owner is invalid");
			return {
				...descriptor,
				owner: {
					...descriptor.owner,
					runId: descriptor.owner.runId.toLowerCase(),
					datasetItemId: descriptor.owner.datasetItemId.toLowerCase(),
				},
				target,
			};
	}
}

function operationIdForDescriptor(descriptor: EvaluationWriteDescriptor): string {
	let identity: unknown[];
	switch (descriptor.kind) {
		case "dataset_create":
		case "dataset_items":
			identity = [descriptor.kind, descriptor.owner.kind, descriptor.owner.taskSetId];
			break;
		case "experiment_create":
		case "experiment_finalize":
			identity = [descriptor.kind, descriptor.owner.kind, descriptor.owner.runId];
			break;
		case "trace_create":
		case "feedback_score":
		case "experiment_item":
			identity = [descriptor.kind, descriptor.owner.kind, descriptor.owner.runId, descriptor.owner.datasetItemId];
			break;
	}
	const serialized = JSON.stringify(identity);
	return createHash("sha256").update(serialized, "utf8").digest("hex");
}

function parseClaim(value: unknown, expectedOperationId: string): StoredClaim {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, ["schemaVersion", "operationId", "descriptor", "claimedAt"]) ||
		value.schemaVersion !== 1 ||
		value.operationId !== expectedOperationId ||
		typeof value.claimedAt !== "string" ||
		!isIsoTimestamp(value.claimedAt)
	)
		throw new Error(invalidRecordMessage);
	const descriptor = parseDescriptor(value.descriptor);
	if (operationIdForDescriptor(descriptor) !== expectedOperationId) throw new Error(invalidRecordMessage);
	return { schemaVersion: 1, operationId: expectedOperationId, descriptor, claimedAt: value.claimedAt };
}

function parseConfirmation(value: unknown, expectedOperationId: string): StoredConfirmation {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, ["schemaVersion", "operationId", "descriptor", "confirmedAt"]) ||
		value.schemaVersion !== 1 ||
		value.operationId !== expectedOperationId ||
		typeof value.confirmedAt !== "string" ||
		!isIsoTimestamp(value.confirmedAt)
	)
		throw new Error(invalidRecordMessage);
	const descriptor = parseDescriptor(value.descriptor);
	if (operationIdForDescriptor(descriptor) !== expectedOperationId) throw new Error(invalidRecordMessage);
	return { schemaVersion: 1, operationId: expectedOperationId, descriptor, confirmedAt: value.confirmedAt };
}

function parseDescriptor(value: unknown): EvaluationWriteDescriptor {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, ["schemaVersion", "kind", "owner", "target", "resourceId", "payloadHash"])
	)
		throw new Error(invalidRecordMessage);
	if (
		value.schemaVersion !== 1 ||
		typeof value.resourceId !== "string" ||
		!uuidV7Pattern.test(value.resourceId) ||
		typeof value.payloadHash !== "string" ||
		!hashPattern.test(value.payloadHash)
	)
		throw new Error(invalidRecordMessage);
	const target = parseNormalizedTarget(value.target);
	switch (value.kind) {
		case "dataset_create":
		case "dataset_items": {
			if (
				!isRecord(value.owner) ||
				!hasExactKeys(value.owner, ["kind", "taskSetId"]) ||
				value.owner.kind !== "publication" ||
				typeof value.owner.taskSetId !== "string" ||
				!hashPattern.test(value.owner.taskSetId)
			)
				throw new Error(invalidRecordMessage);
			return {
				schemaVersion: 1,
				kind: value.kind,
				owner: { kind: "publication", taskSetId: value.owner.taskSetId },
				target,
				resourceId: value.resourceId,
				payloadHash: value.payloadHash,
			};
		}
		case "experiment_create":
		case "experiment_finalize": {
			if (
				!isRecord(value.owner) ||
				!hasExactKeys(value.owner, ["kind", "runId"]) ||
				value.owner.kind !== "run" ||
				typeof value.owner.runId !== "string" ||
				!canonicalUuidPattern.test(value.owner.runId)
			)
				throw new Error(invalidRecordMessage);
			return {
				schemaVersion: 1,
				kind: value.kind,
				owner: { kind: "run", runId: value.owner.runId },
				target,
				resourceId: value.resourceId,
				payloadHash: value.payloadHash,
			};
		}
		case "trace_create":
		case "feedback_score":
		case "experiment_item": {
			if (
				!isRecord(value.owner) ||
				!hasExactKeys(value.owner, ["kind", "runId", "datasetItemId"]) ||
				value.owner.kind !== "run_item" ||
				typeof value.owner.runId !== "string" ||
				!canonicalUuidPattern.test(value.owner.runId) ||
				typeof value.owner.datasetItemId !== "string" ||
				!canonicalUuidPattern.test(value.owner.datasetItemId)
			)
				throw new Error(invalidRecordMessage);
			return {
				schemaVersion: 1,
				kind: value.kind,
				owner: { kind: "run_item", runId: value.owner.runId, datasetItemId: value.owner.datasetItemId },
				target,
				resourceId: value.resourceId,
				payloadHash: value.payloadHash,
			};
		}
		default:
			throw new Error(invalidRecordMessage);
	}
}

function parseNormalizedTarget(value: unknown): EvaluationTarget {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, ["url", "workspace"]) ||
		typeof value.url !== "string" ||
		typeof value.workspace !== "string"
	)
		throw new Error(invalidRecordMessage);
	let target: EvaluationTarget;
	try {
		target = normalizeEvaluationTarget({ url: value.url, workspace: value.workspace });
	} catch {
		throw new Error(invalidRecordMessage);
	}
	if (target.url !== value.url || target.workspace !== value.workspace) throw new Error(invalidRecordMessage);
	return target;
}

function assertSameDescriptor(left: EvaluationWriteDescriptor, right: EvaluationWriteDescriptor): void {
	if (
		left.schemaVersion !== right.schemaVersion ||
		left.kind !== right.kind ||
		left.target.url !== right.target.url ||
		left.target.workspace !== right.target.workspace ||
		left.resourceId !== right.resourceId ||
		left.payloadHash !== right.payloadHash ||
		!sameOwner(left.owner, right.owner)
	)
		throw new Error("Evaluation write claim conflicts with its immutable descriptor");
}

function sameOwner(
	left: PublicationOwner | RunOwner | RunItemOwner,
	right: PublicationOwner | RunOwner | RunItemOwner,
): boolean {
	if (left.kind !== right.kind) return false;
	switch (left.kind) {
		case "publication":
			return right.kind === "publication" && left.taskSetId === right.taskSetId;
		case "run":
			return right.kind === "run" && left.runId === right.runId;
		case "run_item":
			return right.kind === "run_item" && left.runId === right.runId && left.datasetItemId === right.datasetItemId;
	}
}

async function publishImmutable(
	path: string,
	record: StoredClaim | StoredConfirmation,
	failureMessage: string,
): Promise<boolean> {
	const content = JSON.stringify(record);
	if (Buffer.byteLength(content, "utf8") > claimLimitBytes)
		throw new Error("Evaluation write claim exceeds the 16 KiB size limit");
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
			throw new Error(failureMessage);
		}
	} catch {
		throw new Error(failureMessage);
	} finally {
		await rm(temporary, { force: true }).catch(() => undefined);
	}
}

async function readStoredFile<T>(path: string, parse: (value: unknown) => T): Promise<T | null> {
	try {
		const metadata = await lstat(path);
		if (!metadata.isFile() || metadata.size > claimLimitBytes) throw new Error(invalidRecordMessage);
		const content = await readFile(path, "utf8");
		if (Buffer.byteLength(content, "utf8") > claimLimitBytes) throw new Error(invalidRecordMessage);
		const value: unknown = JSON.parse(content);
		return parse(value);
	} catch (error) {
		if (isNodeError(error, "ENOENT")) return null;
		if (error instanceof Error && error.message === invalidRecordMessage) throw error;
		throw new Error(invalidRecordMessage);
	}
}

function assertOperationId(operationId: string): void {
	if (!operationIdPattern.test(operationId)) throw new Error("Evaluation write operation ID is invalid");
}

function isIsoTimestamp(value: string): boolean {
	const timestamp = new Date(value);
	return Number.isFinite(timestamp.valueOf()) && timestamp.toISOString() === value;
}

function hasExactKeys(value: Record<string, unknown>, allowed: string[]): boolean {
	return Object.keys(value).length === allowed.length && allowed.every((key) => Object.hasOwn(value, key));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNodeError(error: unknown, code: string): boolean {
	// Node filesystem errors cross the local file trust boundary here.
	return error instanceof Error && "code" in error && error.code === code;
}
