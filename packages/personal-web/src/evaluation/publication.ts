// Publishes a saved task set once and completes only after full fixed-version readback.

import { createHash } from "node:crypto";
import { join } from "node:path";
import { createOpikReadOperation, normalizeEvaluationTarget } from "../platforms/opik-evaluation.ts";
import { type OpikEvaluationDatasetItemWrite, OpikEvaluationWriteClient } from "../platforms/opik-evaluation-write.ts";
import {
	type EvaluationDatasetSnapshotDraftRead,
	readEvaluationDatasetIdentity,
	readEvaluationSnapshotDraft,
	readEvaluationVersions,
} from "./dataset.ts";
import {
	type EvaluationTaskSetPublicationIntent,
	type EvaluationTaskSetPublicationReceipt,
	EvaluationTaskSetPublicationStore,
	evaluationPublicationDatasetDescription,
} from "./publication-store.ts";
import { assertEvaluationSnapshotFits, EvaluationSnapshotStore } from "./snapshot-store.ts";
import { EvaluationTaskSetStore } from "./task-set.ts";
import type {
	EvaluationDatasetSnapshot,
	EvaluationDatasetSnapshotDraft,
	EvaluationTarget,
	EvaluationTaskSetSample,
	StoredEvaluationTaskSet,
} from "./types.ts";
import {
	EvaluationWriteClaimStore,
	type EvaluationWriteDescriptor,
	evaluationWriteOperationId,
} from "./write-claims.ts";

const requestLimitBytes = 8 * 1024 * 1024;
const sampleLimit = 200;
const uuidV7Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Opik DatasetVersionService uses UUID-shaped IDs and CommitUtils' final eight UUID characters as version_hash.
const estimatedVersionId = "019a1234-5678-7000-8000-000000000002";
const estimatedVersionHash = "00000000";

/** Identifies a saved task set and the server-owned Opik destination for one publication. */
export interface EvaluationTaskSetPublicationInput {
	taskSetId: string;
	target: EvaluationTarget;
	projectName: string;
	signal: AbortSignal;
}

/** Reports a completed publication or the stage that requires a later explicit action. */
export type EvaluationTaskSetPublicationResult =
	| { kind: "published"; receipt: EvaluationTaskSetPublicationReceipt }
	| { kind: "awaiting_explicit_publish"; stage: "dataset" | "items" }
	| { kind: "outcome_unknown"; stage: "dataset" | "items" };

type PublicationMode = { kind: "publish" } | { kind: "reconcile" };
type PendingPublicationResult = Extract<
	EvaluationTaskSetPublicationResult,
	{ kind: "awaiting_explicit_publish" | "outcome_unknown" }
>;
type DatasetStage = { kind: "ready" } | { kind: "stopped"; result: PendingPublicationResult };

/** Publishes manually saved task sets without running a model or creating run resources. */
export class EvaluationTaskSetPublisher {
	private readonly taskSetStore: EvaluationTaskSetStore;
	private readonly publicationStore: EvaluationTaskSetPublicationStore;
	private readonly claimStore: EvaluationWriteClaimStore;
	private readonly snapshotStore: EvaluationSnapshotStore;

	constructor(agentDir: string) {
		this.taskSetStore = new EvaluationTaskSetStore(agentDir);
		this.publicationStore = new EvaluationTaskSetPublicationStore(agentDir);
		this.claimStore = new EvaluationWriteClaimStore(agentDir);
		this.snapshotStore = new EvaluationSnapshotStore(join(agentDir, "snapshots"));
	}

	/** Publishes missing resources once, then completes only after complete readback. */
	publish(input: EvaluationTaskSetPublicationInput): Promise<EvaluationTaskSetPublicationResult> {
		return this.run({ kind: "publish" }, input);
	}

	/** Reconciles existing remote state through reads and local immutable markers only. */
	reconcile(input: EvaluationTaskSetPublicationInput): Promise<EvaluationTaskSetPublicationResult> {
		return this.run({ kind: "reconcile" }, input);
	}

