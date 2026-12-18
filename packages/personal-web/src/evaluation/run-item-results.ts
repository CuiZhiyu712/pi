// Publishes and reconciles one persisted run-item result through fixed Opik resources.

import { createHash } from "node:crypto";
import { normalizeEvaluationTarget } from "../platforms/opik-evaluation.ts";
import {
	type OpikEvaluationTraceCreate,
	OpikEvaluationWriteClient,
	type OpikJsonObject,
} from "../platforms/opik-evaluation-write.ts";
import {
	EvaluationExperimentPreparer,
	type EvaluationExperimentReconciliationResult,
} from "./experiment-preparation.ts";
import {
	type EvaluationRemoteRunIntent,
	type EvaluationRemoteRunItemIds,
	EvaluationRemoteRunStore,
} from "./remote-run-store.ts";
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

/** Binds one sample result operation to a lease-owned run and configured Opik target. */
export interface EvaluationRunItemResultInput {
	runId: string;
	sampleId: string;
	lease: EvaluationRunLease;
	target: EvaluationTarget;
	signal: AbortSignal;
}

/** Names the result publication stage that is awaiting explicit action or remains unknown. */
export type EvaluationRunItemResultStage = "preparation" | "trace" | "score" | "item";

/** Reports whether one stored result was confirmed, must await publication, or is not eligible. */
export type EvaluationRunItemResult =
	| { kind: "confirmed"; traceId: string; experimentItemId: string }
	| { kind: "awaiting_explicit_publish"; stage: EvaluationRunItemResultStage }
	| { kind: "outcome_unknown"; stage: EvaluationRunItemResultStage }
	| { kind: "not_publishable"; reason: "not_terminal" | "missing_started_at" | "execution_unresolved" };

type OperationMode = { kind: "publish" } | { kind: "reconcile" };

interface RunItemContext {
	input: EvaluationRunItemResultInput;
	mode: OperationMode;
	run: EvaluationRunRecord;
	snapshot: EvaluationDatasetSnapshot;
	snapshotItem: EvaluationDatasetSnapshot["items"][number];
	itemIndex: number;
	state: PublishableRunItemState;
	target: EvaluationTarget;
	signal: AbortSignal;
}

interface ReadyRunItemContext extends RunItemContext {
	intent: EvaluationRemoteRunIntent;
	intentItem: EvaluationRemoteRunItemIds;
}

type ContextResult =
	| { kind: "ready"; context: ReadyRunItemContext }
	| { kind: "stopped"; result: EvaluationRunItemResult };
type PublishableRunItemState = Extract<
	EvaluationRunItemState,
	{ kind: "scored" | "task_failed" | "infrastructure_failed" }
> & { startedAt: string };
type StageResult<T> = { kind: "ready"; value: T } | { kind: "stopped"; result: EvaluationRunItemResult };

interface ConfirmedTraceRead {
	createdBy: string;
	feedbackScores: unknown[];
}

interface TracePayload {
	trace: OpikEvaluationTraceCreate;
	input: OpikJsonObject;
	output: OpikJsonObject;
	metadata: OpikJsonObject;
	personalAgent: OpikJsonObject;
}

/** Orchestrates durable result publication and read-only reconciliation for one sample. */
export class EvaluationRunItemResultPublisher {
	private readonly runStore: EvaluationRunStore;
	private readonly snapshotStore: EvaluationSnapshotStore;
	private readonly remoteRunStore: EvaluationRemoteRunStore;
	private readonly preparer: EvaluationExperimentPreparer;
	private readonly claimStore: EvaluationWriteClaimStore;

	constructor(agentDir: string, runStore: EvaluationRunStore, snapshotStore: EvaluationSnapshotStore) {
		this.runStore = runStore;
		this.snapshotStore = snapshotStore;
		this.remoteRunStore = new EvaluationRemoteRunStore(agentDir);
		this.preparer = new EvaluationExperimentPreparer(agentDir, runStore, snapshotStore);
		this.claimStore = new EvaluationWriteClaimStore(agentDir);
	}

	/** Publishes one already-persisted terminal sample result under its original run deadline. */
	publish(input: EvaluationRunItemResultInput): Promise<EvaluationRunItemResult> {
		return this.run({ kind: "publish" }, input);
	}

