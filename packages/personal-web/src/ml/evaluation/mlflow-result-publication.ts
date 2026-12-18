// Publishes one fixed MLflow evaluation result and reconciles its metric history.

import {
	type MlflowPublicationIntent,
	MlflowPublicationStore,
	MlflowPublicationStoreError,
} from "./mlflow-publication-store.ts";
import { type MlflowResultProjection, projectMlflowResult } from "./mlflow-result-projection.ts";
import { type MlflowResultPublicationState, MlflowResultStore, MlflowResultStoreError } from "./mlflow-result-store.ts";
import {
	MlflowRunPreparationError,
	type MlflowRunPreparationUnknownReason,
	MlflowRunPreparer,
} from "./mlflow-run-preparation.ts";
import {
	type MlflowMetric,
	type MlflowRun,
	MlflowTrackingClient,
	MlflowTrackingError,
} from "./mlflow-tracking-client.ts";
import { MlEvaluationRunError, MlEvaluationRunStore } from "./run-store.ts";

/** Supplies one stored evaluation, a fixed Tracking origin, and caller cancellation. */
export interface MlflowResultPublicationInput {
	evaluationId: string;
	baseUrl: string;
	signal: AbortSignal;
}

/** Reports a published result or the explicit action or recovery still required. */
export type MlflowResultPublicationResult =
	| { kind: "confirmed"; evaluationId: string; remoteRunId: string; payloadHash: string }
	| { kind: "awaiting_explicit_publish"; evaluationId: string }
	| { kind: "awaiting_explicit_prepare"; evaluationId: string; stage: "intent" | "experiment" | "run" }
	| { kind: "cancelled"; evaluationId: string }
	| {
			kind: "outcome_unknown";
			evaluationId: string;
			stage: "preparation" | "write" | "verification";
			reason: MlflowRunPreparationUnknownReason | "incomplete_history" | "result_conflict";
	  };

/** Carries a fixed safe status for input, binding, storage, or shutdown failures. */
export class MlflowResultPublicationError extends Error {
	readonly status: 400 | 404 | 409 | 500 | 503;

	constructor(status: 400 | 404 | 409 | 500 | 503) {
		super(resultPublicationMessage(status));
		this.name = "MlflowResultPublicationError";
		this.status = status;
	}
}

interface OperationContext {
	evaluationId: string;
	baseUrl: string;
	origin: string;
	callerSignal: AbortSignal;
	deadlineSignal: AbortSignal;
	signal: AbortSignal;
	client: MlflowTrackingClient;
	historyPages: number;
	historyRecords: number;
}

interface BoundEvaluation {
	intent: MlflowPublicationIntent;
	experimentId: string;
	remoteRunId: string;
	projection: MlflowResultProjection;
	publication: MlflowResultPublicationState;
}

type OperationMode = { kind: "publish" } | { kind: "reconcile" };
type OperationStage = "preparation" | "write" | "verification";
type OperationStep<T> = { kind: "value"; value: T } | { kind: "stopped"; result: MlflowResultPublicationResult };
type PreparationStep = Awaited<ReturnType<MlflowRunPreparer["reconcile"]>>;
type HistoryRequirement = { kind: "empty" } | { kind: "result" };
type RunIdentityRequirement = { kind: "new_write" } | { kind: "existing" };
type TrackingMode = "read" | "history";
type HistoryResult =
	| { kind: "complete" }
	| { kind: "result_conflict" }
	| { kind: "incomplete_history" }
	| { kind: "stopped"; result: MlflowResultPublicationResult };

const evaluationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const deadlineMs = 30_000;
const maxHistoryPagesPerKey = 5;
const maxHistoryPagesPerOperation = 20;
const maxHistoryRecordsPerOperation = 2_000;
const runKindTag = "personal_agent_e2_kind";
const runSchemaTag = "personal_agent_schema_version";
const runContentHashTag = "personal_agent_run_content_hash";
const evaluationIdTag = "personal_agent_eval_id";

/** Publishes one fixed result under a permanent claim and verifies its full history. */
export class MlflowResultPublisher {
	private readonly runStore: MlEvaluationRunStore;
	private readonly publicationStore: MlflowPublicationStore;
	private readonly resultStore: MlflowResultStore;
	private readonly preparer: MlflowRunPreparer;
	private closing = false;
	private readonly inFlight = new Set<Promise<unknown>>();
	private settling: Promise<void> | undefined;

