// Finalizes one prepared Opik experiment with an immutable status and one write permit.

import { createHash } from "node:crypto";
import { normalizeEvaluationTarget } from "../platforms/opik-evaluation.ts";
import { OpikEvaluationWriteClient } from "../platforms/opik-evaluation-write.ts";
import {
	EvaluationExperimentPreparer,
	type EvaluationExperimentReconciliationResult,
	type EvaluationExperimentStatus,
} from "./experiment-preparation.ts";
import {
	type EvaluationExperimentFinalizationIntent,
	type EvaluationExperimentTerminalStatus,
	EvaluationFinalizationStore,
} from "./finalization-store.ts";
import { type EvaluationRemoteRunIntent, EvaluationRemoteRunStore } from "./remote-run-store.ts";
import { EvaluationRunItemResultPublisher } from "./run-item-results.ts";
import type { EvaluationRunLease, EvaluationRunStore } from "./run-store.ts";
import type { EvaluationSnapshotStore } from "./snapshot-store.ts";
import type {
	EvaluationDatasetSnapshot,
	EvaluationRunItemState,
	EvaluationRunRecord,
	EvaluationTarget,
} from "./types.ts";
import {
	EvaluationWriteClaimStore,
	type EvaluationWriteDescriptor,
	evaluationWriteOperationId,
} from "./write-claims.ts";

/** Supplies the active run lease and configured Opik destination for one finalization action. */
export interface ExperimentFinalizationInput {
	runId: string;
	lease: EvaluationRunLease;
	target: EvaluationTarget;
	signal: AbortSignal;
}

/** Reports the terminal status durably confirmed against Opik or still awaiting a fresh readback. */
export type EvaluationExperimentFinalizationResult =
	| { kind: "confirmed"; experimentId: string; status: EvaluationExperimentTerminalStatus }
	| { kind: "outcome_unknown"; experimentId: string; status: EvaluationExperimentTerminalStatus }
	| { kind: "awaiting_explicit_finalize" }
	| {
			kind: "not_ready";
			reason:
				| "run_not_terminal"
				| "items_incomplete"
				| "preparation_unconfirmed"
				| "results_unconfirmed"
				| "deadline_expired";
	  };

interface FinalizationContext {
	input: ExperimentFinalizationInput;
	run: EvaluationRunRecord;
	snapshot: EvaluationDatasetSnapshot;
	target: EvaluationTarget;
	remoteIntent: EvaluationRemoteRunIntent | null;
	finalizationIntent: EvaluationExperimentFinalizationIntent | null;
}

type Interruption = "cancelled" | "deadline_expired" | null;

/** Coordinates eligibility, immutable intent, one PATCH, and read-only recovery for an experiment. */
export class EvaluationExperimentFinalizer {
	private readonly runStore: EvaluationRunStore;
	private readonly snapshotStore: EvaluationSnapshotStore;
	private readonly remoteRunStore: EvaluationRemoteRunStore;
	private readonly finalizationStore: EvaluationFinalizationStore;
	private readonly preparer: EvaluationExperimentPreparer;
	private readonly resultPublisher: EvaluationRunItemResultPublisher;
	private readonly claimStore: EvaluationWriteClaimStore;

	constructor(agentDir: string, runStore: EvaluationRunStore, snapshotStore: EvaluationSnapshotStore) {
		this.runStore = runStore;
		this.snapshotStore = snapshotStore;
		this.remoteRunStore = new EvaluationRemoteRunStore(agentDir);
		this.finalizationStore = new EvaluationFinalizationStore(agentDir);
		this.preparer = new EvaluationExperimentPreparer(agentDir, runStore, snapshotStore);
		this.resultPublisher = new EvaluationRunItemResultPublisher(agentDir, runStore, snapshotStore);
		this.claimStore = new EvaluationWriteClaimStore(agentDir);
	}