	private async run(
		mode: PublicationMode,
		input: EvaluationTaskSetPublicationInput,
	): Promise<EvaluationTaskSetPublicationResult> {
		assertActive(input.signal);
		validateProjectName(input.projectName);
		const target = normalizeEvaluationTarget(input.target);
		const taskSet = await this.taskSetStore.read(input.taskSetId);
		if (!taskSet) throw new Error("Evaluation publication task set is unavailable");
		const existingIntent = await this.publicationStore.readIntent(taskSet);
		if (existingIntent) assertRequestedBinding(existingIntent, target, input.projectName);
		const existingReceipt = await this.publicationStore.readReceipt(taskSet);
		if (existingReceipt) return this.readPublishedReceipt(existingReceipt);

		await this.publicationStore.prepare();
		const client = new OpikEvaluationWriteClient(target, input.signal);
		const project = parseProject(await client.retrieveProject(input.projectName), input.projectName);
		const intent = (await this.publicationStore.createIntent(taskSet, target, project)).intent;
		const rows = buildItemWrites(taskSet, intent);
		assertRequestSize(intent.datasetId, rows);
		assertEvaluationSnapshotFits(buildSnapshotCapacityDraft(intent, rows));
		const createDescriptor = datasetCreateDescriptor(target, intent);
		const datasetStage = await this.ensureDataset(mode, input.signal, client, createDescriptor, intent);
		if (datasetStage.kind === "stopped") return datasetStage.result;

		return this.publishItems(mode, input.signal, client, taskSet, intent, rows, target);
	}

	private async ensureDataset(
		mode: PublicationMode,
		signal: AbortSignal,
		client: OpikEvaluationWriteClient,
		descriptor: EvaluationWriteDescriptor,
		intent: EvaluationTaskSetPublicationIntent,
	): Promise<DatasetStage> {
		const operationId = evaluationWriteOperationId(descriptor);
		const remote = await client.getDataset(intent.datasetId);
		const claim = await this.claimStore.read(operationId);
		assertActive(signal);
		if (remote !== null) {
			assertRemoteDataset(remote, intent);
			await this.claimStore.claim(descriptor);
			assertActive(signal);
			await this.claimStore.confirm(descriptor);
			assertActive(signal);
			return { kind: "ready" };
		}
		if (claim.kind !== "missing") {
			await this.claimStore.claim(descriptor);
			if (claim.kind === "confirmed") throw new Error("Confirmed Opik dataset is missing");
			return { kind: "stopped", result: { kind: "outcome_unknown", stage: "dataset" } };
		}
		if (mode.kind === "reconcile")
			return { kind: "stopped", result: { kind: "awaiting_explicit_publish", stage: "dataset" } };

		assertActive(signal);
		const result = await this.claimStore.claim(descriptor);
		if (result.kind !== "first_claim")
			return { kind: "stopped", result: { kind: "outcome_unknown", stage: "dataset" } };
		if (signal.aborted) return { kind: "stopped", result: { kind: "outcome_unknown", stage: "dataset" } };
		try {
			await client.createDataset({
				id: intent.datasetId,
				name: intent.datasetName,
				projectId: intent.projectId,
				description: evaluationPublicationDatasetDescription(intent.taskSetId),
			});
		} catch {
			return { kind: "stopped", result: { kind: "outcome_unknown", stage: "dataset" } };
		}
		if (signal.aborted) return { kind: "stopped", result: { kind: "outcome_unknown", stage: "dataset" } };
		let created: unknown | null;
		try {
			created = await client.getDataset(intent.datasetId);
		} catch {
			return { kind: "stopped", result: { kind: "outcome_unknown", stage: "dataset" } };
		}
		if (created === null) return { kind: "stopped", result: { kind: "outcome_unknown", stage: "dataset" } };
		assertRemoteDataset(created, intent);
		assertActive(signal);
		await this.claimStore.confirm(descriptor);
		assertActive(signal);
		return { kind: "ready" };
	}