	constructor(agentDir: string) {
		this.runStore = new MlEvaluationRunStore(agentDir);
		this.publicationStore = new MlflowPublicationStore(agentDir);
		this.resultStore = new MlflowResultStore(agentDir);
		this.preparer = new MlflowRunPreparer(agentDir);
	}

	/** Publishes a missing result once, then verifies it through complete bounded history. */
	publish(input: MlflowResultPublicationInput): Promise<MlflowResultPublicationResult> {
		return this.track(input, (context) => this.run(context, { kind: "publish" }));
	}

	/** Reconciles an existing claim without preparing resources or writing remotely. */
	reconcile(input: MlflowResultPublicationInput): Promise<MlflowResultPublicationResult> {
		return this.track(input, (context) => this.run(context, { kind: "reconcile" }));
	}

	/** Closes the publisher, drains accepted operations, and settles its preparer. */
	settle(): Promise<void> {
		if (this.settling) return this.settling;
		this.closing = true;
		this.settling = this.drain();
		return this.settling;
	}

	private async run(context: OperationContext, mode: OperationMode): Promise<MlflowResultPublicationResult> {
		const preparationStep = await callPreparation(context, () =>
			this.preparer.reconcile({
				evaluationId: context.evaluationId,
				baseUrl: context.baseUrl,
				signal: context.signal,
			}),
		);
		const stoppedAfterPreparation = interruption(context, "preparation");
		if (stoppedAfterPreparation) return stoppedAfterPreparation;
		if (preparationStep.kind === "stopped") return preparationStep.result;
		const preparationResult = preparationStep.value;
		switch (preparationResult.kind) {
			case "awaiting_explicit_prepare":
				return preparationResult;
			case "cancelled":
				return { kind: "cancelled", evaluationId: context.evaluationId };
			case "outcome_unknown":
				return {
					kind: "outcome_unknown",
					evaluationId: context.evaluationId,
					stage: "preparation",
					reason: preparationResult.reason,
				};
			case "confirmed":
				break;
		}

		const bindingStep = await this.readBinding(context, preparationResult);
		const stoppedAfterBinding = interruption(context, "preparation");
		if (stoppedAfterBinding) return stoppedAfterBinding;
		if (bindingStep.kind === "stopped") return bindingStep.result;
		const binding = bindingStep.value;
		if (binding.publication.kind === "missing" && mode.kind === "reconcile") {
			const remoteStep = await this.readRemoteRun(context, binding);
			const stoppedAfterRemoteRead = interruption(context, "verification");
			if (stoppedAfterRemoteRead) return stoppedAfterRemoteRead;
			if (remoteStep.kind === "stopped") return remoteStep.result;
			const identityReason = runIdentityReason(remoteStep.value, binding.intent, binding.experimentId, {
				kind: "existing",
			});
			if (identityReason) return outcomeUnknown(context, "verification", identityReason);
			return { kind: "awaiting_explicit_publish", evaluationId: context.evaluationId };
		}
		if (binding.publication.kind !== "missing") {
			return this.verifyClaimState(context, binding, binding.publication);
		}
		return this.publishMissing(context, binding);
	}

	private async readBinding(
		context: OperationContext,
		preparation: Extract<PreparationStep, { kind: "confirmed" }>,
	): Promise<OperationStep<BoundEvaluation>> {
		const intentStep = await callLocal(context, "preparation", () =>
			this.publicationStore.readIntent(context.evaluationId),
		);
		const stoppedAfterIntent = interruption(context, "preparation");
		if (stoppedAfterIntent) return { kind: "stopped", result: stoppedAfterIntent };
		if (intentStep.kind === "stopped") return intentStep;
		const intent = intentStep.value;
		if (!intent) throw new MlflowResultPublicationError(404);

		const runStep = await callLocal(context, "preparation", () =>
			this.publicationStore.readRun(context.evaluationId),
		);
		const stoppedAfterRun = interruption(context, "preparation");
		if (stoppedAfterRun) return { kind: "stopped", result: stoppedAfterRun };
		if (runStep.kind === "stopped") return runStep;
		const run = runStep.value;
		if (run.kind !== "linked") throw new MlflowResultPublicationError(409);
		if (
			intent.origin !== context.origin ||
			run.experimentId !== preparation.experimentId ||
			run.remoteRunId !== preparation.remoteRunId
		)
			throw new MlflowResultPublicationError(409);

		const sourceStep = await callLocal(context, "preparation", () => this.runStore.read(context.evaluationId));
		const stoppedAfterSource = interruption(context, "preparation");
		if (stoppedAfterSource) return { kind: "stopped", result: stoppedAfterSource };
		if (sourceStep.kind === "stopped") return sourceStep;
		const source = sourceStep.value;
		if (!source) throw new MlflowResultPublicationError(404);
		if (intent.evaluationId !== source.runId || intent.localRunContentHash !== source.contentHash)
			throw new MlflowResultPublicationError(409);

		let projection: MlflowResultProjection;
		try {
			projection = projectMlflowResult(source, run.remoteRunId);
		} catch {
			throw new MlflowResultPublicationError(500);
		}
		const publicationStep = await callLocal(context, "preparation", () =>
			this.resultStore.read(context.evaluationId),
		);
		const stoppedAfterPublication = interruption(context, "preparation");
		if (stoppedAfterPublication) return { kind: "stopped", result: stoppedAfterPublication };
		if (publicationStep.kind === "stopped") return publicationStep;
		return {
			kind: "value",
			value: {
				intent,
				experimentId: run.experimentId,
				remoteRunId: run.remoteRunId,
				projection,
				publication: publicationStep.value,
			},
		};
	}

