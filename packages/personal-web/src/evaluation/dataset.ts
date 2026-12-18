// Reads complete fixed-version Opik datasets and tags sample schema errors.

import {
	createOpikReadOperation,
	isOpikUuid,
	type OpikReadOperation,
	validateOpikUuid,
	validateOpikVersionHash,
} from "../platforms/opik-evaluation.ts";
import type { EvaluationSnapshotStore } from "./snapshot-store.ts";
import type {
	EvaluationDatasetCatalogEntry,
	EvaluationDatasetSnapshot,
	EvaluationDatasetSnapshotDraft,
	EvaluationDatasetVersion,
	EvaluationSampleValidation,
	EvaluationSnapshotItem,
	EvaluationTarget,
} from "./types.ts";

const catalogLimit = 500;
const versionLimit = 1000;
const itemLimit = 200;
const catalogPageSize = 100;
const versionPageSize = 100;
const itemPageSize = 25;
const fieldLimitBytes = 8 * 1024;

type PageKind = "datasets" | "versions" | "items";

interface WirePage {
	content: unknown[];
	total: number;
}

/** Keeps one dataset and project identity from the same bounded read operation. */
export interface EvaluationDatasetReadIdentity {
	dataset: EvaluationDatasetCatalogEntry;
	project: { id: string; name: string };
}

/** Preserves fields needed to verify the fixed SDK item protocol. */
export interface EvaluationDatasetSnapshotReadbackRow {
	id: string;
	source: unknown;
	traceId: unknown;
	spanId: unknown;
}

/** Returns complete snapshot content and row metadata before local publication. */
export interface EvaluationDatasetSnapshotDraftRead {
	draft: EvaluationDatasetSnapshotDraft;
	readbackRows: EvaluationDatasetSnapshotReadbackRow[];
}

/** Reads all accessible datasets without per-dataset version requests. */
export async function listEvaluationCatalog(target: EvaluationTarget): Promise<EvaluationDatasetCatalogEntry[]> {
	const operation = createOpikReadOperation(target);
	const rows = await readAllPages(
		(pageNumber, size) => operation.listDatasets(pageNumber, size),
		catalogLimit,
		catalogPageSize,
		"datasets",
		null,
	);
	const ids = new Set<string>();
	const datasets: EvaluationDatasetCatalogEntry[] = [];
	for (const row of rows) {
		const parsed = parseDataset(row, null);
		if (ids.has(parsed.id)) throw new Error("Opik dataset catalog contains duplicate IDs");
		ids.add(parsed.id);
		datasets.push(parsed);
	}
	return datasets;
}

/** Reads a complete bounded version list for one explicitly selected dataset. */
export async function listEvaluationVersions(
	target: EvaluationTarget,
	datasetId: string,
): Promise<EvaluationDatasetVersion[]> {
	return readEvaluationVersions(createOpikReadOperation(target), datasetId);
}

/** Reads and verifies one dataset and project inside an existing bounded read operation. */
export async function readEvaluationDatasetIdentity(
	operation: OpikReadOperation,
	datasetId: string,
): Promise<EvaluationDatasetReadIdentity> {
	validateOpikUuid(datasetId, "dataset");
	const dataset = parseDataset(await operation.getDataset(datasetId), datasetId);
	if (!dataset.projectId) throw new Error("Opik dataset has no project ID");
	const project = parseProject(await operation.getProject(dataset.projectId), dataset.projectId);
	return { dataset, project };
}

/** Reads every version for one dataset within the caller's bounded read operation. */
export async function readEvaluationVersions(
	operation: OpikReadOperation,
	datasetId: string,
): Promise<EvaluationDatasetVersion[]> {
	validateOpikUuid(datasetId, "dataset");
	return readVersions(operation, datasetId);
}