	private async publishItems(
		mode: PublicationMode,
		signal: AbortSignal,
		client: OpikEvaluationWriteClient,
		taskSet: StoredEvaluationTaskSet,
		intent: EvaluationTaskSetPublicationIntent,
		rows: OpikEvaluationDatasetItemWrite[],
		target: EvaluationTarget,
	): Promise<EvaluationTaskSetPublicationResult> {
		const descriptor = datasetItemsDescriptor(target, intent, rows);
		const operation = createOpikReadOperation(target);
		const identity = await readEvaluationDatasetIdentity(operation, intent.datasetId);
		assertDatasetIdentity(identity, intent);
		let versions = await readEvaluationVersions(operation, intent.datasetId);
		if (versions.length > 1) throw new Error("New Opik task-set dataset has multiple versions");
		if (versions.length === 0) {
			const current = await this.claimStore.read(evaluationWriteOperationId(descriptor));
			if (current.kind === "confirmed") throw new Error("Confirmed Opik dataset items have no version");
			if (current.kind === "claimed_outcome_unknown") {
				await this.claimStore.claim(descriptor);
				return { kind: "outcome_unknown", stage: "items" };
			}
			if (mode.kind === "reconcile") return { kind: "awaiting_explicit_publish", stage: "items" };
			assertActive(signal);
			const claim = await this.claimStore.claim(descriptor);
			if (claim.kind !== "first_claim") return { kind: "outcome_unknown", stage: "items" };
			if (signal.aborted) return { kind: "outcome_unknown", stage: "items" };
			try {
				await client.writeDatasetItems(intent.datasetId, rows);
			} catch {
				return { kind: "outcome_unknown", stage: "items" };
			}
			if (signal.aborted) return { kind: "outcome_unknown", stage: "items" };
			versions = await readEvaluationVersions(operation, intent.datasetId);
			if (versions.length === 0) return { kind: "outcome_unknown", stage: "items" };
			if (versions.length > 1) throw new Error("New Opik task-set dataset has multiple versions");
		}

		const selected = versions[0];
		if (!selected) throw new Error("New Opik task-set dataset has no fixed version");
		const read = await readEvaluationSnapshotDraft(operation, identity, selected);
		assertDraftMatchesTaskSet(read, taskSet, intent);
		assertActive(signal);
		await this.claimStore.claim(descriptor);
		assertActive(signal);
		await this.claimStore.confirm(descriptor);
		assertActive(signal);
		const snapshot = await this.snapshotStore.publish(read.draft);
		assertActive(signal);
		const receipt = await this.publicationStore.createReceipt(intent, snapshot);
		return { kind: "published", receipt };
	}

	private async readPublishedReceipt(
		receipt: EvaluationTaskSetPublicationReceipt,
	): Promise<EvaluationTaskSetPublicationResult> {
		const snapshot = await this.snapshotStore.read(receipt.snapshotId);
		if (!snapshot) throw new Error("Evaluation publication receipt references a missing snapshot");
		assertReceiptSnapshot(receipt, snapshot);
		return { kind: "published", receipt };
	}
}

function buildSnapshotCapacityDraft(
	intent: EvaluationTaskSetPublicationIntent,
	rows: readonly OpikEvaluationDatasetItemWrite[],
): EvaluationDatasetSnapshotDraft {
	return {
		schemaVersion: 1,
		target: intent.target,
		datasetId: intent.datasetId,
		datasetName: intent.datasetName,
		projectId: intent.projectId,
		projectName: intent.projectName,
		versionId: estimatedVersionId,
		versionHash: estimatedVersionHash,
		itemsTotal: rows.length,
		itemIds: rows.map((row) => row.id),
		items: rows.map((row) => ({
			id: row.id,
			data: row.data,
			validation: {
				kind: "valid",
				input: row.data.input,
				expectedOutput: row.data.expected_output,
			},
		})),
	};
}

function buildItemWrites(
	taskSet: StoredEvaluationTaskSet,
	intent: EvaluationTaskSetPublicationIntent,
): OpikEvaluationDatasetItemWrite[] {
	if (taskSet.samples.length !== intent.rowIds.length || taskSet.samples.length > sampleLimit)
		throw new Error("Evaluation publication row mapping is invalid");
	return taskSet.samples.map((sample, index) => {
		const id = intent.rowIds[index];
		if (id === undefined) throw new Error("Evaluation publication row mapping is invalid");
		return {
			id,
			data: { sample_id: sample.sampleId, input: sample.input, expected_output: sample.expectedOutput },
		};
	});
}

function datasetCreateDescriptor(
	target: EvaluationTarget,
	intent: EvaluationTaskSetPublicationIntent,
): EvaluationWriteDescriptor {
	return {
		schemaVersion: 1,
		kind: "dataset_create",
		owner: { kind: "publication", taskSetId: intent.taskSetId },
		target,
		resourceId: intent.datasetId,
		payloadHash: datasetCreatePayloadHash(intent),
	};
}

function datasetItemsDescriptor(
	target: EvaluationTarget,
	intent: EvaluationTaskSetPublicationIntent,
	rows: readonly OpikEvaluationDatasetItemWrite[],
): EvaluationWriteDescriptor {
	return {
		schemaVersion: 1,
		kind: "dataset_items",
		owner: { kind: "publication", taskSetId: intent.taskSetId },
		target,
		resourceId: intent.datasetId,
		payloadHash: datasetItemsPayloadHash(intent.datasetId, rows),
	};
}