	private async publishMissing(
		context: OperationContext,
		binding: BoundEvaluation,
	): Promise<MlflowResultPublicationResult> {
		const remoteStep = await this.readRemoteRun(context, binding);
		const stoppedAfterRemoteRead = interruption(context, "verification");
		if (stoppedAfterRemoteRead) return stoppedAfterRemoteRead;
		if (remoteStep.kind === "stopped") return remoteStep.result;
		const identityReason = runIdentityReason(remoteStep.value, binding.intent, binding.experimentId, {
			kind: "new_write",
		});
		if (identityReason) return outcomeUnknown(context, "verification", identityReason);
		if (paramsConflict(remoteStep.value, binding.projection))
			return outcomeUnknown(context, "verification", "result_conflict");

		const preflight = await readHistories(context, binding, { kind: "empty" });
		const stoppedAfterPreflight = interruption(context, "verification");
		if (stoppedAfterPreflight) return stoppedAfterPreflight;
		if (preflight.kind === "stopped") return preflight.result;
		if (preflight.kind === "incomplete_history") return outcomeUnknown(context, "verification", "incomplete_history");
		if (preflight.kind === "result_conflict") return outcomeUnknown(context, "verification", "result_conflict");

		const claimStep = await callLocal(context, "write", () => this.resultStore.claim(context.evaluationId));
		const stoppedAfterClaim = interruption(context, "write");
		if (stoppedAfterClaim) return stoppedAfterClaim;
		if (claimStep.kind === "stopped") return claimStep.result;
		const claim = claimStep.value;
		if (claim.kind === "existing") return this.verifyClaimState(context, binding, claim.state);

		const writePromise = context.client.logBatch(claim.projection.payload);
		const writeStep = await callTracking(context, "write", "write", () => writePromise);
		const stoppedAfterWrite = interruption(context, writeStep.kind === "value" ? "verification" : "write");
		if (stoppedAfterWrite) return stoppedAfterWrite;
		if (writeStep.kind === "stopped") return writeStep.result;
		if (writeStep.kind === "failed") return writeUnknown(context);
		return this.verifyRemoteAfterWrite(context, binding, claim.projection);
	}

	private async verifyClaimState(
		context: OperationContext,
		binding: BoundEvaluation,
		state: Exclude<MlflowResultPublicationState, { kind: "missing" }>,
	): Promise<MlflowResultPublicationResult> {
		const remoteStep = await this.readRemoteRun(context, binding);
		const stoppedAfterRemoteRead = interruption(context, "verification");
		if (stoppedAfterRemoteRead) return stoppedAfterRemoteRead;
		if (remoteStep.kind === "stopped") return remoteStep.result;
		const identityReason = runIdentityReason(remoteStep.value, binding.intent, binding.experimentId, {
			kind: "existing",
		});
		if (identityReason) return outcomeUnknown(context, "verification", identityReason);
		if (paramsConflict(remoteStep.value, binding.projection, { kind: "existing" }))
			return outcomeUnknown(context, "verification", "result_conflict");

		const histories = await readHistories(context, binding, { kind: "result" });
		const stoppedAfterHistories = interruption(context, "verification");
		if (stoppedAfterHistories) return stoppedAfterHistories;
		if (histories.kind === "stopped") return histories.result;
		if (histories.kind === "incomplete_history") return outcomeUnknown(context, "verification", "incomplete_history");
		if (histories.kind === "result_conflict") return outcomeUnknown(context, "verification", "result_conflict");

		const stoppedAfterVerification = interruption(context, "verification");
		if (stoppedAfterVerification) return stoppedAfterVerification;
		if (state.kind === "confirmed") return confirmedResult(binding);
		return this.confirm(context, binding);
	}

