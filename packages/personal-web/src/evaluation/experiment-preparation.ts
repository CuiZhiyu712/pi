// Revalidates a fixed evaluation snapshot and prepares one stable Opik experiment.

import { createHash } from "node:crypto";
import { createOpikReadOperation, normalizeEvaluationTarget } from "../platforms/opik-evaluation.ts";
import { OpikEvaluationWriteClient, type OpikJsonObject } from "../platforms/opik-evaluation-write.ts";
import { readEvaluationDatasetIdentity, readEvaluationSnapshotDraft, readEvaluationVersions } from "./dataset.ts";
import { type EvaluationRemoteRunIntent, EvaluationRemoteRunStore } from "./remote-run-store.ts";
import type { EvaluationRunLease, EvaluationRunStore } from "./run-store.ts";
import { assertEvaluationSnapshotMatches, type EvaluationSnapshotStore } from "./snapshot-store.ts";
import type { EvaluationDatasetSnapshot, EvaluationRunRecord, EvaluationTarget } from "./types.ts";
import {
	EvaluationWriteClaimStore,
	type EvaluationWriteDescriptor,
	evaluationWriteOperationId,
} from "./write-claims.ts";

/** Supplies a run-store lease capability and server-owned Opik destination for one operation. */
export interface ExperimentPreparationInput {
	runId: string;
	lease: EvaluationRunLease;
	target: EvaluationTarget;
	signal: AbortSignal;
}

/** Enumerates the legal Opik experiment statuses returned by the fixed 2.3.9 API. */
export type EvaluationExperimentStatus = "running" | "completed" | "cancelled" | "failed";

/** Reports a fresh, confirmed running experiment or an operation whose remote outcome is unknown. */
export type EvaluationExperimentPreparationResult =
	| { kind: "prepared"; experimentId: string }
	| { kind: "outcome_unknown"; experimentId: string };

/** Reports a read-only experiment reconciliation result with its actual remote status. */
export type EvaluationExperimentReconciliationResult =
	| { kind: "confirmed"; experimentId: string; status: EvaluationExperimentStatus }
	| { kind: "awaiting_explicit_prepare" }
	| { kind: "outcome_unknown"; experimentId: string };

type ContextMode = { kind: "prepare" } | { kind: "reconcile" };

interface OperationContext {
	input: ExperimentPreparationInput;
	run: EvaluationRunRecord;
	snapshot: EvaluationDatasetSnapshot;
	target: EvaluationTarget;
	signal: AbortSignal;
}

/** Prepares and reconciles one stable running experiment for a lease-owned local evaluation run. */
export class EvaluationExperimentPreparer {
	private readonly runStore: EvaluationRunStore;
	private readonly snapshotStore: EvaluationSnapshotStore;
	private readonly remoteRunStore: EvaluationRemoteRunStore;
	private readonly claimStore: EvaluationWriteClaimStore;

	constructor(agentDir: string, runStore: EvaluationRunStore, snapshotStore: EvaluationSnapshotStore) {
		this.runStore = runStore;
		this.snapshotStore = snapshotStore;
		this.remoteRunStore = new EvaluationRemoteRunStore(agentDir);
		this.claimStore = new EvaluationWriteClaimStore(agentDir);
	}