	/** Reconciles one sample through reads and local claim markers without remote mutation. */
	reconcile(input: EvaluationRunItemResultInput): Promise<EvaluationRunItemResult> {
		return this.run({ kind: "reconcile" }, input);
	}

	private async run(mode: OperationMode, input: EvaluationRunItemResultInput): Promise<EvaluationRunItemResult> {
		const loaded = await this.readContext(mode, input);
		assertActive(input.signal);
		if (loaded.kind === "stopped") return loaded.result;
		const context = loaded.context;
		assertActive(context.signal);
		const parent = await this.preparer.reconcile({
			runId: context.input.runId,
			lease: context.input.lease,
			target: context.target,
			signal: context.signal,
		});
		assertActive(context.signal);
		await this.assertCurrentRun(context);
		assertActive(context.signal);
		const parentFailure = parentResult(parent, mode);
		if (parentFailure) return parentFailure;

		const trace = await this.ensureTrace(context);
		assertActive(context.signal);
		if (trace.kind === "stopped") return trace.result;
		if (context.state.kind === "scored") {
			const score = await this.ensureScore(context, trace.value);
			assertActive(context.signal);
			if (score.kind === "stopped") return score.result;
		}
		const item = await this.ensureItem(context);
		assertActive(context.signal);
		if (item.kind === "stopped") return item.result;
		return {
			kind: "confirmed",
			traceId: context.intentItem.traceId,
			experimentItemId: context.intentItem.experimentItemId,
		};
	}

	private async readContext(mode: OperationMode, input: EvaluationRunItemResultInput): Promise<ContextResult> {
		assertActive(input.signal);
		const run = await this.runStore.readOwned(input.runId, input.lease);
		assertActive(input.signal);
		if (!run) throw new Error("Evaluation run is unavailable");
		const snapshot = await this.snapshotStore.read(run.snapshotId);
		assertActive(input.signal);
		if (!snapshot) throw new Error("Evaluation run snapshot is unavailable");
		const target = normalizeEvaluationTarget(input.target);
		assertLocalSnapshotBinding(run, snapshot, target);
		const itemIndex = run.items.findIndex((item) => item.sampleId === input.sampleId);
		if (itemIndex < 0) throw new Error("Evaluation sample is not part of the fixed run snapshot");
		const item = run.items[itemIndex];
		const snapshotItem = snapshot.items[itemIndex];
		if (!item || !snapshotItem || snapshotItem.id !== input.sampleId)
			throw new Error("Evaluation sample order conflicts with its fixed snapshot");
		const current = await this.runStore.readOwned(input.runId, input.lease);
		assertActive(input.signal);
		if (!current) throw new Error("Evaluation run is unavailable");
		assertSameRunIdentity(run, current);
		const currentItem = current.items[itemIndex];
		if (!currentItem || currentItem.sampleId !== input.sampleId || !sameItemState(item.state, currentItem.state))
			throw new Error("Evaluation sample result changed while loading its fixed snapshot");
		if (mode.kind === "publish") assertRunStillActive(current);

		if (mode.kind === "publish") {
			if (run.state.kind !== "running" || run.deadlineAt === null)
				throw new Error("Evaluation result publication requires a running run with its original deadline");
			const remainingMs = Date.parse(run.deadlineAt) - Date.now();
			if (remainingMs <= 0) throw new Error("Evaluation result publication deadline has expired");
		}
		const eligibility = resultEligibility(item.state, snapshotItem.validation.kind);
		if (eligibility !== null) return { kind: "stopped", result: { kind: "not_publishable", reason: eligibility } };
		if (!hasStartedAt(item.state))
			return { kind: "stopped", result: { kind: "not_publishable", reason: "missing_started_at" } };

		const context: RunItemContext = {
			input,
			mode,
			run: current,
			snapshot,
			snapshotItem,
			itemIndex,
			state: item.state,
			target,
			signal: mode.kind === "publish" ? signalWithDeadline(input.signal, run.deadlineAt!) : input.signal,
		};
		assertActive(context.signal);
		const intent = await this.remoteRunStore.readIntent(current, snapshot, target);
		assertActive(context.signal);
		await this.assertCurrentRun(context);
		assertActive(context.signal);
		if (!intent) return { kind: "stopped", result: { kind: "awaiting_explicit_publish", stage: "preparation" } };
		const intentItem = intent.items.find((entry) => entry.datasetItemId === input.sampleId);
		if (!intentItem) throw new Error("Evaluation result intent is missing the selected sample");
		return { kind: "ready", context: { ...context, intent, intentItem } };
	}