	private async verifyRemoteAfterWrite(
		context: OperationContext,
		binding: BoundEvaluation,
		projection: MlflowResultProjection,
	): Promise<MlflowResultPublicationResult> {
		const remoteStep = await this.readRemoteRun(context, binding);
		const stoppedAfterRemoteRead = interruption(context, "verification");
		if (stoppedAfterRemoteRead) return stoppedAfterRemoteRead;
		if (remoteStep.kind === "stopped") return remoteStep.result;
		const identityReason = runIdentityReason(remoteStep.value, binding.intent, binding.experimentId, {
			kind: "existing",
		});
		if (identityReason) return outcomeUnknown(context, "verification", identityReason);
		if (paramsConflict(remoteStep.value, projection, { kind: "existing" }))
			return outcomeUnknown(context, "verification", "result_conflict");

		const verifiedBinding = { ...binding, projection };
		const histories = await readHistories(context, verifiedBinding, { kind: "result" });
		const stoppedAfterHistories = interruption(context, "verification");
		if (stoppedAfterHistories) return stoppedAfterHistories;
		if (histories.kind === "stopped") return histories.result;
		if (histories.kind === "incomplete_history") return outcomeUnknown(context, "verification", "incomplete_history");
		if (histories.kind === "result_conflict") return outcomeUnknown(context, "verification", "result_conflict");

		const stoppedAfterVerification = interruption(context, "verification");
		if (stoppedAfterVerification) return stoppedAfterVerification;
		return this.confirm(context, verifiedBinding);
	}

	private async confirm(context: OperationContext, binding: BoundEvaluation): Promise<MlflowResultPublicationResult> {
		const confirmStep = await callLocal(context, "verification", () =>
			this.resultStore.confirm(context.evaluationId),
		);
		const stoppedAfterConfirm = interruption(context, "verification");
		if (stoppedAfterConfirm) return stoppedAfterConfirm;
		if (confirmStep.kind === "stopped") return confirmStep.result;
		return confirmedResult(binding);
	}

	private async readRemoteRun(context: OperationContext, binding: BoundEvaluation): Promise<OperationStep<MlflowRun>> {
		return callTracking(context, "verification", "read", () => context.client.getRun(binding.remoteRunId));
	}

	private track(
		input: MlflowResultPublicationInput,
		operation: (context: OperationContext) => Promise<MlflowResultPublicationResult>,
	): Promise<MlflowResultPublicationResult> {
		if (this.closing) return Promise.reject(new MlflowResultPublicationError(503));
		let context: OperationContext;
		try {
			context = createContext(input);
		} catch (error) {
			return Promise.reject(error);
		}
		const promise = Promise.resolve().then(() => operation(context));
		this.inFlight.add(promise);
		void promise.finally(() => this.inFlight.delete(promise)).catch(() => {});
		return promise;
	}

	private async drain(): Promise<void> {
		while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
		await this.preparer.settle();
	}
}

async function callPreparation(
	context: OperationContext,
	operation: () => Promise<PreparationStep>,
): Promise<OperationStep<PreparationStep>> {
	const before = interruption(context, "preparation");
	if (before) return { kind: "stopped", result: before };
	let value: PreparationStep;
	try {
		value = await operation();
	} catch (error) {
		const stopped = interruption(context, "preparation");
		if (stopped) return { kind: "stopped", result: stopped };
		throw publicationError(error);
	}
	const stopped = interruption(context, "preparation");
	if (stopped) return { kind: "stopped", result: stopped };
	return { kind: "value", value };
}

async function callLocal<T>(
	context: OperationContext,
	stage: OperationStage,
	operation: () => Promise<T>,
): Promise<OperationStep<T>> {
	const before = interruption(context, stage);
	if (before) return { kind: "stopped", result: before };
	let value: T;
	try {
		value = await operation();
	} catch (error) {
		const stopped = interruption(context, stage);
		if (stopped) return { kind: "stopped", result: stopped };
		throw publicationError(error);
	}
	const stopped = interruption(context, stage);
	if (stopped) return { kind: "stopped", result: stopped };
	return { kind: "value", value };
}