/** Reads a complete fixed-version draft and protocol metadata without publishing a snapshot. */
export async function readEvaluationSnapshotDraft(
	operation: OpikReadOperation,
	identity: EvaluationDatasetReadIdentity,
	selected: EvaluationDatasetVersion,
): Promise<EvaluationDatasetSnapshotDraftRead> {
	const datasetId = identity.dataset.id;
	validateOpikUuid(datasetId, "dataset");
	validateOpikUuid(selected.id, "version");
	if (selected.datasetId !== datasetId) throw new Error("Selected Opik dataset version is unavailable");
	const confirmed = parseVersion(await operation.getVersionByHash(datasetId, selected.versionHash), datasetId);
	if (
		confirmed.id !== selected.id ||
		confirmed.versionHash !== selected.versionHash ||
		confirmed.itemsTotal !== selected.itemsTotal
	)
		throw new Error("Opik dataset version readback does not match the selected version");
	if (confirmed.itemsTotal > itemLimit) throw new Error("Opik dataset version exceeds the 200-item limit");
	const rows = await readAllPages(
		(pageNumber, size) => operation.listItems(datasetId, confirmed.versionHash, pageNumber, size),
		itemLimit,
		itemPageSize,
		"items",
		confirmed.itemsTotal,
	);
	const ids = new Set<string>();
	const items: EvaluationSnapshotItem[] = [];
	const readbackRows: EvaluationDatasetSnapshotReadbackRow[] = [];
	for (const row of rows) {
		const item = parseItem(row, datasetId);
		if (ids.has(item.snapshotItem.id)) throw new Error("Opik dataset items contain duplicate IDs");
		ids.add(item.snapshotItem.id);
		items.push(item.snapshotItem);
		readbackRows.push(item.readbackRow);
	}
	const itemIds = items.map((item) => item.id);
	return {
		draft: {
			schemaVersion: 1,
			target: operation.target,
			datasetId: identity.dataset.id,
			datasetName: identity.dataset.name,
			projectId: identity.project.id,
			projectName: identity.project.name,
			versionId: confirmed.id,
			versionHash: confirmed.versionHash,
			itemsTotal: confirmed.itemsTotal,
			itemIds,
			items,
		},
		readbackRows,
	};
}

/** Reads and atomically stores the complete snapshot for an explicitly selected version ID. */
export async function loadEvaluationSnapshot(
	target: EvaluationTarget,
	datasetId: string,
	versionId: string,
	store: EvaluationSnapshotStore,
): Promise<EvaluationDatasetSnapshot> {
	validateOpikUuid(datasetId, "dataset");
	validateOpikUuid(versionId, "version");
	const operation = createOpikReadOperation(target);
	const identity = await readEvaluationDatasetIdentity(operation, datasetId);
	const versions = await readEvaluationVersions(operation, datasetId);
	const selected = versions.find((version) => version.id === versionId);
	if (!selected) throw new Error("Selected Opik dataset version is unavailable");
	const read = await readEvaluationSnapshotDraft(operation, identity, selected);
	return store.publish(read.draft);
}

/** Validates one wire data value without inferring expected output from other fields. */
export function validateEvaluationItemData(data: unknown): EvaluationSampleValidation {
	if (!isRecord(data)) return { kind: "invalid_input", reason: "data_not_object" };
	if (!Object.hasOwn(data, "input")) return { kind: "invalid_input", reason: "input_missing" };
	if (typeof data.input !== "string") return { kind: "invalid_input", reason: "input_not_string" };
	if (!Object.hasOwn(data, "expected_output")) return { kind: "invalid_input", reason: "expected_output_missing" };
	if (typeof data.expected_output !== "string") return { kind: "invalid_input", reason: "expected_output_not_string" };
	if (Buffer.byteLength(data.input, "utf8") > fieldLimitBytes)
		return { kind: "invalid_input", reason: "field_too_large", field: "input" };
	if (Buffer.byteLength(data.expected_output, "utf8") > fieldLimitBytes)
		return { kind: "invalid_input", reason: "field_too_large", field: "expected_output" };
	return { kind: "valid", input: data.input, expectedOutput: data.expected_output };
}

async function readVersions(operation: OpikReadOperation, datasetId: string): Promise<EvaluationDatasetVersion[]> {
	const rows = await readAllPages(
		(pageNumber, size) => operation.listVersions(datasetId, pageNumber, size),
		versionLimit,
		versionPageSize,
		"versions",
		null,
	);
	const ids = new Set<string>();
	const hashes = new Set<string>();
	const versions: EvaluationDatasetVersion[] = [];
	for (const row of rows) {
		const parsed = parseVersion(row, datasetId);
		if (ids.has(parsed.id) || hashes.has(parsed.versionHash))
			throw new Error("Opik dataset versions contain duplicate IDs or hashes");
		ids.add(parsed.id);
		hashes.add(parsed.versionHash);
		versions.push(parsed);
	}
	return versions;
}

