// Coordinates one-time MLflow experiment/run writes with durable local claims.

import {
	type MlflowPublicationIntent,
	MlflowPublicationStore,
	MlflowPublicationStoreError,
} from "./mlflow-publication-store.ts";
import {
	type MlflowExperiment,
	type MlflowKeyValue,
	type MlflowRun,
	type MlflowRunStatus,
	MlflowTrackingClient,
	MlflowTrackingError,
} from "./mlflow-tracking-client.ts";

/** Supplies one stored evaluation target and the caller's cancellation signal. */
export interface MlflowRunPreparationInput {
	evaluationId: string;
	baseUrl: string;
	signal: AbortSignal;
}

/** Describes a preparation result that needs explicit recovery or input cancellation. */
export type MlflowRunPreparationUnknownReason =
	| "remote_unavailable"
	| "remote_missing"
	| "identity_conflict"
	| "inactive"
	| "ambiguous"
	| "incomplete_search"
	| "write_unconfirmed"
	| "deadline";

/** Describes a prepare operation that could not confirm its remote run. */
export type MlflowRunPreparationPending =
	| { kind: "cancelled"; evaluationId: string }
	| {
			kind: "outcome_unknown";
			evaluationId: string;
			stage: "experiment" | "run";
			reason: MlflowRunPreparationUnknownReason;
	  };

/** Describes a confirmed running run or a pending prepare result. */
export type MlflowRunPreparationResult =
	| { kind: "prepared"; evaluationId: string; experimentId: string; remoteRunId: string }
	| MlflowRunPreparationPending;

/** Describes what read-only reconciliation confirmed or still awaits. */
export type MlflowRunReconciliationResult =
	| {
			kind: "confirmed";
			evaluationId: string;
			experimentId: string;
			remoteRunId: string;
			status: MlflowRunStatus;
	  }
	| {
			kind: "awaiting_explicit_prepare";
			evaluationId: string;
			stage: "intent" | "experiment" | "run";
	  }
	| MlflowRunPreparationPending;

/** Carries a fixed safe status for preparation input and local storage failures. */
export class MlflowRunPreparationError extends Error {
	readonly status: 400 | 404 | 409 | 500 | 503;

	constructor(status: 400 | 404 | 409 | 500 | 503) {
		super(preparationMessage(status));
		this.name = "MlflowRunPreparationError";
		this.status = status;
	}
}

const evaluationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const deadlineMs = 30_000;
const runSearchMaxPages = 10;
const runSearchMaxCount = 1_000;
const experimentTags: readonly MlflowKeyValue[] = [
	{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
	{ key: "personal_agent_schema_version", value: "1" },
];

interface OperationContext {
	evaluationId: string;
	callerSignal: AbortSignal;
	origin: string;
	client: MlflowTrackingClient;
	deadlineSignal: AbortSignal;
}

type OperationStage = "experiment" | "run";
type RunRequirement = { kind: "prepare" } | { kind: "reconcile" };
type ExperimentState = Awaited<ReturnType<MlflowPublicationStore["readExperiment"]>>;
type RunState = Awaited<ReturnType<MlflowPublicationStore["readRun"]>>;
type ExistingExperimentState = Exclude<ExperimentState, { kind: "missing" }>;
type ExistingRunState = Exclude<RunState, { kind: "missing" }>;

type OperationStep<T> =
	| { kind: "value"; value: T }
	| { kind: "missing" }
	| { kind: "pending"; result: MlflowRunPreparationPending };

type ResolvedValue<T> = { kind: "resolved"; value: T } | { kind: "pending"; result: MlflowRunPreparationPending };

/** Prepares and reconciles one evaluation's MLflow experiment and run. */
export class MlflowRunPreparer {
	private readonly store: MlflowPublicationStore;
	private closing = false;
	private readonly inFlight = new Set<Promise<unknown>>();

	constructor(agentDir: string) {
		this.store = new MlflowPublicationStore(agentDir);
	}

	/** Creates or resumes one evaluation's MLflow run. */
	prepare(input: MlflowRunPreparationInput): Promise<MlflowRunPreparationResult> {
		return this.track(input, (context) => this.prepareOnce(context));
	}

	/** Reads and locally links a matching remote run without creating remote objects. */
	reconcile(input: MlflowRunPreparationInput): Promise<MlflowRunReconciliationResult> {
		return this.track(input, (context) => this.reconcileOnce(context));
	}

	/** Stops accepting work and waits for every accepted operation to finish. */
	async settle(): Promise<void> {
		this.closing = true;
		while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
	}

	private async prepareOnce(context: OperationContext): Promise<MlflowRunPreparationResult> {
		const stopped = pendingFor(context, "experiment");
		if (stopped) return stopped;

		const intentStep = await callStore(context, "experiment", () =>
			this.store.createIntent(context.evaluationId, context.origin),
		);
		const stoppedAfterIntent = pendingFor(context, "experiment");
		if (stoppedAfterIntent) return stoppedAfterIntent;
		if (intentStep.kind === "pending") return intentStep.result;
		const intent = intentStep.value.intent;

		const experimentStateStep = await callStore(context, "experiment", () =>
			this.store.readExperiment(context.evaluationId),
		);
		const stoppedAfterExperimentState = pendingFor(context, "experiment");
		if (stoppedAfterExperimentState) return stoppedAfterExperimentState;
		if (experimentStateStep.kind === "pending") return experimentStateStep.result;
		const experiment = await this.prepareExperiment(context, intent, experimentStateStep.value);
		const stoppedAfterExperiment = pendingFor(context, "experiment");
		if (stoppedAfterExperiment) return stoppedAfterExperiment;
		if (experiment.kind === "pending") return experiment.result;

		const runStateStep = await callStore(context, "run", () => this.store.readRun(context.evaluationId));
		const stoppedAfterRunState = pendingFor(context, "run");
		if (stoppedAfterRunState) return stoppedAfterRunState;
		if (runStateStep.kind === "pending") return runStateStep.result;
		const run = await this.prepareRun(context, intent, experiment.value, runStateStep.value);
		const stoppedAfterRun = pendingFor(context, "run");
		if (stoppedAfterRun) return stoppedAfterRun;
		if (run.kind === "pending") return run.result;
		return {
			kind: "prepared",
			evaluationId: context.evaluationId,
			experimentId: experiment.value,
			remoteRunId: run.value,
		};
	}

	private async reconcileOnce(context: OperationContext): Promise<MlflowRunReconciliationResult> {
		const stopped = pendingFor(context, "experiment");
		if (stopped) return stopped;
		const intentStep = await callStore(context, "experiment", () => this.store.readIntent(context.evaluationId));
		const stoppedAfterIntent = pendingFor(context, "experiment");
		if (stoppedAfterIntent) return stoppedAfterIntent;
		if (intentStep.kind === "pending") return intentStep.result;
		if (!intentStep.value) {
			return { kind: "awaiting_explicit_prepare", evaluationId: context.evaluationId, stage: "intent" };
		}
		const intent = intentStep.value;
		if (intent.origin !== context.origin) throw new MlflowRunPreparationError(409);
		const experimentStateStep = await callStore(context, "experiment", () =>
			this.store.readExperiment(context.evaluationId),
		);
		const stoppedAfterExperimentState = pendingFor(context, "experiment");
		if (stoppedAfterExperimentState) return stoppedAfterExperimentState;
		if (experimentStateStep.kind === "pending") return experimentStateStep.result;
		let experimentId: string;
		switch (experimentStateStep.value.kind) {
			case "missing":
				return { kind: "awaiting_explicit_prepare", evaluationId: context.evaluationId, stage: "experiment" };
			case "outcome_unknown": {
				const recovered = await this.recoverExperiment(context, intent);
				const stoppedAfterRecovery = pendingFor(context, "experiment");
				if (stoppedAfterRecovery) return stoppedAfterRecovery;
				if (recovered.kind === "pending") return recovered.result;
				experimentId = recovered.value;
				break;
			}
			case "linked": {
				const verified = await this.verifyLinkedExperiment(context, intent, experimentStateStep.value.experimentId);
				const stoppedAfterVerification = pendingFor(context, "experiment");
				if (stoppedAfterVerification) return stoppedAfterVerification;
				if (verified.kind === "pending") return verified.result;
				experimentId = verified.value;
				break;
			}
		}
		const runStateStep = await callStore(context, "run", () => this.store.readRun(context.evaluationId));
		const stoppedAfterRunState = pendingFor(context, "run");
		if (stoppedAfterRunState) return stoppedAfterRunState;
		if (runStateStep.kind === "pending") return runStateStep.result;
		switch (runStateStep.value.kind) {
			case "missing":
				return { kind: "awaiting_explicit_prepare", evaluationId: context.evaluationId, stage: "run" };
			case "outcome_unknown": {
				const recovered = await this.recoverUnknownRun(context, intent, experimentId, { kind: "reconcile" });
				const stoppedAfterRecovery = pendingFor(context, "run");
				if (stoppedAfterRecovery) return stoppedAfterRecovery;
				if (recovered.kind === "pending") return recovered.result;
				return {
					kind: "confirmed",
					evaluationId: context.evaluationId,
					experimentId,
					remoteRunId: recovered.value.info.runId,
					status: recovered.value.info.status,
				};
			}
			case "linked": {
				const verified = await this.verifyLinkedRun(context, intent, experimentId, runStateStep.value.remoteRunId, {
					kind: "reconcile",
				});
				const stoppedAfterVerification = pendingFor(context, "run");
				if (stoppedAfterVerification) return stoppedAfterVerification;
				if (verified.kind === "pending") return verified.result;
				return {
					kind: "confirmed",
					evaluationId: context.evaluationId,
					experimentId,
					remoteRunId: verified.value.info.runId,
					status: verified.value.info.status,
				};
			}
		}
	}

	private async prepareExperiment(
		context: OperationContext,
		intent: MlflowPublicationIntent,
		state: ExperimentState,
	): Promise<ResolvedValue<string>> {
		switch (state.kind) {
			case "missing":
				return this.prepareMissingExperiment(context, intent);
			case "outcome_unknown":
				return this.recoverExperiment(context, intent);
			case "linked":
				return this.verifyLinkedExperiment(context, intent, state.experimentId);
		}
	}

	private async verifyLinkedExperiment(
		context: OperationContext,
		intent: MlflowPublicationIntent,
		experimentId: string,
	): Promise<ResolvedValue<string>> {
		const readbackStep = await callTracking(context, "experiment", "read", () =>
			context.client.getExperiment(experimentId),
		);
		if (readbackStep.kind !== "value") return stepPending(readbackStep, context, "experiment");
		const reason = experimentIdentityReason(readbackStep.value, intent);
		if (reason) return pendingResolution(context, "experiment", reason);
		return { kind: "resolved", value: experimentId };
	}

	private async prepareMissingExperiment(
		context: OperationContext,
		intent: MlflowPublicationIntent,
	): Promise<ResolvedValue<string>> {
		const namedStep = await callTracking(context, "experiment", "read", () =>
			context.client.getExperimentByName(intent.experimentName),
		);
		if (namedStep.kind === "pending") return { kind: "pending", result: namedStep.result };
		if (namedStep.kind === "value") {
			const reason = experimentIdentityReason(namedStep.value, intent);
			if (reason) return pendingResolution(context, "experiment", reason);
			const claimStep = await callStore(context, "experiment", () =>
				this.store.claimExperiment(intent.evaluationId),
			);
			if (claimStep.kind === "pending") return { kind: "pending", result: claimStep.result };
			switch (claimStep.value.kind) {
				case "first_claim":
					return this.readAndLinkExperiment(context, intent, namedStep.value.experimentId);
				case "existing":
					return this.prepareExistingExperiment(context, intent, claimStep.value.state);
			}
		}

		const claimStep = await callStore(context, "experiment", () => this.store.claimExperiment(intent.evaluationId));
		if (claimStep.kind === "pending") return { kind: "pending", result: claimStep.result };
		switch (claimStep.value.kind) {
			case "existing":
				return this.prepareExistingExperiment(context, intent, claimStep.value.state);
			case "first_claim":
				break;
		}

		const createdStep = await callTracking(context, "experiment", "create", () =>
			context.client.createExperiment(intent.experimentName, experimentTags),
		);
		if (createdStep.kind !== "value") return stepPending(createdStep, context, "experiment");
		const experimentId = createdStep.value;

		return this.readAndLinkExperiment(context, intent, experimentId);
	}

	private prepareExistingExperiment(
		context: OperationContext,
		intent: MlflowPublicationIntent,
		state: ExistingExperimentState,
	): Promise<ResolvedValue<string>> {
		switch (state.kind) {
			case "linked":
				return this.verifyLinkedExperiment(context, intent, state.experimentId);
			case "outcome_unknown":
				return this.recoverExperiment(context, intent);
		}
	}

	private async readAndLinkExperiment(
		context: OperationContext,
		intent: MlflowPublicationIntent,
		experimentId: string,
	): Promise<ResolvedValue<string>> {
		const readbackStep = await callTracking(context, "experiment", "read", () =>
			context.client.getExperiment(experimentId),
		);
		if (readbackStep.kind !== "value") return stepPending(readbackStep, context, "experiment");
		const reason = experimentIdentityReason(readbackStep.value, intent);
		if (reason) return pendingResolution(context, "experiment", reason);
		const linkStep = await callStore(context, "experiment", () =>
			this.store.linkExperiment(intent.evaluationId, experimentId),
		);
		if (linkStep.kind === "pending") return { kind: "pending", result: linkStep.result };
		return { kind: "resolved", value: experimentId };
	}

	private async recoverExperiment(
		context: OperationContext,
		intent: MlflowPublicationIntent,
	): Promise<ResolvedValue<string>> {
		const namedStep = await callTracking(context, "experiment", "read", () =>
			context.client.getExperimentByName(intent.experimentName),
		);
		if (namedStep.kind !== "value") return stepPending(namedStep, context, "experiment");
		const reason = experimentIdentityReason(namedStep.value, intent);
		if (reason) return pendingResolution(context, "experiment", reason);
		return this.readAndLinkExperiment(context, intent, namedStep.value.experimentId);
	}

	private async prepareRun(
		context: OperationContext,
		intent: MlflowPublicationIntent,
		experimentId: string,
		state: RunState,
	): Promise<ResolvedValue<string>> {
		switch (state.kind) {
			case "missing":
				return this.prepareMissingRun(context, intent, experimentId);
			case "outcome_unknown":
				return this.prepareUnknownRun(context, intent, experimentId);
			case "linked": {
				const verified = await this.verifyLinkedRun(context, intent, experimentId, state.remoteRunId, {
					kind: "prepare",
				});
				if (verified.kind === "pending") return verified;
				return { kind: "resolved", value: verified.value.info.runId };
			}
		}
	}

	private async verifyLinkedRun(
		context: OperationContext,
		intent: MlflowPublicationIntent,
		experimentId: string,
		remoteRunId: string,
		requirement: RunRequirement,
	): Promise<ResolvedValue<MlflowRun>> {
		const readbackStep = await callTracking(context, "run", "read", () => context.client.getRun(remoteRunId));
		if (readbackStep.kind !== "value") return stepPending(readbackStep, context, "run");
		const reason = runIdentityReason(readbackStep.value, intent, experimentId, requirement);
		if (reason) return pendingResolution(context, "run", reason);
		return { kind: "resolved", value: readbackStep.value };
	}

	private async prepareUnknownRun(
		context: OperationContext,
		intent: MlflowPublicationIntent,
		experimentId: string,
	): Promise<ResolvedValue<string>> {
		const recovered = await this.recoverUnknownRun(context, intent, experimentId, { kind: "prepare" });
		if (recovered.kind === "pending") return recovered;
		return { kind: "resolved", value: recovered.value.info.runId };
	}

	private async recoverUnknownRun(
		context: OperationContext,
		intent: MlflowPublicationIntent,
		experimentId: string,
		requirement: RunRequirement,
	): Promise<ResolvedValue<MlflowRun>> {
		const seenPageTokens = new Set<string>();
		const seenRunIds = new Set<string>();
		let pageToken: string | undefined;
		let pageCount = 0;
		let runCount = 0;
		let candidate: MlflowRun | undefined;
		let candidateReason: MlflowRunPreparationUnknownReason | null = null;
		let complete = false;
		while (pageCount < runSearchMaxPages) {
			const pageStep = await callTracking(context, "run", "search", () =>
				context.client.searchRunsPage(experimentId, intent.evaluationId, pageToken),
			);
			if (pageStep.kind === "pending") return { kind: "pending", result: pageStep.result };
			if (pageStep.kind === "missing") return pendingResolution(context, "run", "incomplete_search");
			pageCount++;
			runCount += pageStep.value.runs.length;
			if (runCount > runSearchMaxCount) return pendingResolution(context, "run", "incomplete_search");
			for (const run of pageStep.value.runs) {
				if (seenRunIds.has(run.info.runId)) return pendingResolution(context, "run", "incomplete_search");
				seenRunIds.add(run.info.runId);
				const reason = runIdentityReason(run, intent, experimentId, requirement);
				if (reason) candidateReason ??= reason;
				else candidate = run;
			}
			const nextPageToken = pageStep.value.nextPageToken;
			if (nextPageToken === null) {
				complete = true;
				break;
			}
			if (seenPageTokens.has(nextPageToken)) return pendingResolution(context, "run", "incomplete_search");
			seenPageTokens.add(nextPageToken);
			if (pageCount === runSearchMaxPages) return pendingResolution(context, "run", "incomplete_search");
			pageToken = nextPageToken;
		}
		if (!complete) return pendingResolution(context, "run", "incomplete_search");
		if (candidateReason) return pendingResolution(context, "run", candidateReason);
		if (runCount === 0) return pendingResolution(context, "run", "remote_missing");
		if (runCount > 1) return pendingResolution(context, "run", "ambiguous");
		if (!candidate) throw new MlflowRunPreparationError(500);

		const readbackStep = await callTracking(context, "run", "read", () =>
			context.client.getRun(candidate.info.runId),
		);
		if (readbackStep.kind !== "value") return stepPending(readbackStep, context, "run");
		const reason = runIdentityReason(readbackStep.value, intent, experimentId, requirement);
		if (reason) return pendingResolution(context, "run", reason);
		const linkStep = await callStore(context, "run", () =>
			this.store.linkRun(intent.evaluationId, readbackStep.value.info.runId),
		);
		if (linkStep.kind === "pending") return { kind: "pending", result: linkStep.result };
		return { kind: "resolved", value: readbackStep.value };
	}

	private async prepareMissingRun(
		context: OperationContext,
		intent: MlflowPublicationIntent,
		experimentId: string,
	): Promise<ResolvedValue<string>> {
		const claimStep = await callStore(context, "run", () => this.store.claimRun(intent.evaluationId));
		if (claimStep.kind === "pending") return { kind: "pending", result: claimStep.result };
		switch (claimStep.value.kind) {
			case "existing":
				return this.prepareExistingRun(context, intent, experimentId, claimStep.value.state);
			case "first_claim":
				break;
		}
		if (claimStep.value.experimentId !== experimentId) throw new MlflowRunPreparationError(409);

		const tags: MlflowKeyValue[] = [
			...experimentTags,
			{ key: "personal_agent_run_content_hash", value: intent.localRunContentHash },
		];
		const createdStep = await callTracking(context, "run", "create", () =>
			context.client.createRun({
				experimentId,
				evaluationId: intent.evaluationId,
				runName: intent.runName,
				startTime: intent.startTime,
				tags,
			}),
		);
		if (createdStep.kind !== "value") return stepPending(createdStep, context, "run");
		const reason = runIdentityReason(createdStep.value, intent, experimentId, { kind: "prepare" });
		if (reason) return pendingResolution(context, "run", reason);

		const readbackStep = await callTracking(context, "run", "read", () =>
			context.client.getRun(createdStep.value.info.runId),
		);
		if (readbackStep.kind !== "value") return stepPending(readbackStep, context, "run");
		const readbackReason = runIdentityReason(readbackStep.value, intent, experimentId, { kind: "prepare" });
		if (readbackReason) return pendingResolution(context, "run", readbackReason);

		const linkStep = await callStore(context, "run", () =>
			this.store.linkRun(intent.evaluationId, readbackStep.value.info.runId),
		);
		if (linkStep.kind === "pending") return { kind: "pending", result: linkStep.result };
		return { kind: "resolved", value: readbackStep.value.info.runId };
	}

	private async prepareExistingRun(
		context: OperationContext,
		intent: MlflowPublicationIntent,
		experimentId: string,
		state: ExistingRunState,
	): Promise<ResolvedValue<string>> {
		switch (state.kind) {
			case "linked": {
				const verified = await this.verifyLinkedRun(context, intent, experimentId, state.remoteRunId, {
					kind: "prepare",
				});
				if (verified.kind === "pending") return verified;
				return { kind: "resolved", value: verified.value.info.runId };
			}
			case "outcome_unknown": {
				const recovered = await this.recoverUnknownRun(context, intent, experimentId, { kind: "prepare" });
				if (recovered.kind === "pending") return recovered;
				return { kind: "resolved", value: recovered.value.info.runId };
			}
		}
	}

	private track<T>(
		input: MlflowRunPreparationInput,
		operation: (context: OperationContext) => Promise<T>,
	): Promise<T> {
		if (this.closing) return Promise.reject(new MlflowRunPreparationError(503));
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
}

function createContext(input: MlflowRunPreparationInput): OperationContext {
	const { evaluationId, baseUrl, signal: callerSignal } = input;
	if (!evaluationIdPattern.test(evaluationId)) throw new MlflowRunPreparationError(400);
	let origin: string;
	try {
		new MlflowTrackingClient(baseUrl, callerSignal);
		origin = new URL(baseUrl).origin;
	} catch {
		throw new MlflowRunPreparationError(400);
	}
	const deadlineSignal = AbortSignal.timeout(deadlineMs);
	const signal = AbortSignal.any([callerSignal, deadlineSignal]);
	return {
		evaluationId,
		callerSignal,
		origin,
		client: new MlflowTrackingClient(baseUrl, signal),
		deadlineSignal,
	};
}

async function callStore<T>(
	context: OperationContext,
	stage: OperationStage,
	operation: () => Promise<T>,
): Promise<Exclude<OperationStep<T>, { kind: "missing" }>> {
	const before = pendingFor(context, stage);
	if (before) return { kind: "pending", result: before };
	let value: T;
	try {
		value = await operation();
	} catch (error) {
		const stopped = pendingFor(context, stage);
		if (stopped) return { kind: "pending", result: stopped };
		if (error instanceof MlflowRunPreparationError) throw error;
		if (error instanceof MlflowPublicationStoreError) throw new MlflowRunPreparationError(error.status);
		throw new MlflowRunPreparationError(500);
	}
	const stopped = pendingFor(context, stage);
	if (stopped) return { kind: "pending", result: stopped };
	return { kind: "value", value };
}

async function callTracking<T>(
	context: OperationContext,
	stage: OperationStage,
	mode: "read" | "create" | "search",
	operation: () => Promise<T>,
): Promise<OperationStep<T>> {
	const before = pendingFor(context, stage);
	if (before) return { kind: "pending", result: before };
	let value: T;
	try {
		value = await operation();
	} catch (error) {
		const stopped = pendingFor(context, stage);
		if (stopped) return { kind: "pending", result: stopped };
		if (error instanceof MlflowTrackingError && error.failure.kind === "invalid_input") {
			throw new MlflowRunPreparationError(500);
		}
		if (mode === "search") return unknownStep(context, stage, "incomplete_search");
		if (mode === "create") return unknownStep(context, stage, "write_unconfirmed");
		if (
			error instanceof MlflowTrackingError &&
			error.failure.kind === "http" &&
			error.failure.status === 404 &&
			error.failure.errorCode === "RESOURCE_DOES_NOT_EXIST"
		) {
			return { kind: "missing" };
		}
		return unknownStep(context, stage, "remote_unavailable");
	}
	const stopped = pendingFor(context, stage);
	if (stopped) return { kind: "pending", result: stopped };
	return { kind: "value", value };
}

function pendingFor(context: OperationContext, stage: OperationStage): MlflowRunPreparationPending | null {
	if (context.callerSignal.aborted) return { kind: "cancelled", evaluationId: context.evaluationId };
	if (context.deadlineSignal.aborted) {
		return {
			kind: "outcome_unknown",
			evaluationId: context.evaluationId,
			stage,
			reason: "deadline",
		};
	}
	return null;
}

function unknownStep<T>(
	context: OperationContext,
	stage: OperationStage,
	reason: MlflowRunPreparationUnknownReason,
): OperationStep<T> {
	return {
		kind: "pending",
		result: {
			kind: "outcome_unknown",
			evaluationId: context.evaluationId,
			stage,
			reason,
		},
	};
}

function pendingResolution<T>(
	context: OperationContext,
	stage: OperationStage,
	reason: MlflowRunPreparationUnknownReason,
): ResolvedValue<T> {
	const stopped = pendingFor(context, stage);
	return { kind: "pending", result: stopped ?? unknownResult(context, stage, reason) };
}

function unknownResult(
	context: OperationContext,
	stage: OperationStage,
	reason: MlflowRunPreparationUnknownReason,
): MlflowRunPreparationPending {
	return {
		kind: "outcome_unknown",
		evaluationId: context.evaluationId,
		stage,
		reason,
	};
}

function stepPending<T>(step: OperationStep<T>, context: OperationContext, stage: OperationStage): ResolvedValue<T> {
	switch (step.kind) {
		case "pending":
			return { kind: "pending", result: step.result };
		case "missing":
			return pendingResolution(context, stage, "remote_missing");
		case "value":
			throw new MlflowRunPreparationError(500);
	}
}

function experimentIdentityReason(
	experiment: MlflowExperiment,
	intent: MlflowPublicationIntent,
): MlflowRunPreparationUnknownReason | null {
	if (
		experiment.name !== intent.experimentName ||
		findTag(experiment.tags, "personal_agent_e2_kind") !== "classification_evaluation" ||
		findTag(experiment.tags, "personal_agent_schema_version") !== "1"
	) {
		return "identity_conflict";
	}
	if (experiment.lifecycleStage !== "active") return "inactive";
	return null;
}

function runIdentityReason(
	run: MlflowRun,
	intent: MlflowPublicationIntent,
	experimentId: string,
	requirement: RunRequirement,
): MlflowRunPreparationUnknownReason | null {
	if (
		run.info.experimentId !== experimentId ||
		run.info.runName !== intent.runName ||
		run.info.startTime !== intent.startTime ||
		findTag(run.tags, "personal_agent_e2_kind") !== "classification_evaluation" ||
		findTag(run.tags, "personal_agent_schema_version") !== "1" ||
		findTag(run.tags, "personal_agent_run_content_hash") !== intent.localRunContentHash ||
		findTag(run.tags, "personal_agent_eval_id") !== intent.evaluationId
	) {
		return "identity_conflict";
	}
	if (run.info.lifecycleStage !== "active") return "inactive";
	if (requirement.kind === "prepare" && (run.info.status !== "RUNNING" || run.info.endTime !== null))
		return "inactive";
	return null;
}

function findTag(tags: readonly MlflowKeyValue[], key: string): string | undefined {
	for (const tag of tags) if (tag.key === key) return tag.value;
	return undefined;
}

function preparationMessage(status: 400 | 404 | 409 | 500 | 503): string {
	switch (status) {
		case 400:
			return "Invalid MLflow preparation input";
		case 404:
			return "MLflow preparation source or intent not found";
		case 409:
			return "MLflow preparation binding conflict";
		case 500:
			return "MLflow preparation storage operation failed";
		case 503:
			return "MLflow preparation service is closing";
	}
}