async function callTracking<T>(
	context: OperationContext,
	stage: OperationStage,
	mode: TrackingMode,
	operation: () => Promise<T>,
): Promise<OperationStep<T>>;
async function callTracking<T>(
	context: OperationContext,
	stage: "write",
	mode: "write",
	operation: () => Promise<T>,
): Promise<OperationStep<T> | { kind: "failed" }>;
async function callTracking<T>(
	context: OperationContext,
	stage: OperationStage,
	mode: TrackingMode | "write",
	operation: () => Promise<T>,
): Promise<OperationStep<T> | { kind: "failed" }> {
	const before = interruption(context, stage);
	if (before) return { kind: "stopped", result: before };
	let value: T;
	try {
		value = await operation();
	} catch (error) {
		const stopped = interruption(context, stage);
		if (stopped) return { kind: "stopped", result: stopped };
		if (mode === "write") return { kind: "failed" };
		if (mode === "history") return { kind: "stopped", result: incompleteHistory(context) };
		const reason = isMissingRemoteRun(error) ? "remote_missing" : "remote_unavailable";
		return { kind: "stopped", result: outcomeUnknown(context, stage, reason) };
	}
	const stopped = interruption(context, stage);
	if (stopped) return { kind: "stopped", result: stopped };
	return { kind: "value", value };
}

async function readHistories(
	context: OperationContext,
	binding: BoundEvaluation,
	requirement: HistoryRequirement,
): Promise<HistoryResult> {
	for (const expected of binding.projection.payload.metrics) {
		const history = await readHistory(context, binding.remoteRunId, expected, requirement);
		const stopped = interruption(context, "verification");
		if (stopped) return { kind: "stopped", result: stopped };
		if (history.kind !== "complete") return history;
	}
	return { kind: "complete" };
}

async function readHistory(
	context: OperationContext,
	runId: string,
	expected: MlflowMetric,
	requirement: HistoryRequirement,
): Promise<HistoryResult> {
	const seenTokens = new Set<string>();
	let pageToken: string | undefined;
	let pagesForKey = 0;
	let exactCount = 0;
	while (true) {
		if (
			pagesForKey >= maxHistoryPagesPerKey ||
			context.historyPages >= maxHistoryPagesPerOperation ||
			context.historyRecords >= maxHistoryRecordsPerOperation
		)
			return { kind: "incomplete_history" };
		const pageStep = await callTracking(context, "verification", "history", () =>
			context.client.getMetricHistoryPage(runId, expected.key, pageToken),
		);
		const stopped = interruption(context, "verification");
		if (stopped) return { kind: "stopped", result: stopped };
		if (pageStep.kind === "stopped") {
			if (pageStep.result.kind === "outcome_unknown" && pageStep.result.reason === "incomplete_history")
				return { kind: "incomplete_history" };
			return { kind: "stopped", result: pageStep.result };
		}
		const page = pageStep.value;
		pagesForKey++;
		context.historyPages++;
		context.historyRecords += page.metrics.length;
		if (context.historyRecords > maxHistoryRecordsPerOperation) return { kind: "incomplete_history" };
		if (requirement.kind === "empty" && page.metrics.length > 0) return { kind: "result_conflict" };
		if (requirement.kind === "result") {
			for (const metric of page.metrics) {
				if (!sameMetric(metric, expected)) return { kind: "result_conflict" };
				exactCount++;
				if (exactCount > 1) return { kind: "result_conflict" };
			}
		}
		if (page.nextPageToken === null) {
			if (requirement.kind === "result" && exactCount !== 1) return { kind: "result_conflict" };
			return { kind: "complete" };
		}
		if (seenTokens.has(page.nextPageToken)) return { kind: "incomplete_history" };
		seenTokens.add(page.nextPageToken);
		pageToken = page.nextPageToken;
	}
}

function createContext(input: MlflowResultPublicationInput): OperationContext {
	const { evaluationId, baseUrl, signal: callerSignal } = input;
	if (!evaluationIdPattern.test(evaluationId)) throw new MlflowResultPublicationError(400);
	let origin: string;
	try {
		new MlflowTrackingClient(baseUrl, callerSignal);
		origin = new URL(baseUrl).origin;
	} catch {
		throw new MlflowResultPublicationError(400);
	}
	const deadlineSignal = AbortSignal.timeout(deadlineMs);
	const signal = AbortSignal.any([callerSignal, deadlineSignal]);
	return {
		evaluationId,
		baseUrl,
		origin,
		callerSignal,
		deadlineSignal,
		signal,
		client: new MlflowTrackingClient(baseUrl, signal),
		historyPages: 0,
		historyRecords: 0,
	};
}