	/** Revalidates the selected version and creates or confirms its stable running experiment once. */
	async prepare(input: ExperimentPreparationInput): Promise<EvaluationExperimentPreparationResult> {
		const context = await this.readContext(input, { kind: "prepare" });
		assertActive(context.signal);
		const stored = await this.remoteRunStore.createIntent(context.run, context.snapshot, context.target);
		const intent = stored.intent;
		if (context.signal.aborted) return unknownOutcome(intent);

		const readOperation = createOpikReadOperation(context.target, context.signal);
		await this.assertFreshSnapshot(context, readOperation);
		assertActive(context.signal);
		await this.assertActiveRun(context);
		assertActive(context.signal);
		const client = new OpikEvaluationWriteClient(context.target, context.signal);
		const descriptor = experimentCreateDescriptor(context.target, intent);
		const operationId = evaluationWriteOperationId(descriptor);
		const experiment = await readOperation.getExperiment(intent.experimentId);
		assertActive(context.signal);
		await this.assertActiveRun(context);
		assertActive(context.signal);
		const status = experiment === null ? null : assertExperimentMatches(experiment, intent);
		if (status !== null && status !== "running")
			throw new Error("Opik experiment is terminal and cannot be prepared as running");

		const claim = await this.claimStore.read(operationId);
		assertActive(context.signal);
		await this.assertActiveRun(context);
		assertActive(context.signal);
		if (claim.kind !== "missing") {
			await this.claimStore.claim(descriptor);
			assertActive(context.signal);
		}
		if (experiment === null) {
			if (claim.kind === "confirmed") throw new Error("Confirmed Opik experiment is missing");
			if (claim.kind === "claimed_outcome_unknown") return unknownOutcome(intent);
			const first = await this.claimStore.claim(descriptor);
			if (context.signal.aborted || first.kind !== "first_claim") return unknownOutcome(intent);
			try {
				await this.assertActiveRun(context);
				assertActive(context.signal);
				await client.createExperiment(experimentCreatePayload(intent));
			} catch {
				return unknownOutcome(intent);
			}
			if (context.signal.aborted) return unknownOutcome(intent);
			let created: unknown | null;
			try {
				await this.assertActiveRun(context);
				assertActive(context.signal);
				created = await readOperation.getExperiment(intent.experimentId);
			} catch {
				return unknownOutcome(intent);
			}
			if (context.signal.aborted || created === null) return unknownOutcome(intent);
			const createdStatus = assertExperimentMatches(created, intent);
			if (createdStatus !== "running") throw new Error("Opik experiment readback is not running");
			assertActive(context.signal);
			await this.assertActiveRun(context);
			if (context.signal.aborted) return unknownOutcome(intent);
			await this.claimStore.confirm(descriptor);
			assertActive(context.signal);
			return { kind: "prepared", experimentId: intent.experimentId };
		}

		if (claim.kind === "confirmed") return { kind: "prepared", experimentId: intent.experimentId };
		if (claim.kind === "missing") await this.claimStore.claim(descriptor);
		if (context.signal.aborted) return unknownOutcome(intent);
		await this.assertActiveRun(context);
		assertActive(context.signal);
		await this.claimStore.confirm(descriptor);
		assertActive(context.signal);
		return { kind: "prepared", experimentId: intent.experimentId };
	}

	/** Reads one stable experiment and records local confirmation without performing a remote mutation. */
	async reconcile(input: ExperimentPreparationInput): Promise<EvaluationExperimentReconciliationResult> {
		const context = await this.readContext(input, { kind: "reconcile" });
		assertActive(context.signal);
		const intent = await this.remoteRunStore.readIntent(context.run, context.snapshot, context.target);
		assertActive(context.signal);
		if (!intent) return { kind: "awaiting_explicit_prepare" };

		const descriptor = experimentCreateDescriptor(context.target, intent);
		const operationId = evaluationWriteOperationId(descriptor);
		const readOperation = createOpikReadOperation(context.target, context.signal);
		let experiment: unknown | null;
		try {
			experiment = await readOperation.getExperiment(intent.experimentId);
		} catch {
			return unknownReconciliation(intent);
		}
		if (context.signal.aborted) return unknownReconciliation(intent);
		await this.assertOwnedRun(context);
		if (context.signal.aborted) return unknownReconciliation(intent);
		const claim = await this.claimStore.read(operationId);
		if (context.signal.aborted) return unknownReconciliation(intent);
		if (claim.kind !== "missing") {
			await this.claimStore.claim(descriptor);
			if (context.signal.aborted) return unknownReconciliation(intent);
		}
		if (experiment === null) {
			if (claim.kind === "confirmed") throw new Error("Confirmed Opik experiment is missing");
			if (claim.kind === "claimed_outcome_unknown") return unknownReconciliation(intent);
			return { kind: "awaiting_explicit_prepare" };
		}

		const status = assertExperimentMatches(experiment, intent);
		if (claim.kind === "confirmed") return { kind: "confirmed", experimentId: intent.experimentId, status };
		if (claim.kind === "missing") await this.claimStore.claim(descriptor);
		if (context.signal.aborted) return unknownReconciliation(intent);
		await this.assertOwnedRun(context);
		if (context.signal.aborted) return unknownReconciliation(intent);
		await this.claimStore.confirm(descriptor);
		assertActive(context.signal);
		return { kind: "confirmed", experimentId: intent.experimentId, status };
	}

	private async readContext(input: ExperimentPreparationInput, mode: ContextMode): Promise<OperationContext> {
		assertActive(input.signal);
		const run = await this.runStore.readOwned(input.runId, input.lease);
		if (!run) throw new Error("Evaluation run is unavailable");
		assertActive(input.signal);
		const snapshot = await this.snapshotStore.read(run.snapshotId);
		if (!snapshot) throw new Error("Evaluation run snapshot is unavailable");
		assertActive(input.signal);
		const target = normalizeEvaluationTarget(input.target);
		assertLocalSnapshotBinding(run, snapshot, target);
		if (mode.kind === "prepare") {
			if (run.state.kind !== "running" || run.deadlineAt === null)
				throw new Error("Evaluation experiment preparation requires a running run with an active deadline");
			const remainingMs = Date.parse(run.deadlineAt) - Date.now();
			if (remainingMs <= 0) throw new Error("Evaluation experiment preparation deadline has expired");
			return {
				input,
				run,
				snapshot,
				target,
				signal: AbortSignal.any([input.signal, AbortSignal.timeout(remainingMs)]),
			};
		}
		return { input, run, snapshot, target, signal: input.signal };
	}

