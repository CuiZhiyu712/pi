// Publishes and verifies immutable fixed-version evaluation snapshots.

import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	isOpikUuid,
	normalizeEvaluationTarget,
	validateOpikUuid,
	validateOpikVersionHash,
} from "../platforms/opik-evaluation.ts";
import { validateEvaluationItemData } from "./dataset.ts";
import type {
	EvaluationDatasetSnapshot,
	EvaluationDatasetSnapshotDraft,
	EvaluationSampleValidation,
	EvaluationSnapshotItem,
} from "./types.ts";

const snapshotLimitBytes = 8 * 1024 * 1024;
const itemLimit = 200;
const snapshotIdPattern = /^[a-f0-9]{64}$/;

/** Stores snapshots under a server-owned directory with immutable content-addressed identities. */
export class EvaluationSnapshotStore {
	private readonly root: string;

	constructor(root: string) {
		this.root = root;
	}

	/** Atomically publishes a complete snapshot, reusing only an identical existing version. */
	async publish(draft: EvaluationDatasetSnapshotDraft): Promise<EvaluationDatasetSnapshot> {
		const { snapshot, content } = prepareSnapshot(draft);
		const snapshotId = snapshot.snapshotId;
		await mkdir(this.root, { recursive: true, mode: 0o700 });
		const path = this.path(snapshotId);
		const temporary = `${path}.${randomUUID()}.tmp`;
		try {
			await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
			try {
				await link(temporary, path);
			} catch (error) {
				if (!isNodeError(error, "EEXIST")) throw new Error("Evaluation snapshot could not be published");
				const existing = await this.read(snapshotId);
				if (!existing) throw new Error("Evaluation snapshot disappeared during publication");
				if (existing.contentHash !== snapshot.contentHash)
					throw new Error("Evaluation snapshot conflicts with existing immutable content");
				return existing;
			}
			const published = await this.read(snapshotId);
			if (!published || published.contentHash !== snapshot.contentHash)
				throw new Error("Evaluation snapshot did not confirm its immutable content");
			return published;
		} finally {
			await rm(temporary, { force: true }).catch(() => undefined);
		}
	}

	/** Reads one immutable snapshot and verifies its schema, identity, counts, size and content hash. */
	async read(snapshotId: string): Promise<EvaluationDatasetSnapshot | null> {
		if (!snapshotIdPattern.test(snapshotId)) throw new Error("Evaluation snapshot ID is invalid");
		const path = this.path(snapshotId);
		try {
			const metadata = await lstat(path);
			if (!metadata.isFile() || metadata.size > snapshotLimitBytes)
				throw new Error("Evaluation snapshot is invalid or corrupted");
			const content = await readFile(path, "utf8");
			if (Buffer.byteLength(content, "utf8") > snapshotLimitBytes)
				throw new Error("Evaluation snapshot is invalid or corrupted");
			const value: unknown = JSON.parse(content);
			return parseSnapshot(value, snapshotId);
		} catch (error) {
			if (isNodeError(error, "ENOENT")) return null;
			if (error instanceof Error && error.message === "Evaluation snapshot is invalid or corrupted") throw error;
			throw new Error("Evaluation snapshot is invalid or corrupted");
		}
	}

	private path(snapshotId: string): string {
		return join(this.root, `${snapshotId}.json`);
	}
}

/** Validates a draft using the exact snapshot encoding and returns its serialized byte count. */
export function assertEvaluationSnapshotFits(draft: EvaluationDatasetSnapshotDraft): number {
	return prepareSnapshot(draft).byteLength;
}

/** Confirms that a complete draft still matches a previously stored snapshot identity and content hash. */
export function assertEvaluationSnapshotMatches(
	expected: EvaluationDatasetSnapshot,
	draft: EvaluationDatasetSnapshotDraft,
): void {
	const actual = prepareSnapshot(draft).snapshot;
	if (expected.snapshotId !== actual.snapshotId || expected.contentHash !== actual.contentHash)
		throw new Error("Evaluation snapshot draft conflicts with its immutable content");
}