	private async ensureTrace(context: ReadyRunItemContext): Promise<StageResult<ConfirmedTraceRead>> {
		const payload = buildTracePayload(context);
		const descriptor = traceDescriptor(context, payload);
		const operationId = evaluationWriteOperationId(descriptor);
		const client = new OpikEvaluationWriteClient(context.target, context.signal);
		let remote: unknown | null;
		try {
			remote = await client.getTrace(context.intentItem.traceId);
		} catch {
			assertActive(context.signal);
			await this.assertCurrentRun(context);
			assertActive(context.signal);
			return stoppedUnknown("trace");
		}
		assertActive(context.signal);
		await this.assertCurrentRun(context);
		assertActive(context.signal);
		const claim = await this.claimStore.read(operationId);
		assertActive(context.signal);
		await this.assertCurrentRun(context);
		assertActive(context.signal);
		if (claim.kind !== "missing") {
			await this.claimStore.claim(descriptor);
			assertActive(context.signal);
			await this.assertCurrentRun(context);
			assertActive(context.signal);
		}
		if (remote !== null) {
			const read = assertTraceMatches(remote, context, payload);
			if (claim.kind === "missing") {
				await this.claimStore.claim(descriptor);
				assertActive(context.signal);
				await this.assertCurrentRun(context);
				assertActive(context.signal);
			}
			if (claim.kind === "confirmed") return { kind: "ready", value: read };
			await this.claimStore.confirm(descriptor);
			assertActive(context.signal);
			await this.assertCurrentRun(context);
			assertActive(context.signal);
			return { kind: "ready", value: read };
		}
		if (claim.kind === "confirmed") throw new Error("Confirmed Opik trace is missing");
		if (claim.kind === "claimed_outcome_unknown") return stoppedUnknown("trace");
		if (context.mode.kind === "reconcile") return stoppedAwaiting("trace");

		const first = await this.claimStore.claim(descriptor);
		assertActive(context.signal);
		await this.assertCurrentRun(context);
		assertActive(context.signal);
		if (first.kind !== "first_claim") return stoppedUnknown("trace");
		try {
			await client.createTrace(payload.trace);
		} catch {
			assertActive(context.signal);
			await this.assertCurrentRun(context);
			assertActive(context.signal);
			return stoppedUnknown("trace");
		}
		assertActive(context.signal);
		await this.assertCurrentRun(context);
		assertActive(context.signal);
		try {
			remote = await client.getTrace(context.intentItem.traceId);
		} catch {
			assertActive(context.signal);
			await this.assertCurrentRun(context);
			assertActive(context.signal);
			return stoppedUnknown("trace");
		}
		assertActive(context.signal);
		await this.assertCurrentRun(context);
		assertActive(context.signal);
		if (remote === null) return stoppedUnknown("trace");
		const read = assertTraceMatches(remote, context, payload);
		await this.claimStore.confirm(descriptor);
		assertActive(context.signal);
		await this.assertCurrentRun(context);
		assertActive(context.signal);
		return { kind: "ready", value: read };
	}