	private async assertFreshSnapshot(
		context: OperationContext,
		operation: ReturnType<typeof createOpikReadOperation>,
	): Promise<void> {
		const identity = await readEvaluationDatasetIdentity(operation, context.snapshot.datasetId);
		assertActive(context.signal);
		if (
			identity.dataset.id !== context.snapshot.datasetId ||
			identity.dataset.name !== context.snapshot.datasetName ||
			identity.dataset.projectId !== context.snapshot.projectId ||
			identity.project.id !== context.snapshot.projectId ||
			identity.project.name !== context.snapshot.projectName
		)
			throw new Error("Opik dataset or project identity conflicts with the fixed evaluation snapshot");

		const versions = await readEvaluationVersions(operation, context.snapshot.datasetId);
		assertActive(context.signal);
		const selected = versions.find((entry) => entry.id === context.snapshot.versionId);
		if (
			!selected ||
			selected.versionHash !== context.snapshot.versionHash ||
			selected.itemsTotal !== context.snapshot.itemsTotal
		)
			throw new Error("Opik selected version identity conflicts with the fixed evaluation snapshot");

		const read = await readEvaluationSnapshotDraft(operation, identity, selected);
		assertActive(context.signal);
		assertEvaluationSnapshotMatches(context.snapshot, read.draft);
	}

	private async assertActiveRun(context: OperationContext): Promise<void> {
		assertActive(context.signal);
		const current = await this.runStore.readOwned(context.input.runId, context.input.lease);
		if (!current) throw new Error("Evaluation run is unavailable");
		assertSameRunIdentity(context.run, current);
		if (
			current.state.kind !== "running" ||
			current.deadlineAt === null ||
			Date.parse(current.deadlineAt) <= Date.now()
		)
			throw new Error("Evaluation experiment preparation run is no longer active");
		assertActive(context.signal);
	}

	private async assertOwnedRun(context: OperationContext): Promise<void> {
		const current = await this.runStore.readOwned(context.input.runId, context.input.lease);
		if (!current) throw new Error("Evaluation run is unavailable");
		assertSameRunIdentity(context.run, current);
	}
}

function assertLocalSnapshotBinding(
	run: EvaluationRunRecord,
	snapshot: EvaluationDatasetSnapshot,
	target: EvaluationTarget,
): void {
	const runTarget = normalizeEvaluationTarget(run.target);
	const snapshotTarget = normalizeEvaluationTarget(snapshot.target);
	if (
		run.snapshotId !== snapshot.snapshotId ||
		run.contentHash !== snapshot.contentHash ||
		!sameTarget(runTarget, target) ||
		!sameTarget(snapshotTarget, target) ||
		run.datasetId !== snapshot.datasetId ||
		run.datasetName !== snapshot.datasetName ||
		run.projectId !== snapshot.projectId ||
		run.projectName !== snapshot.projectName ||
		run.versionId !== snapshot.versionId ||
		run.versionHash !== snapshot.versionHash ||
		run.items.length !== snapshot.itemIds.length ||
		run.items.length !== snapshot.itemsTotal ||
		snapshot.itemsTotal !== snapshot.items.length ||
		run.items.some((item, index) => item.sampleId !== snapshot.itemIds[index]) ||
		snapshot.items.some((item, index) => item.id !== snapshot.itemIds[index])
	)
		throw new Error("Evaluation run conflicts with its immutable snapshot binding");
}

function assertSameRunIdentity(expected: EvaluationRunRecord, current: EvaluationRunRecord): void {
	if (
		expected.runId !== current.runId ||
		expected.snapshotId !== current.snapshotId ||
		expected.contentHash !== current.contentHash ||
		!sameTarget(expected.target, current.target) ||
		expected.datasetId !== current.datasetId ||
		expected.datasetName !== current.datasetName ||
		expected.projectId !== current.projectId ||
		expected.projectName !== current.projectName ||
		expected.versionId !== current.versionId ||
		expected.versionHash !== current.versionHash ||
		expected.runner.kind !== current.runner.kind ||
		expected.runner.version !== current.runner.version ||
		expected.evaluator.kind !== current.evaluator.kind ||
		expected.evaluator.version !== current.evaluator.version ||
		expected.createdAt !== current.createdAt ||
		expected.deadlineAt !== current.deadlineAt ||
		expected.items.length !== current.items.length ||
		expected.items.some((item, index) => item.sampleId !== current.items[index]?.sampleId)
	)
		throw new Error("Evaluation run identity changed during experiment preparation");
}