function prepareSnapshot(draft: EvaluationDatasetSnapshotDraft): {
	snapshot: EvaluationDatasetSnapshot;
	content: string;
	byteLength: number;
} {
	const target = normalizeEvaluationTarget(draft.target);
	const snapshotId = stableSnapshotId(
		target.url,
		target.workspace,
		draft.datasetId,
		draft.versionId,
		draft.versionHash,
	);
	const withoutHash: Omit<EvaluationDatasetSnapshot, "contentHash"> = {
		schemaVersion: 1,
		snapshotId,
		target,
		datasetId: draft.datasetId,
		datasetName: draft.datasetName,
		projectId: draft.projectId,
		projectName: draft.projectName,
		versionId: draft.versionId,
		versionHash: draft.versionHash,
		itemsTotal: draft.itemsTotal,
		itemIds: draft.itemIds,
		items: draft.items,
	};
	validateSnapshotContent(withoutHash);
	const snapshot: EvaluationDatasetSnapshot = {
		...withoutHash,
		contentHash: hashContent(withoutHash),
	};
	const content = JSON.stringify(snapshot);
	const byteLength = Buffer.byteLength(content, "utf8");
	if (byteLength > snapshotLimitBytes) throw new Error("Evaluation snapshot exceeds the 8 MiB size limit");
	return { snapshot, content, byteLength };
}

function parseSnapshot(value: unknown, expectedId: string): EvaluationDatasetSnapshot {
	if (!isRecord(value) || value.schemaVersion !== 1 || value.snapshotId !== expectedId || !isRecord(value.target))
		throw new Error("Evaluation snapshot is invalid or corrupted");
	if (
		typeof value.target.url !== "string" ||
		typeof value.target.workspace !== "string" ||
		!isOpikUuid(value.datasetId) ||
		!isNonEmptyString(value.datasetName) ||
		!isOpikUuid(value.projectId) ||
		!isNonEmptyString(value.projectName) ||
		!isOpikUuid(value.versionId) ||
		!isNonEmptyString(value.versionHash) ||
		!isCount(value.itemsTotal) ||
		value.itemsTotal > itemLimit ||
		!Array.isArray(value.itemIds) ||
		!Array.isArray(value.items) ||
		typeof value.contentHash !== "string" ||
		!snapshotIdPattern.test(value.contentHash)
	)
		throw new Error("Evaluation snapshot is invalid or corrupted");
	try {
		validateOpikVersionHash(value.versionHash);
	} catch {
		throw new Error("Evaluation snapshot is invalid or corrupted");
	}
	const target = normalizeEvaluationTarget({ url: value.target.url, workspace: value.target.workspace });
	if (target.url !== value.target.url || target.workspace !== value.target.workspace)
		throw new Error("Evaluation snapshot is invalid or corrupted");
	const items: EvaluationSnapshotItem[] = [];
	for (const row of value.items) items.push(parseItem(row));
	const itemIds: string[] = [];
	const ids = new Set<string>();
	for (const id of value.itemIds) {
		if (!isOpikUuid(id) || ids.has(id)) throw new Error("Evaluation snapshot is invalid or corrupted");
		ids.add(id);
		itemIds.push(id);
	}
	if (
		value.itemsTotal !== items.length ||
		value.itemsTotal !== itemIds.length ||
		items.some((item, index) => item.id !== itemIds[index])
	)
		throw new Error("Evaluation snapshot is invalid or corrupted");
	const withoutHash: Omit<EvaluationDatasetSnapshot, "contentHash"> = {
		schemaVersion: 1,
		snapshotId: expectedId,
		target,
		datasetId: value.datasetId,
		datasetName: value.datasetName,
		projectId: value.projectId,
		projectName: value.projectName,
		versionId: value.versionId,
		versionHash: value.versionHash,
		itemsTotal: value.itemsTotal,
		itemIds,
		items,
	};
	if (
		stableSnapshotId(target.url, target.workspace, value.datasetId, value.versionId, value.versionHash) !==
			expectedId ||
		hashStoredContent(value) !== value.contentHash
	)
		throw new Error("Evaluation snapshot is invalid or corrupted");
	return { ...withoutHash, contentHash: value.contentHash };
}