function datasetCreatePayloadHash(intent: EvaluationTaskSetPublicationIntent): string {
	const hash = createHash("sha256");
	hash.update("personal-agent:opik:dataset-create:1\0", "utf8");
	for (const value of [
		intent.datasetId,
		intent.datasetName,
		intent.projectId,
		evaluationPublicationDatasetDescription(intent.taskSetId),
	])
		updateHashText(hash, value);
	return hash.digest("hex");
}

/** Hashes the typed write semantics, not the HTTP adapter's serialized request bytes. */
function datasetItemsPayloadHash(datasetId: string, rows: readonly OpikEvaluationDatasetItemWrite[]): string {
	const hash = createHash("sha256");
	hash.update("personal-agent:opik:dataset-items:1\0", "utf8");
	updateHashText(hash, datasetId);
	for (const row of rows) {
		updateHashText(hash, row.id);
		updateHashText(hash, "sdk");
		updateHashText(hash, row.data.sample_id);
		updateHashText(hash, row.data.input);
		updateHashText(hash, row.data.expected_output);
		updateHashText(hash, "trace_id:null");
		updateHashText(hash, "span_id:null");
	}
	return hash.digest("hex");
}

function updateHashText(hash: ReturnType<typeof createHash>, value: string): void {
	const encoded = JSON.stringify(value);
	const byteLength = Buffer.byteLength(encoded, "utf8");
	hash.update(`${byteLength}:`, "utf8");
	hash.update(encoded, "utf8");
}

function assertRequestSize(datasetId: string, rows: readonly OpikEvaluationDatasetItemWrite[]): void {
	let size = Buffer.byteLength(`{"dataset_id":${JSON.stringify(datasetId)},"items":[`, "utf8") + 2;
	for (let index = 0; index < rows.length; index++) {
		const row = rows[index];
		if (!row) throw new Error("Evaluation publication row mapping is invalid");
		if (index > 0) size++;
		const data = JSON.stringify(row.data);
		if (data === undefined) throw new Error("Evaluation dataset item JSON is invalid");
		size += Buffer.byteLength(`{"id":${JSON.stringify(row.id)},"source":"sdk","data":`, "utf8");
		size += Buffer.byteLength(data, "utf8");
		size += Buffer.byteLength(',"trace_id":null,"span_id":null}', "utf8");
		if (size > requestLimitBytes) throw new Error("Evaluation dataset items request exceeds the 8 MiB size limit");
	}
}

function parseProject(value: unknown, expectedName: string): { id: string; name: string } {
	if (!isRecord(value) || typeof value.id !== "string" || !isUuidV7(value.id) || value.name !== expectedName)
		throw new Error("Opik project does not match the configured project name");
	return { id: value.id.toLowerCase(), name: expectedName };
}

function assertRemoteDataset(value: unknown, intent: EvaluationTaskSetPublicationIntent): void {
	if (
		!isRecord(value) ||
		typeof value.id !== "string" ||
		!isUuidV7(value.id) ||
		value.id.toLowerCase() !== intent.datasetId ||
		value.name !== intent.datasetName ||
		typeof value.project_id !== "string" ||
		value.project_id.toLowerCase() !== intent.projectId ||
		value.description !== evaluationPublicationDatasetDescription(intent.taskSetId)
	)
		throw new Error("Opik dataset does not match its immutable publication intent");
}

function assertDatasetIdentity(
	identity: Awaited<ReturnType<typeof readEvaluationDatasetIdentity>>,
	intent: EvaluationTaskSetPublicationIntent,
): void {
	if (
		identity.dataset.id.toLowerCase() !== intent.datasetId ||
		identity.dataset.name !== intent.datasetName ||
		identity.dataset.projectId?.toLowerCase() !== intent.projectId ||
		identity.project.id.toLowerCase() !== intent.projectId ||
		identity.project.name !== intent.projectName
	)
		throw new Error("Opik dataset readback conflicts with its publication intent");
}