function experimentCreateDescriptor(
	target: EvaluationTarget,
	intent: EvaluationRemoteRunIntent,
): EvaluationWriteDescriptor {
	return {
		schemaVersion: 1,
		kind: "experiment_create",
		owner: { kind: "run", runId: intent.runId },
		target,
		resourceId: intent.experimentId,
		payloadHash: experimentPayloadHash(intent),
	};
}

function experimentCreatePayload(intent: EvaluationRemoteRunIntent): {
	id: string;
	name: string;
	datasetName: string;
	projectId: string;
	datasetVersionId: string;
	metadata: OpikJsonObject;
} {
	return {
		id: intent.experimentId,
		name: intent.experimentName,
		datasetName: intent.datasetName,
		projectId: intent.projectId,
		datasetVersionId: intent.versionId,
		metadata: experimentMetadata(intent),
	};
}

function experimentMetadata(intent: EvaluationRemoteRunIntent): OpikJsonObject {
	return {
		personal_agent: {
			kind: "evaluation_experiment",
			schema_version: 1,
			run_id: intent.runId,
			snapshot_id: intent.snapshotId,
			snapshot_content_hash: intent.snapshotContentHash,
			dataset_version_hash: intent.versionHash,
			runner_kind: intent.runner.kind,
			runner_version: intent.runner.version,
			evaluator_kind: intent.evaluator.kind,
			evaluator_version: intent.evaluator.version,
		},
	};
}

function experimentPayloadHash(intent: EvaluationRemoteRunIntent): string {
	const hash = createHash("sha256");
	hash.update("personal-agent:opik:experiment-create:1\0", "utf8");
	for (const value of [
		intent.experimentId,
		intent.experimentName,
		intent.datasetName,
		intent.projectId,
		intent.versionId,
		"running",
		"personal_agent",
		"evaluation_experiment",
		"1",
		intent.runId,
		intent.snapshotId,
		intent.snapshotContentHash,
		intent.versionHash,
		intent.runner.kind,
		String(intent.runner.version),
		intent.evaluator.kind,
		String(intent.evaluator.version),
	])
		updateHashText(hash, value);
	return hash.digest("hex");
}

function updateHashText(hash: ReturnType<typeof createHash>, value: string): void {
	const encoded = JSON.stringify(value);
	hash.update(`${Buffer.byteLength(encoded, "utf8")}:`, "utf8");
	hash.update(encoded, "utf8");
}

/** Validates an Opik experiment identity and returns its current supported status. */
export function assertExperimentMatches(value: unknown, intent: EvaluationRemoteRunIntent): EvaluationExperimentStatus {
	if (!isRecord(value)) throw new Error("Invalid Opik experiment response");
	if (
		value.id !== intent.experimentId ||
		value.name !== intent.experimentName ||
		value.dataset_id !== intent.datasetId ||
		value.dataset_name !== intent.datasetName ||
		value.dataset_version_id !== intent.versionId ||
		value.project_id !== intent.projectId ||
		!experimentMetadataMatches(value.metadata, intent)
	)
		throw new Error("Opik experiment identity or owned metadata conflicts with its immutable intent");
	return parseExperimentStatus(value.status);
}

function experimentMetadataMatches(value: unknown, intent: EvaluationRemoteRunIntent): boolean {
	if (!isRecord(value) || !isRecord(value.personal_agent)) return false;
	const owned = value.personal_agent;
	return (
		owned.kind === "evaluation_experiment" &&
		owned.schema_version === 1 &&
		owned.run_id === intent.runId &&
		owned.snapshot_id === intent.snapshotId &&
		owned.snapshot_content_hash === intent.snapshotContentHash &&
		owned.dataset_version_hash === intent.versionHash &&
		owned.runner_kind === intent.runner.kind &&
		owned.runner_version === intent.runner.version &&
		owned.evaluator_kind === intent.evaluator.kind &&
		owned.evaluator_version === intent.evaluator.version
	);
}

function parseExperimentStatus(value: unknown): EvaluationExperimentStatus {
	switch (value) {
		case "running":
			return "running";
		case "completed":
			return "completed";
		case "cancelled":
			return "cancelled";
		case "failed":
			return "failed";
		default:
			throw new Error("Opik experiment has an unsupported status");
	}
}

function assertActive(signal: AbortSignal): void {
	if (signal.aborted) throw new Error("Evaluation experiment operation was cancelled or exceeded its deadline");
}

function unknownOutcome(intent: EvaluationRemoteRunIntent): EvaluationExperimentPreparationResult {
	return { kind: "outcome_unknown", experimentId: intent.experimentId };
}

function unknownReconciliation(intent: EvaluationRemoteRunIntent): EvaluationExperimentReconciliationResult {
	return { kind: "outcome_unknown", experimentId: intent.experimentId };
}

function sameTarget(left: EvaluationTarget, right: EvaluationTarget): boolean {
	return left.url === right.url && left.workspace === right.workspace;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