async function readAllPages(
	fetchPage: (pageNumber: number, size: number) => Promise<unknown>,
	maximumTotal: number,
	requestSize: number,
	kind: PageKind,
	expectedTotal: number | null,
): Promise<unknown[]> {
	const maximumPages = Math.ceil(maximumTotal / requestSize);
	let total: number | null = null;
	const rows: unknown[] = [];
	for (let pageNumber = 1; pageNumber <= maximumPages; pageNumber++) {
		const page = parsePage(await fetchPage(pageNumber, requestSize), pageNumber, requestSize, kind);
		if (page.total > maximumTotal) throw new Error(`Opik ${kind} exceed the ${maximumTotal}-item limit`);
		if (total !== null && page.total !== total) throw new Error(`Opik ${kind} page total changed during pagination`);
		if (expectedTotal !== null && page.total !== expectedTotal)
			throw new Error(`Opik ${kind} total does not match the selected version`);
		total = page.total;
		rows.push(...page.content);
		if (rows.length > page.total) throw new Error(`Opik ${kind} returned more rows than its total`);
		if (page.content.length === 0 && rows.length < page.total)
			throw new Error(`Opik ${kind} pagination ended before the declared total`);
		if (rows.length === page.total) return rows;
	}
	throw new Error(`Opik ${kind} pagination did not return its declared total`);
}

function parsePage(value: unknown, expectedPage: number, requestSize: number, kind: PageKind): WirePage {
	if (!isRecord(value) || !Array.isArray(value.content)) throw new Error(`Invalid Opik ${kind} page`);
	if (
		!isSafeCount(value.page) ||
		value.page !== expectedPage ||
		!isSafeCount(value.size) ||
		value.size !== (kind === "versions" ? requestSize : value.content.length) ||
		value.content.length > requestSize ||
		!isSafeCount(value.total)
	)
		throw new Error(`Invalid Opik ${kind} page metadata`);
	if (kind !== "versions" && !isStringArray(value.sortable_by))
		throw new Error(`Invalid Opik ${kind} page sortable fields`);
	if (kind === "items" && !Array.isArray(value.columns)) throw new Error("Invalid Opik item page columns");
	return { content: value.content, total: value.total };
}

function parseDataset(value: unknown, expectedId: string | null): EvaluationDatasetCatalogEntry {
	if (!isRecord(value)) throw new Error("Invalid Opik dataset response");
	if (!isOpikUuid(value.id)) throw new Error("Invalid Opik dataset UUID");
	if (!isNonEmptyString(value.name)) throw new Error("Invalid Opik dataset name");
	if (expectedId !== null && value.id !== expectedId) throw new Error("Opik dataset ID did not match the selection");
	const projectIdValue = value.project_id;
	if (projectIdValue !== undefined && projectIdValue !== null && !isOpikUuid(projectIdValue))
		throw new Error("Invalid Opik dataset project UUID");
	return { id: value.id, name: value.name, projectId: projectIdValue ?? null };
}

function parseProject(value: unknown, expectedId: string): { id: string; name: string } {
	if (!isRecord(value)) throw new Error("Invalid Opik project response");
	if (!isOpikUuid(value.id)) throw new Error("Invalid Opik project UUID");
	if (value.id !== expectedId || !isNonEmptyString(value.name)) throw new Error("Invalid Opik project response");
	return { id: expectedId, name: value.name };
}

function parseVersion(value: unknown, datasetId: string): EvaluationDatasetVersion {
	if (!isRecord(value)) throw new Error("Invalid Opik dataset version response");
	if (!isOpikUuid(value.id) || !isOpikUuid(value.dataset_id)) throw new Error("Invalid Opik dataset version UUID");
	if (
		value.dataset_id !== datasetId ||
		!isNonEmptyString(value.version_hash) ||
		!isNonEmptyString(value.version_name) ||
		!isSafeCount(value.items_total)
	)
		throw new Error("Invalid Opik dataset version response");
	const versionHash = validateOpikVersionHash(value.version_hash);
	return {
		id: value.id,
		datasetId,
		versionHash,
		versionName: value.version_name,
		itemsTotal: value.items_total,
	};
}

function parseItem(
	value: unknown,
	datasetId: string,
): { snapshotItem: EvaluationSnapshotItem; readbackRow: EvaluationDatasetSnapshotReadbackRow } {
	if (!isRecord(value)) throw new Error("Invalid Opik dataset item response");
	if (!isOpikUuid(value.id) || !isOpikUuid(value.dataset_id)) throw new Error("Invalid Opik dataset item UUID");
	if (value.dataset_id !== datasetId) throw new Error("Invalid Opik dataset item identity");
	const validation = validateEvaluationItemData(value.data);
	return {
		snapshotItem: {
			id: value.id,
			...(Object.hasOwn(value, "data") ? { data: value.data } : {}),
			validation,
		},
		readbackRow: {
			id: value.id,
			source: value.source,
			traceId: value.trace_id,
			spanId: value.span_id,
		},
	};
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function isSafeCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