	/** Persists one eligible terminal status and sends at most one claimed experiment PATCH. */
	async finalize(input: ExperimentFinalizationInput): Promise<EvaluationExperimentFinalizationResult> {
		const context = await this.readContext(input);
		const remoteIntent = context.remoteIntent;
		if (!remoteIntent) return { kind: "not_ready", reason: "preparation_unconfirmed" };

		const status = context.finalizationIntent?.status ?? runTerminalStatus(context.run);
		if (!status || runTerminalStatus(context.run) !== status)
			return { kind: "not_ready", reason: "run_not_terminal" };
		if (hasIncompleteItems(context.run)) return { kind: "not_ready", reason: "items_incomplete" };
		if (context.run.deadlineAt === null || Date.parse(context.run.deadlineAt) <= Date.now())
			return { kind: "not_ready", reason: "deadline_expired" };

		const deadlineAt = context.run.deadlineAt;
		const remainingMs = Date.parse(deadlineAt) - Date.now();
		if (remainingMs <= 0) return { kind: "not_ready", reason: "deadline_expired" };
		const writeSignal = AbortSignal.any([input.signal, AbortSignal.timeout(remainingMs)]);
		const preparationStatus = await this.readParentStatus(context, writeSignal);
		const afterPreparation = beforeIntentInterruption(input.signal, writeSignal, deadlineAt);
		if (afterPreparation === "cancelled") throw new Error("Evaluation experiment finalization was cancelled");
		if (afterPreparation === "deadline_expired") return { kind: "not_ready", reason: "deadline_expired" };
		if (preparationStatus === null) return { kind: "not_ready", reason: "preparation_unconfirmed" };
		const currentAfterPreparation = await this.runStore.readOwned(input.runId, input.lease);
		const afterPreparationRead = beforeIntentInterruption(input.signal, writeSignal, deadlineAt);
		if (afterPreparationRead === "cancelled") throw new Error("Evaluation experiment finalization was cancelled");
		if (afterPreparationRead === "deadline_expired") return { kind: "not_ready", reason: "deadline_expired" };
		if (!currentAfterPreparation) throw new Error("Evaluation run is unavailable");
		assertCurrentRun(context.run, currentAfterPreparation, status);
		assertAllowedParentStatus(preparationStatus, status);

		for (const item of context.run.items) {
			if (!isPublishableItem(item.state)) continue;
			let result: Awaited<ReturnType<EvaluationRunItemResultPublisher["reconcile"]>>;
			try {
				result = await this.resultPublisher.reconcile({
					runId: input.runId,
					sampleId: item.sampleId,
					lease: input.lease,
					target: context.target,
					signal: writeSignal,
				});
			} catch (error) {
				const interruption = beforeIntentInterruption(input.signal, writeSignal, deadlineAt);
				if (interruption === "cancelled") throw new Error("Evaluation experiment finalization was cancelled");
				if (interruption === "deadline_expired") return { kind: "not_ready", reason: "deadline_expired" };
				throw error;
			}
			const afterResult = beforeIntentInterruption(input.signal, writeSignal, deadlineAt);
			if (afterResult === "cancelled") throw new Error("Evaluation experiment finalization was cancelled");
			if (afterResult === "deadline_expired") return { kind: "not_ready", reason: "deadline_expired" };
			const currentAfterResult = await this.runStore.readOwned(input.runId, input.lease);
			const afterResultRead = beforeIntentInterruption(input.signal, writeSignal, deadlineAt);
			if (afterResultRead === "cancelled") throw new Error("Evaluation experiment finalization was cancelled");
			if (afterResultRead === "deadline_expired") return { kind: "not_ready", reason: "deadline_expired" };
			if (!currentAfterResult) throw new Error("Evaluation run is unavailable");
			assertCurrentRun(context.run, currentAfterResult, status);
			if (result.kind !== "confirmed") return { kind: "not_ready", reason: "results_unconfirmed" };
		}

		const currentBeforeIntent = await this.runStore.readOwned(input.runId, input.lease);
		const beforeIntent = beforeIntentInterruption(input.signal, writeSignal, deadlineAt);
		if (beforeIntent === "cancelled") throw new Error("Evaluation experiment finalization was cancelled");
		if (beforeIntent === "deadline_expired") return { kind: "not_ready", reason: "deadline_expired" };
		if (!currentBeforeIntent) throw new Error("Evaluation run is unavailable");
		assertCurrentRun(context.run, currentBeforeIntent, status);

		let storedIntent: EvaluationExperimentFinalizationIntent;
		try {
			storedIntent = (await this.finalizationStore.createIntent(context.run, context.snapshot, remoteIntent, status))
				.intent;
		} catch (error) {
			if (isDeadlineStoreError(error) && Date.parse(deadlineAt) <= Date.now())
				return { kind: "not_ready", reason: "deadline_expired" };
			throw error;
		}
		if (afterIntentInterruption(input.signal, writeSignal, deadlineAt)) return unknownOutcome(storedIntent);
		assertSameIntentStatus(context.finalizationIntent, storedIntent, status);

		const currentAfterIntent = await this.runStore.readOwned(input.runId, input.lease);
		if (afterIntentInterruption(input.signal, writeSignal, deadlineAt)) return unknownOutcome(storedIntent);
		if (!currentAfterIntent) throw new Error("Evaluation run is unavailable");
		assertCurrentRun(context.run, currentAfterIntent, status);

		const descriptor = finalizationDescriptor(context.target, storedIntent);
		const claim = await this.claimStore.claim(descriptor);
		if (afterIntentInterruption(input.signal, writeSignal, deadlineAt)) return unknownOutcome(storedIntent);

		if (claim.kind === "existing") {
			const existingClaimStatus = await this.readParentStatus(context, writeSignal);
			if (afterIntentInterruption(input.signal, writeSignal, deadlineAt)) return unknownOutcome(storedIntent);
			if (existingClaimStatus === null || existingClaimStatus === "running") return unknownOutcome(storedIntent);
			assertAllowedParentStatus(existingClaimStatus, status);
			return this.confirmFinalizationClaim(descriptor, storedIntent, input.signal, writeSignal, deadlineAt);
		}

		const parentStatus = preparationStatus;
		if (parentStatus === status)
			return this.confirmFinalizationClaim(descriptor, storedIntent, input.signal, writeSignal, deadlineAt);

		if (afterIntentInterruption(input.signal, writeSignal, deadlineAt)) return unknownOutcome(storedIntent);
		try {
			await new OpikEvaluationWriteClient(context.target, writeSignal).finalizeExperiment(
				storedIntent.experimentId,
				storedIntent.status,
			);
		} catch {
			return unknownOutcome(storedIntent);
		}
		if (afterIntentInterruption(input.signal, writeSignal, deadlineAt)) return unknownOutcome(storedIntent);

		const finalStatus = await this.readParentStatus(context, writeSignal);
		if (afterIntentInterruption(input.signal, writeSignal, deadlineAt)) return unknownOutcome(storedIntent);
		if (finalStatus === null || finalStatus === "running") return unknownOutcome(storedIntent);
		assertAllowedParentStatus(finalStatus, status);
		return this.confirmFinalizationClaim(descriptor, storedIntent, input.signal, writeSignal, deadlineAt);
	}