function parseItem(value: unknown): EvaluationSnapshotItem {
	if (!isRecord(value) || !isOpikUuid(value.id) || !isRecord(value.validation))
		throw new Error("Evaluation snapshot is invalid or corrupted");
	const data = Object.hasOwn(value, "data") ? value.data : undefined;
	const validation = parseValidation(value.validation);
	if (!sameValidation(validation, validateEvaluationItemData(data)))
		throw new Error("Evaluation snapshot is invalid or corrupted");
	return {
		id: value.id,
		...(Object.hasOwn(value, "data") ? { data } : {}),
		validation,
	};
}

function parseValidation(value: Record<string, unknown>): EvaluationSampleValidation {
	if (value.kind === "valid" && typeof value.input === "string" && typeof value.expectedOutput === "string")
		return { kind: "valid", input: value.input, expectedOutput: value.expectedOutput };
	if (value.kind !== "invalid_input" || typeof value.reason !== "string")
		throw new Error("Evaluation snapshot is invalid or corrupted");
	if (
		value.reason === "data_not_object" ||
		value.reason === "input_missing" ||
		value.reason === "input_not_string" ||
		value.reason === "expected_output_missing" ||
		value.reason === "expected_output_not_string"
	)
		return { kind: "invalid_input", reason: value.reason };
	if (value.reason === "field_too_large" && (value.field === "input" || value.field === "expected_output"))
		return { kind: "invalid_input", reason: "field_too_large", field: value.field };
	throw new Error("Evaluation snapshot is invalid or corrupted");
}

function validateSnapshotContent(snapshot: Omit<EvaluationDatasetSnapshot, "contentHash">): void {
	if (
		snapshot.datasetName.length === 0 ||
		snapshot.projectName.length === 0 ||
		snapshot.versionHash.length === 0 ||
		!Number.isSafeInteger(snapshot.itemsTotal) ||
		snapshot.itemsTotal < 0 ||
		snapshot.itemsTotal > itemLimit ||
		snapshot.itemsTotal !== snapshot.items.length ||
		snapshot.itemsTotal !== snapshot.itemIds.length
	)
		throw new Error("Evaluation snapshot has inconsistent identity or item counts");
	validateOpikUuid(snapshot.datasetId, "dataset");
	validateOpikUuid(snapshot.projectId, "project");
	validateOpikUuid(snapshot.versionId, "version");
	validateOpikVersionHash(snapshot.versionHash);
	const ids = new Set<string>();
	for (let index = 0; index < snapshot.items.length; index++) {
		const item = snapshot.items[index];
		if (item.id !== snapshot.itemIds[index] || ids.has(item.id))
			throw new Error("Evaluation snapshot has duplicate or mismatched item IDs");
		validateOpikUuid(item.id, "item");
		ids.add(item.id);
		if (!sameValidation(item.validation, validateEvaluationItemData(item.data)))
			throw new Error("Evaluation snapshot has an invalid sample schema tag");
	}
}

function sameValidation(left: EvaluationSampleValidation, right: EvaluationSampleValidation): boolean {
	if (left.kind !== right.kind) return false;
	if (left.kind === "valid")
		return right.kind === "valid" && left.input === right.input && left.expectedOutput === right.expectedOutput;
	if (right.kind !== "invalid_input" || left.reason !== right.reason) return false;
	if (left.reason === "field_too_large") return right.reason === "field_too_large" && left.field === right.field;
	return right.reason !== "field_too_large";
}

function stableSnapshotId(
	url: string,
	workspace: string,
	datasetId: string,
	versionId: string,
	versionHash: string,
): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				"personal-agent:opik:evaluation-snapshot",
				1,
				url,
				workspace,
				datasetId,
				versionId,
				versionHash,
			]),
		)
		.digest("hex");
}

function hashContent(snapshot: Omit<EvaluationDatasetSnapshot, "contentHash">): string {
	return hashSerialized(snapshot);
}

function hashStoredContent(snapshot: Record<string, unknown>): string {
	return hashSerialized(Object.fromEntries(Object.entries(snapshot).filter(([key]) => key !== "contentHash")));
}

function hashSerialized(value: unknown): string {
	const serialized = JSON.stringify(value);
	if (serialized === undefined) throw new Error("Evaluation snapshot is invalid or corrupted");
	return createHash("sha256").update(serialized).digest("hex");
}

function isNodeError(error: unknown, code: string): boolean {
	// Node filesystem errors cross a runtime trust boundary and expose their error code here.
	return error instanceof Error && "code" in error && error.code === code;
}

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