function assertDraftMatchesTaskSet(
	read: EvaluationDatasetSnapshotDraftRead,
	taskSet: StoredEvaluationTaskSet,
	intent: EvaluationTaskSetPublicationIntent,
): void {
	const { draft, readbackRows } = read;
	if (
		draft.itemsTotal !== taskSet.samples.length ||
		draft.items.length !== taskSet.samples.length ||
		draft.itemIds.length !== taskSet.samples.length ||
		readbackRows.length !== taskSet.samples.length ||
		draft.datasetId !== intent.datasetId ||
		draft.datasetName !== intent.datasetName ||
		draft.projectId !== intent.projectId ||
		draft.projectName !== intent.projectName ||
		draft.target.url !== intent.target.url ||
		draft.target.workspace !== intent.target.workspace
	)
		throw new Error("Opik task-set version has a mismatched identity or item count");

	const expectedByRowId = new Map<string, EvaluationTaskSetSample>();
	for (let index = 0; index < taskSet.samples.length; index++) {
		const sample = taskSet.samples[index];
		const rowId = intent.rowIds[index];
		if (!sample || !rowId || expectedByRowId.has(rowId))
			throw new Error("Evaluation publication row mapping is invalid");
		expectedByRowId.set(rowId, sample);
	}
	const metadataByRowId = new Map<string, (typeof readbackRows)[number]>();
	for (const row of readbackRows) {
		if (metadataByRowId.has(row.id)) throw new Error("Opik task-set version contains duplicate row IDs");
		metadataByRowId.set(row.id, row);
	}
	const verified = new Set<string>();
	for (let index = 0; index < draft.items.length; index++) {
		const item = draft.items[index];
		const itemId = draft.itemIds[index];
		if (!item || itemId !== item.id || verified.has(item.id))
			throw new Error("Opik task-set version contains missing or duplicate row IDs");
		const sample = expectedByRowId.get(item.id);
		const metadata = metadataByRowId.get(item.id);
		if (!sample || !metadata) throw new Error("Opik task-set version contains an unexpected row ID");
		if (
			metadata.source !== "sdk" ||
			(metadata.traceId !== null && metadata.traceId !== undefined) ||
			(metadata.spanId !== null && metadata.spanId !== undefined)
		)
			throw new Error("Opik task-set row has unexpected source or trace metadata");
		if (!isRecord(item.data) || !hasExactKeys(item.data, ["sample_id", "input", "expected_output"]))
			throw new Error("Opik task-set row data does not match the manual item schema");
		if (
			typeof item.data.sample_id !== "string" ||
			typeof item.data.input !== "string" ||
			typeof item.data.expected_output !== "string" ||
			item.data.sample_id !== sample.sampleId ||
			item.data.input !== sample.input ||
			item.data.expected_output !== sample.expectedOutput
		)
			throw new Error("Opik task-set row data conflicts with the manually authored sample");
		verified.add(item.id);
	}
	if (verified.size !== expectedByRowId.size || metadataByRowId.size !== expectedByRowId.size)
		throw new Error("Opik task-set version is missing expected rows");
}

function assertReceiptSnapshot(
	receipt: EvaluationTaskSetPublicationReceipt,
	snapshot: EvaluationDatasetSnapshot,
): void {
	if (
		snapshot.snapshotId !== receipt.snapshotId ||
		snapshot.contentHash !== receipt.snapshotContentHash ||
		snapshot.target.url !== receipt.target.url ||
		snapshot.target.workspace !== receipt.target.workspace ||
		snapshot.datasetId !== receipt.datasetId ||
		snapshot.datasetName !== receipt.datasetName ||
		snapshot.projectId !== receipt.projectId ||
		snapshot.projectName !== receipt.projectName ||
		snapshot.versionId !== receipt.versionId ||
		snapshot.versionHash !== receipt.versionHash ||
		snapshot.itemsTotal !== receipt.itemsTotal ||
		snapshot.itemIds.length !== receipt.rowIds.length ||
		new Set(snapshot.itemIds).size !== receipt.rowIds.length ||
		!snapshot.itemIds.every((id) => receipt.rowIds.includes(id))
	)
		throw new Error("Evaluation publication receipt conflicts with its immutable snapshot");
}

function assertRequestedBinding(
	intent: EvaluationTaskSetPublicationIntent,
	target: EvaluationTarget,
	projectName: string,
): void {
	if (
		intent.target.url !== target.url ||
		intent.target.workspace !== target.workspace ||
		intent.projectName !== projectName
	)
		throw new Error("Evaluation publication request conflicts with its immutable destination");
}

function validateProjectName(projectName: string): void {
	if (!projectName || projectName.length > 150) throw new Error("Evaluation publication project name is invalid");
}

function assertActive(signal: AbortSignal): void {
	if (signal.aborted) throw new Error("Evaluation publication cancelled");
}

function hasExactKeys(value: Record<string, unknown>, expected: string[]): boolean {
	const keys = Object.keys(value);
	return keys.length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}

function isUuidV7(value: string): boolean {
	return uuidV7Pattern.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