	/** Rechecks a saved terminal intent using GET and local claim markers without sending a PATCH. */
	async reconcile(input: ExperimentFinalizationInput): Promise<EvaluationExperimentFinalizationResult> {
		const context = await this.readContext(input);
		const intent = context.finalizationIntent;
		if (!intent) return { kind: "awaiting_explicit_finalize" };
		if (!context.remoteIntent) throw new Error("Evaluation finalization intent has no remote-run binding");

		const parentStatus = await this.readParentStatus(context, input.signal);
		if (input.signal.aborted) return unknownOutcome(intent);
		if (parentStatus === null || parentStatus === "running") return unknownOutcome(intent);
		assertAllowedParentStatus(parentStatus, intent.status);

		const descriptor = finalizationDescriptor(context.target, intent);
		const operationId = evaluationWriteOperationId(descriptor);
		const currentClaim = await this.claimStore.read(operationId);
		if (input.signal.aborted) return unknownOutcome(intent);

		await this.claimStore.claim(descriptor);
		if (input.signal.aborted) return unknownOutcome(intent);
		if (currentClaim.kind === "confirmed") return confirmedOutcome(intent);
		await this.claimStore.confirm(descriptor);
		if (input.signal.aborted) return unknownOutcome(intent);
		return confirmedOutcome(intent);
	}