function interruption(context: OperationContext, stage: OperationStage): MlflowResultPublicationResult | null {
	if (context.callerSignal.aborted) return { kind: "cancelled", evaluationId: context.evaluationId };
	if (context.deadlineSignal.aborted)
		return { kind: "outcome_unknown", evaluationId: context.evaluationId, stage, reason: "deadline" };
	return null;
}

function runIdentityReason(
	run: MlflowRun,
	intent: MlflowPublicationIntent,
	expectedExperimentId: string,
	requirement: RunIdentityRequirement,
): MlflowRunPreparationUnknownReason | null {
	if (
		run.info.experimentId !== expectedExperimentId ||
		run.info.runName !== intent.runName ||
		run.info.startTime !== intent.startTime ||
		findTag(run.tags, runKindTag) !== "classification_evaluation" ||
		findTag(run.tags, runSchemaTag) !== "1" ||
		findTag(run.tags, runContentHashTag) !== intent.localRunContentHash ||
		findTag(run.tags, evaluationIdTag) !== intent.evaluationId
	)
		return "identity_conflict";
	if (run.info.lifecycleStage !== "active") return "inactive";
	if (requirement.kind === "new_write" && (run.info.status !== "RUNNING" || run.info.endTime !== null)) {
		return "inactive";
	}
	return null;
}

function findTag(tags: readonly { key: string; value: string }[], key: string): string | undefined {
	for (const tag of tags) if (tag.key === key) return tag.value;
	return undefined;
}

function paramsConflict(
	run: MlflowRun,
	projection: MlflowResultProjection,
	mode: { kind: "existing" } | { kind: "preflight" } = { kind: "preflight" },
): boolean {
	for (const expected of projection.payload.params) {
		const actual = run.params.find((param) => param.key === expected.key);
		if (mode.kind === "existing") {
			if (!actual || actual.value !== expected.value) return true;
		} else if (actual && actual.value !== expected.value) {
			return true;
		}
	}
	return false;
}

function sameMetric(left: MlflowMetric, right: MlflowMetric): boolean {
	return (
		left.key === right.key &&
		left.value === right.value &&
		left.timestamp === right.timestamp &&
		left.step === right.step
	);
}

function isMissingRemoteRun(error: unknown): boolean {
	return (
		error instanceof MlflowTrackingError &&
		error.failure.kind === "http" &&
		error.failure.status === 404 &&
		error.failure.errorCode === "RESOURCE_DOES_NOT_EXIST"
	);
}

function outcomeUnknown(
	context: OperationContext,
	stage: OperationStage,
	reason: MlflowRunPreparationUnknownReason | "incomplete_history" | "result_conflict",
): MlflowResultPublicationResult {
	return { kind: "outcome_unknown", evaluationId: context.evaluationId, stage, reason };
}

function incompleteHistory(context: OperationContext): MlflowResultPublicationResult {
	return outcomeUnknown(context, "verification", "incomplete_history");
}

function writeUnknown(context: OperationContext): MlflowResultPublicationResult {
	return outcomeUnknown(context, "write", "write_unconfirmed");
}

function confirmedResult(binding: BoundEvaluation): MlflowResultPublicationResult {
	return {
		kind: "confirmed",
		evaluationId: binding.projection.evaluationId,
		remoteRunId: binding.remoteRunId,
		payloadHash: binding.projection.payloadHash,
	};
}

function publicationError(error: unknown): MlflowResultPublicationError {
	if (error instanceof MlflowResultPublicationError) return error;
	if (
		error instanceof MlflowPublicationStoreError ||
		error instanceof MlflowResultStoreError ||
		error instanceof MlflowRunPreparationError ||
		error instanceof MlEvaluationRunError
	) {
		const status = error.status;
		if (status === 400 || status === 404 || status === 409 || status === 503) {
			return new MlflowResultPublicationError(status);
		}
	}
	return new MlflowResultPublicationError(500);
}

function resultPublicationMessage(status: 400 | 404 | 409 | 500 | 503): string {
	switch (status) {
		case 400:
			return "Invalid MLflow result publication input";
		case 404:
			return "MLflow result publication source or binding not found";
		case 409:
			return "MLflow result publication binding conflict";
		case 500:
			return "MLflow result publication storage operation failed";
		case 503:
			return "MLflow result publication service is closing";
	}
}