	private async ensureScore(context: ReadyRunItemContext, trace: ConfirmedTraceRead): Promise<StageResult<void>> {
		if (context.state.kind !== "scored") throw new Error("Evaluation score requires a scored sample result");
		const reason = context.state.score === 1 ? "exact string match" : "exact string mismatch";
		const descriptor = scoreDescriptor(context, trace.createdBy, reason);
		const operationId = evaluationWriteOperationId(descriptor);
		const claim = await this.claimStore.read(operationId);
		assertActive(context.signal);
		await this.assertCurrentRun(context);
		assertActive(context.signal);
		if (claim.kind !== "missing") {
			await this.claimStore.claim(descriptor);
			assertActive(context.signal);
			await this.assertCurrentRun(context);
			assertActive(context.signal);
		}
		const remoteScore = readAuthorScore(trace.feedbackScores, trace.createdBy, context.state.score, reason);
		if (remoteScore === "matching") {
			if (claim.kind === "missing") {
				await this.claimStore.claim(descriptor);
				assertActive(context.signal);
				await this.assertCurrentRun(context);
				assertActive(context.signal);
			}
			if (claim.kind === "confirmed") return { kind: "ready", value: undefined };
			await this.claimStore.confirm(descriptor);
			assertActive(context.signal);
			await this.assertCurrentRun(context);
			assertActive(context.signal);
			return { kind: "ready", value: undefined };
		}
		if (claim.kind === "confirmed" || claim.kind === "claimed_outcome_unknown") return stoppedUnknown("score");
		if (context.mode.kind === "reconcile") return stoppedAwaiting("score");

		const first = await this.claimStore.claim(descriptor);
		assertActive(context.signal);
		await this.assertCurrentRun(context);
		assertActive(context.signal);
		if (first.kind !== "first_claim") return stoppedUnknown("score");
		const client = new OpikEvaluationWriteClient(context.target, context.signal);
		try {
			await client.writeFeedbackScore(context.intentItem.traceId, {
				name: "exact_match",
				value: context.state.score,
				reason,
			});
		} catch {
			assertActive(context.signal);
			await this.assertCurrentRun(context);
			assertActive(context.signal);
			return stoppedUnknown("score");
		}
		assertActive(context.signal);
		await this.assertCurrentRun(context);
		assertActive(context.signal);
		let remote: unknown | null;
		try {
			remote = await client.getTrace(context.intentItem.traceId);
		} catch {
			assertActive(context.signal);
			await this.assertCurrentRun(context);
			assertActive(context.signal);
			return stoppedUnknown("score");
		}
		assertActive(context.signal);
		await this.assertCurrentRun(context);
		assertActive(context.signal);
		if (remote === null) return stoppedUnknown("score");
		const readback = assertTraceMatches(remote, context, buildTracePayload(context));
		if (readback.createdBy !== trace.createdBy)
			throw new Error("Opik trace author identity changed during feedback-score publication");
		if (readAuthorScore(readback.feedbackScores, trace.createdBy, context.state.score, reason) !== "matching")
			return stoppedUnknown("score");
		await this.claimStore.confirm(descriptor);
		assertActive(context.signal);
		await this.assertCurrentRun(context);
		assertActive(context.signal);
		return { kind: "ready", value: undefined };
	}