	private async readContext(input: ExperimentFinalizationInput): Promise<FinalizationContext> {
		assertActive(input.signal);
		const run = await this.runStore.readOwned(input.runId, input.lease);
		assertActive(input.signal);
		if (!run) throw new Error("Evaluation run is unavailable");
		const snapshot = await this.snapshotStore.read(run.snapshotId);
		assertActive(input.signal);
		if (!snapshot) throw new Error("Evaluation run snapshot is unavailable");
		const target = normalizeEvaluationTarget(input.target);
		const remoteIntent = await this.remoteRunStore.readIntent(run, snapshot, target);
		assertActive(input.signal);
		const finalizationIntent = remoteIntent
			? await this.finalizationStore.readIntent(run, snapshot, remoteIntent)
			: null;
		assertActive(input.signal);
		return { input, run, snapshot, target, remoteIntent, finalizationIntent };
	}

	private async readParentStatus(
		context: FinalizationContext,
		signal: AbortSignal,
	): Promise<EvaluationExperimentStatus | null> {
		let result: EvaluationExperimentReconciliationResult;
		try {
			result = await this.preparer.reconcile({
				runId: context.input.runId,
				lease: context.input.lease,
				target: context.target,
				signal,
			});
		} catch (error) {
			if ((signal.aborted && isPreparationCancellation(error)) || isConfirmedExperimentMissing(error)) return null;
			throw error;
		}
		return confirmedPreparationStatus(result);
	}

	private async confirmFinalizationClaim(
		descriptor: EvaluationWriteDescriptor,
		intent: EvaluationExperimentFinalizationIntent,
		callerSignal: AbortSignal,
		writeSignal: AbortSignal,
		deadlineAt: string,
	): Promise<EvaluationExperimentFinalizationResult> {
		if (afterIntentInterruption(callerSignal, writeSignal, deadlineAt)) return unknownOutcome(intent);
		await this.claimStore.confirm(descriptor);
		if (afterIntentInterruption(callerSignal, writeSignal, deadlineAt)) return unknownOutcome(intent);
		return confirmedOutcome(intent);
	}
}

function runTerminalStatus(run: EvaluationRunRecord): EvaluationExperimentTerminalStatus | null {
	switch (run.state.kind) {
		case "completed":
			return "completed";
		case "failed":
			return "failed";
		case "cancelled":
			return "cancelled";
		case "pending":
		case "running":
		case "interrupted":
			return null;
	}
}

function hasIncompleteItems(run: EvaluationRunRecord): boolean {
	return run.items.some((item) => item.state.kind === "pending" || item.state.kind === "running");
}

function isPublishableItem(
	state: EvaluationRunItemState,
): state is Extract<EvaluationRunItemState, { kind: "scored" | "task_failed" | "infrastructure_failed" }> {
	return state.kind === "scored" || state.kind === "task_failed" || state.kind === "infrastructure_failed";
}

function confirmedPreparationStatus(
	result: EvaluationExperimentReconciliationResult,
): EvaluationExperimentStatus | null {
	return result.kind === "confirmed" ? result.status : null;
}

function assertAllowedParentStatus(
	status: EvaluationExperimentStatus,
	targetStatus: EvaluationExperimentTerminalStatus,
): void {
	if (status !== "running" && status !== targetStatus)
		throw new Error("Opik experiment has a conflicting terminal status for this run");
}

function assertCurrentRun(
	expected: EvaluationRunRecord,
	current: EvaluationRunRecord,
	targetStatus: EvaluationExperimentTerminalStatus,
): void {
	if (
		expected.runId !== current.runId ||
		expected.snapshotId !== current.snapshotId ||
		expected.contentHash !== current.contentHash ||
		expected.target.url !== current.target.url ||
		expected.target.workspace !== current.target.workspace ||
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
		expected.items.some(
			(item, index) =>
				item.sampleId !== current.items[index]?.sampleId || !sameItemState(item.state, current.items[index]?.state),
		) ||
		!sameRunState(expected, current) ||
		runTerminalStatus(current) !== targetStatus ||
		hasIncompleteItems(current)
	)
		throw new Error("Evaluation run state or identity changed during experiment finalization");
}

function sameRunState(left: EvaluationRunRecord, right: EvaluationRunRecord): boolean {
	if (left.state.kind !== right.state.kind) return false;
	switch (left.state.kind) {
		case "pending":
		case "running":
		case "completed":
		case "cancelled":
			return true;
		case "failed":
			return right.state.kind === "failed" && left.state.code === right.state.code;
		case "interrupted":
			return right.state.kind === "interrupted" && left.state.reason === right.state.reason;
	}
}

function sameItemState(left: EvaluationRunItemState, right: EvaluationRunItemState | undefined): boolean {
	if (!right || left.kind !== right.kind) return false;
	switch (left.kind) {
		case "pending":
			return true;
		case "running":
			return right.kind === "running" && left.startedAt === right.startedAt;
		case "scored":
			return (
				right.kind === "scored" &&
				left.output === right.output &&
				left.score === right.score &&
				left.durationMs === right.durationMs &&
				left.startedAt === right.startedAt
			);
		case "task_failed":
			return (
				right.kind === "task_failed" &&
				left.code === right.code &&
				left.durationMs === right.durationMs &&
				left.startedAt === right.startedAt
			);
		case "infrastructure_failed":
			return (
				right.kind === "infrastructure_failed" &&
				left.code === right.code &&
				left.durationMs === right.durationMs &&
				left.startedAt === right.startedAt
			);
		case "cancelled":
			return (
				right.kind === "cancelled" && left.durationMs === right.durationMs && left.startedAt === right.startedAt
			);
		case "interrupted":
			return (
				right.kind === "interrupted" &&
				left.reason === right.reason &&
				left.durationMs === right.durationMs &&
				left.startedAt === right.startedAt
			);
	}
}

function finalizationDescriptor(
	target: EvaluationTarget,
	intent: EvaluationExperimentFinalizationIntent,
): EvaluationWriteDescriptor {
	const hash = createHash("sha256");
	hash.update("personal-agent:opik:experiment-finalize:1\0", "utf8");
	for (const value of [
		intent.kind,
		String(intent.schemaVersion),
		intent.runId,
		intent.runCreatedAt,
		intent.deadlineAt,
		intent.snapshotId,
		intent.contentHash,
		intent.target.url,
		intent.target.workspace,
		intent.datasetId,
		intent.projectId,
		intent.versionId,
		intent.versionHash,
		intent.experimentId,
		intent.status,
		intent.createdAt,
	]) {
		hash.update(`${Buffer.byteLength(value, "utf8")}:`, "utf8");
		hash.update(value, "utf8");
	}
	return {
		schemaVersion: 1,
		kind: "experiment_finalize",
		owner: { kind: "run", runId: intent.runId },
		target,
		resourceId: intent.experimentId,
		payloadHash: hash.digest("hex"),
	};
}

function beforeIntentInterruption(signal: AbortSignal, writeSignal: AbortSignal, deadlineAt: string): Interruption {
	if (signal.aborted) return "cancelled";
	if (writeSignal.aborted || Date.parse(deadlineAt) <= Date.now()) return "deadline_expired";
	return null;
}

function afterIntentInterruption(signal: AbortSignal, writeSignal: AbortSignal, deadlineAt: string): boolean {
	return signal.aborted || writeSignal.aborted || Date.parse(deadlineAt) <= Date.now();
}

function assertActive(signal: AbortSignal): void {
	if (signal.aborted) throw new Error("Evaluation experiment finalization was cancelled");
}

function assertSameIntentStatus(
	existing: EvaluationExperimentFinalizationIntent | null,
	current: EvaluationExperimentFinalizationIntent,
	status: EvaluationExperimentTerminalStatus,
): void {
	if (current.status !== status || (existing !== null && existing.status !== current.status))
		throw new Error("Evaluation finalization status conflicts with its immutable intent");
}

function unknownOutcome(intent: EvaluationExperimentFinalizationIntent): EvaluationExperimentFinalizationResult {
	return { kind: "outcome_unknown", experimentId: intent.experimentId, status: intent.status };
}

function confirmedOutcome(intent: EvaluationExperimentFinalizationIntent): EvaluationExperimentFinalizationResult {
	return { kind: "confirmed", experimentId: intent.experimentId, status: intent.status };
}

function isConfirmedExperimentMissing(error: unknown): boolean {
	return error instanceof Error && error.message === "Confirmed Opik experiment is missing";
}

function isPreparationCancellation(error: unknown): boolean {
	return (
		error instanceof Error &&
		error.message === "Evaluation experiment operation was cancelled or exceeded its deadline"
	);
}

function isDeadlineStoreError(error: unknown): boolean {
	return error instanceof Error && error.message === "Evaluation finalization deadline has expired";
}