	private async ensureItem(context: ReadyRunItemContext): Promise<StageResult<void>> {
		const descriptor = experimentItemDescriptor(context);
		const operationId = evaluationWriteOperationId(descriptor);
		const client = new OpikEvaluationWriteClient(context.target, context.signal);
		let remote: unknown | null;
		try {
			remote = await client.getExperimentItem(context.intentItem.experimentItemId);
		} catch {
			assertActive(context.signal);
			await this.assertCurrentRun(context);
			assertActive(context.signal);
			return stoppedUnknown("item");
		}
		assertActive(context.signal);
		await this.assertCurrentRun(context);
		assertActive(context.signal);
		const claim = await this.claimStore.read(operationId);
		assertActive(context.signal);
		await this.assertCurrentRun(context);
		assertActive(context.signal);
		if (claim.kind !== "missing") {
			await this.claimStore.claim(descriptor);
			assertActive(context.signal);
			await this.assertCurrentRun(context);
			assertActive(context.signal);
		}
		if (remote !== null) {
			assertExperimentItemMatches(remote, context);
			if (claim.kind === "missing") {
				await this.claimStore.claim(descriptor);
				assertActive(context.signal);
				await this.assertCurrentRun(context);
				assertActive(context.signal);
			}
			if (claim.kind === "confirmed") return { kind: "ready", value: undefined };
			await this.claimStore.confirm(descriptor);
			assertActive(context.signal);
			await this.assertCurrentRun(context);
			assertActive(context.signal);
			return { kind: "ready", value: undefined };
		}
		if (claim.kind === "confirmed") throw new Error("Confirmed Opik experiment item is missing");
		if (claim.kind === "claimed_outcome_unknown") return stoppedUnknown("item");
		if (context.mode.kind === "reconcile") return stoppedAwaiting("item");

		const first = await this.claimStore.claim(descriptor);
		assertActive(context.signal);
		await this.assertCurrentRun(context);
		assertActive(context.signal);
		if (first.kind !== "first_claim") return stoppedUnknown("item");
		try {
			await client.createExperimentItem({
				id: context.intentItem.experimentItemId,
				experimentId: context.intent.experimentId,
				datasetItemId: context.intentItem.datasetItemId,
				traceId: context.intentItem.traceId,
			});
		} catch {
			assertActive(context.signal);
			await this.assertCurrentRun(context);
			assertActive(context.signal);
			return stoppedUnknown("item");
		}
		assertActive(context.signal);
		await this.assertCurrentRun(context);
		assertActive(context.signal);
		try {
			remote = await client.getExperimentItem(context.intentItem.experimentItemId);
		} catch {
			assertActive(context.signal);
			await this.assertCurrentRun(context);
			assertActive(context.signal);
			return stoppedUnknown("item");
		}
		assertActive(context.signal);
		await this.assertCurrentRun(context);
		assertActive(context.signal);
		if (remote === null) return stoppedUnknown("item");
		assertExperimentItemMatches(remote, context);
		await this.claimStore.confirm(descriptor);
		assertActive(context.signal);
		await this.assertCurrentRun(context);
		assertActive(context.signal);
		return { kind: "ready", value: undefined };
	}

	private async assertCurrentRun(context: RunItemContext): Promise<void> {
		assertActive(context.signal);
		const current = await this.runStore.readOwned(context.input.runId, context.input.lease);
		assertActive(context.signal);
		if (!current) throw new Error("Evaluation run is unavailable");
		assertSameRunIdentity(context.run, current);
		const item = current.items[context.itemIndex];
		if (!item || item.sampleId !== context.input.sampleId || !sameItemState(context.state, item.state))
			throw new Error("Evaluation sample result changed during Opik publication");
		if (context.mode.kind === "publish") assertRunStillActive(current);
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
		snapshot.items.length !== snapshot.itemsTotal ||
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
		throw new Error("Evaluation run identity changed during result publication");
}

function sameItemState(left: EvaluationRunItemState, right: EvaluationRunItemState): boolean {
	if (left.kind !== right.kind) return false;
	switch (left.kind) {
		case "pending":
			return right.kind === "pending";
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

function resultEligibility(
	state: EvaluationRunItemState,
	validation: "valid" | "invalid_input",
): "not_terminal" | "execution_unresolved" | null {
	switch (state.kind) {
		case "pending":
		case "running":
			return "not_terminal";
		case "cancelled":
		case "interrupted":
			return "execution_unresolved";
		case "scored":
			if (validation !== "valid") throw new Error("Scored evaluation result conflicts with invalid snapshot input");
			return null;
		case "task_failed":
			if (state.code === "invalid_input" && validation !== "invalid_input")
				throw new Error("Invalid-input result conflicts with its fixed snapshot validation");
			if (state.code === "output_too_large" && validation !== "valid")
				throw new Error("Oversized-output result conflicts with invalid snapshot input");
			return null;
		case "infrastructure_failed":
			if (validation !== "valid") throw new Error("Infrastructure failure conflicts with invalid snapshot input");
			return null;
	}
}

function parentResult(
	result: EvaluationExperimentReconciliationResult,
	mode: OperationMode,
): EvaluationRunItemResult | null {
	switch (result.kind) {
		case "awaiting_explicit_prepare":
			return { kind: "awaiting_explicit_publish", stage: "preparation" };
		case "outcome_unknown":
			return { kind: "outcome_unknown", stage: "preparation" };
		case "confirmed":
			if (mode.kind === "publish" && result.status !== "running")
				throw new Error("Opik experiment is not running for sample result publication");
			return null;
	}
}

function buildTracePayload(context: ReadyRunItemContext): TracePayload {
	const { state, snapshotItem, snapshot, intent, intentItem } = context;
	const agentWasExecuted = agentExecuted(state);
	const durationMs = recordedDurationMs(state);
	let input: OpikJsonObject;
	if (snapshotItem.validation.kind === "valid") {
		input = { dataset_item_id: intentItem.datasetItemId, input: snapshotItem.validation.input };
	} else {
		input = { dataset_item_id: intentItem.datasetItemId };
	}
	const output: OpikJsonObject =
		state.kind === "scored" ? { prediction: state.output } : { error_category: state.code };
	const personalAgent: OpikJsonObject = {
		schema_version: 1,
		kind: "evaluation_item_result",
		event_kind: "sample_processing",
		run_id: intent.runId,
		snapshot_id: intent.snapshotId,
		snapshot_content_hash: intent.snapshotContentHash,
		dataset_item_id: intentItem.datasetItemId,
		dataset_version_id: intent.versionId,
		dataset_version_hash: intent.versionHash,
		experiment_id: intent.experimentId,
		runner_kind: intent.runner.kind,
		runner_version: intent.runner.version,
		evaluator_kind: intent.evaluator.kind,
		evaluator_version: intent.evaluator.version,
		outcome_kind: state.kind,
		...(state.kind === "scored" ? {} : { outcome_code: state.code }),
		...(agentWasExecuted === undefined ? {} : { agent_executed: agentWasExecuted }),
		...(durationMs === undefined ? {} : { duration_ms: durationMs }),
	};
	const metadata: OpikJsonObject = { personal_agent: personalAgent };
	return {
		trace: {
			id: intentItem.traceId,
			projectName: snapshot.projectName,
			name: `pa-eval-${intent.runId}-${intentItem.datasetItemId}`,
			startTime: state.startedAt,
			input,
			output,
			metadata,
		},
		input,
		output,
		metadata,
		personalAgent,
	};
}

function agentExecuted(state: PublishableRunItemState): boolean | undefined {
	switch (state.kind) {
		case "scored":
			return true;
		case "task_failed":
			return state.code !== "invalid_input";
		case "infrastructure_failed":
			return state.code === "runner_initialization_failed" ? false : undefined;
	}
}

function recordedDurationMs(state: PublishableRunItemState): number | undefined {
	switch (state.kind) {
		case "scored":
		case "infrastructure_failed":
			return state.durationMs;
		case "task_failed":
			return state.code === "invalid_input" ? undefined : state.durationMs;
	}
}

function traceDescriptor(context: ReadyRunItemContext, payload: TracePayload): EvaluationWriteDescriptor {
	return {
		schemaVersion: 1,
		kind: "trace_create",
		owner: { kind: "run_item", runId: context.intent.runId, datasetItemId: context.intentItem.datasetItemId },
		target: context.target,
		resourceId: context.intentItem.traceId,
		payloadHash: tracePayloadHash(context, payload),
	};
}

function scoreDescriptor(context: ReadyRunItemContext, author: string, reason: string): EvaluationWriteDescriptor {
	if (context.state.kind !== "scored") throw new Error("Evaluation score descriptor requires a scored result");
	const hash = createHash("sha256");
	hash.update("personal-agent:opik:run-item-feedback-score:1\0", "utf8");
	for (const value of [
		context.intent.runId,
		context.intentItem.datasetItemId,
		context.intentItem.traceId,
		"exact_match",
		String(context.state.score),
		"sdk",
		reason,
		author,
	])
		updateHashText(hash, value);
	return {
		schemaVersion: 1,
		kind: "feedback_score",
		owner: { kind: "run_item", runId: context.intent.runId, datasetItemId: context.intentItem.datasetItemId },
		target: context.target,
		resourceId: context.intentItem.traceId,
		payloadHash: hash.digest("hex"),
	};
}

function experimentItemDescriptor(context: ReadyRunItemContext): EvaluationWriteDescriptor {
	const hash = createHash("sha256");
	hash.update("personal-agent:opik:run-item-experiment-item:1\0", "utf8");
	for (const value of [
		context.intent.runId,
		context.intentItem.datasetItemId,
		context.intent.experimentId,
		context.intentItem.traceId,
		context.intentItem.experimentItemId,
	])
		updateHashText(hash, value);
	return {
		schemaVersion: 1,
		kind: "experiment_item",
		owner: { kind: "run_item", runId: context.intent.runId, datasetItemId: context.intentItem.datasetItemId },
		target: context.target,
		resourceId: context.intentItem.experimentItemId,
		payloadHash: hash.digest("hex"),
	};
}

function assertExperimentItemMatches(value: unknown, context: ReadyRunItemContext): void {
	if (
		!isRecord(value) ||
		value.id !== context.intentItem.experimentItemId ||
		value.experiment_id !== context.intent.experimentId ||
		value.dataset_item_id !== context.intentItem.datasetItemId ||
		value.trace_id !== context.intentItem.traceId
	)
		throw new Error("Opik experiment-item identity conflicts with its immutable run intent");
}

function readAuthorScore(
	feedbackScores: unknown[],
	author: string,
	value: 0 | 1,
	reason: string,
): "matching" | "missing" {
	let score: Record<string, unknown> | undefined;
	for (const entry of feedbackScores) {
		if (!isRecord(entry) || typeof entry.name !== "string") throw new Error("Invalid Opik feedback-score entry");
		if (entry.name !== "exact_match") continue;
		if (score) throw new Error("Opik trace has ambiguous exact-match feedback scores");
		score = entry;
	}
	if (!score) return "missing";
	if (!isRecord(score.value_by_author)) throw new Error("Opik feedback score has no author-value map");
	if (!Object.hasOwn(score.value_by_author, author)) return "missing";
	const authorValue = score.value_by_author[author];
	if (
		!isRecord(authorValue) ||
		authorValue.value !== value ||
		authorValue.source !== "sdk" ||
		authorValue.reason !== reason
	)
		throw new Error("Opik feedback score conflicts with the expected trace author and exact-match result");
	return "matching";
}

function tracePayloadHash(context: ReadyRunItemContext, payload: TracePayload): string {
	const hash = createHash("sha256");
	const durationMs = recordedDurationMs(context.state);
	hash.update("personal-agent:opik:run-item-trace:1\0", "utf8");
	for (const [name, value] of [
		["id", payload.trace.id],
		["project_name", payload.trace.projectName],
		["name", payload.trace.name],
		["start_time", payload.trace.startTime],
		["run_id", context.intent.runId],
		["snapshot_id", context.intent.snapshotId],
		["snapshot_content_hash", context.intent.snapshotContentHash],
		["dataset_item_id", context.intentItem.datasetItemId],
		["dataset_version_id", context.intent.versionId],
		["dataset_version_hash", context.intent.versionHash],
		["experiment_id", context.intent.experimentId],
		["runner_kind", context.intent.runner.kind],
		["runner_version", String(context.intent.runner.version)],
		["evaluator_kind", context.intent.evaluator.kind],
		["evaluator_version", String(context.intent.evaluator.version)],
		["outcome_kind", context.state.kind],
		["outcome_code", context.state.kind === "scored" ? "" : context.state.code],
		["agent_executed", agentExecuted(context.state) === undefined ? "omitted" : String(agentExecuted(context.state))],
		["duration_ms", durationMs === undefined ? "omitted" : String(durationMs)],
	])
		updateHashText(hash, `${name}:${value}`);
	if (payload.input.input !== undefined) updateHashText(hash, `input:${payload.input.input}`);
	if (payload.output.prediction !== undefined) updateHashText(hash, `prediction:${payload.output.prediction}`);
	if (payload.output.error_category !== undefined)
		updateHashText(hash, `error_category:${payload.output.error_category}`);
	return hash.digest("hex");
}

function assertTraceMatches(value: unknown, context: ReadyRunItemContext, payload: TracePayload): ConfirmedTraceRead {
	if (!isRecord(value)) throw new Error("Invalid Opik trace response");
	const expected = payload.trace;
	if (
		value.id !== expected.id ||
		value.project_id !== context.snapshot.projectId ||
		value.name !== expected.name ||
		typeof value.start_time !== "string" ||
		!sameInstant(expected.startTime, value.start_time) ||
		!matchesOwnedObject(value.input, payload.input) ||
		!matchesOwnedObject(value.output, payload.output) ||
		!isRecord(value.metadata) ||
		!matchesOwnedObject(value.metadata.personal_agent, payload.personalAgent)
	)
		throw new Error("Opik trace identity or owned fields conflict with the persisted sample result");
	if (typeof value.created_by !== "string" || value.created_by.trim().length === 0)
		throw new Error("Opik trace readback has no author identity");
	const feedbackScores = value.feedback_scores;
	if (feedbackScores === undefined || feedbackScores === null)
		return { createdBy: value.created_by, feedbackScores: [] };
	if (!Array.isArray(feedbackScores)) throw new Error("Invalid Opik trace feedback-score response");
	return { createdBy: value.created_by, feedbackScores };
}

function matchesOwnedObject(value: unknown, expected: OpikJsonObject): boolean {
	if (!isRecord(value)) return false;
	const expectedKeys = Object.keys(expected);
	const actualKeys = Object.keys(value);
	if (actualKeys.length !== expectedKeys.length) return false;
	return expectedKeys.every((key) => Object.hasOwn(value, key) && value[key] === expected[key]);
}

function sameInstant(expected: string, actual: string): boolean {
	const left = parseInstant(expected);
	const right = parseInstant(actual);
	return (
		left !== null && right !== null && left.epochSecond === right.epochSecond && left.nanosecond === right.nanosecond
	);
}

function parseInstant(value: string): { epochSecond: number; nanosecond: string } | null {
	const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
	if (!match) return null;
	const base = match[1];
	const zone = match[3];
	const millis = Date.parse(`${base}${zone}`);
	const baseUtc = Date.parse(`${base}Z`);
	if (!Number.isFinite(millis) || !Number.isFinite(baseUtc) || new Date(baseUtc).toISOString().slice(0, 19) !== base)
		return null;
	if (zone !== "Z") {
		const offset = /([+-])(\d{2}):(\d{2})/.exec(zone);
		if (!offset) return null;
		const hours = Number(offset[2]);
		const minutes = Number(offset[3]);
		if (hours > 18 || minutes > 59 || (hours === 18 && minutes !== 0)) return null;
	}
	return {
		epochSecond: millis / 1000,
		nanosecond: (match[2] ?? "").padEnd(9, "0"),
	};
}

function updateHashText(hash: ReturnType<typeof createHash>, value: string): void {
	const encoded = JSON.stringify(value);
	if (encoded === undefined) throw new Error("Evaluation result payload cannot be hashed");
	hash.update(`${Buffer.byteLength(encoded, "utf8")}:`, "utf8");
	hash.update(encoded, "utf8");
}

function stoppedAwaiting(stage: EvaluationRunItemResultStage): StageResult<never> {
	return { kind: "stopped", result: { kind: "awaiting_explicit_publish", stage } };
}

function stoppedUnknown(stage: EvaluationRunItemResultStage): StageResult<never> {
	return { kind: "stopped", result: { kind: "outcome_unknown", stage } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasStartedAt(state: EvaluationRunItemState): state is Extract<
	EvaluationRunItemState,
	{ kind: "scored" | "task_failed" | "infrastructure_failed" }
> & {
	startedAt: string;
} {
	return (
		(state.kind === "scored" || state.kind === "task_failed" || state.kind === "infrastructure_failed") &&
		state.startedAt !== undefined
	);
}

function assertRunStillActive(run: EvaluationRunRecord): void {
	if (run.state.kind !== "running" || run.deadlineAt === null || Date.parse(run.deadlineAt) <= Date.now())
		throw new Error("Evaluation result publication run is no longer active");
}

function signalWithDeadline(signal: AbortSignal, deadlineAt: string): AbortSignal {
	const remainingMs = Date.parse(deadlineAt) - Date.now();
	if (remainingMs <= 0) throw new Error("Evaluation result publication deadline has expired");
	return AbortSignal.any([signal, AbortSignal.timeout(remainingMs)]);
}

function assertActive(signal: AbortSignal): void {
	if (signal.aborted) throw new Error("Evaluation result operation was cancelled or exceeded its deadline");
}

function sameTarget(left: EvaluationTarget, right: EvaluationTarget): boolean {
	return left.url === right.url && left.workspace === right.workspace;
}
