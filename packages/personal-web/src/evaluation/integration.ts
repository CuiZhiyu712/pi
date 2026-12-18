// Composes durable E1 evaluation services behind a lifecycle-managed, browser-safe facade.

import { join } from "node:path";
import { type OpikConfig, readOpikConfig } from "../platforms/config.ts";
import { isOpikUuid, normalizeEvaluationTarget } from "../platforms/opik-evaluation.ts";
import type {
	EvaluationConfigurationStatus,
	EvaluationDatasetCatalogEntry,
	EvaluationDatasetVersion,
	EvaluationItemCounts,
	EvaluationRunDetail,
	EvaluationRunSummary,
	EvaluationSnapshotView,
	EvaluationStartRequest,
	StoredEvaluationTaskSet,
} from "./api-types.ts";
import type { EvaluationComparisonSelection } from "./comparison.ts";
import type { EvaluationComparisonReadResult } from "./comparison-service.ts";
import { EvaluationComparisonReadError, EvaluationComparisonReader } from "./comparison-service.ts";
import { listEvaluationCatalog, listEvaluationVersions, loadEvaluationSnapshot } from "./dataset.ts";
import { EvaluationExperimentFinalizer } from "./experiment-finalization.ts";
import { EvaluationExperimentPreparer } from "./experiment-preparation.ts";
import type { EvaluationTaskSetPublicationResult } from "./publication.ts";
import type { EvaluationPublicationConfirmation, EvaluationPublicationPreview } from "./publication-service.ts";
import { EvaluationPublicationService, EvaluationPublicationServiceError } from "./publication-service.ts";
import {
	assertSnapshotBinding,
	EvaluationRecoveryRequiredError,
	EvaluationRunBusyError,
	type EvaluationRunHandle,
	EvaluationRunNotActiveError,
	LocalRunController,
} from "./run-controller.ts";
import { EvaluationRunItemResultPublisher } from "./run-item-results.ts";
import type { EvaluationRunLifecycle } from "./run-lifecycle.ts";
import { type EvaluationRunRead, EvaluationRunStore } from "./run-store.ts";
import type { EvaluationRunner } from "./runner.ts";
import { EvaluationSnapshotStore } from "./snapshot-store.ts";
import { EvaluationTaskSetStore } from "./task-set.ts";
import type {
	EvaluationDatasetSnapshot,
	EvaluationRunItemState,
	EvaluationRunRecord,
	EvaluationRunState,
	EvaluationSampleValidation,
	EvaluationTarget,
} from "./types.ts";

const canonicalRunIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const clientRequestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const lowercaseHashPattern = /^[a-f0-9]{64}$/;

type ConfiguredServices = {
	kind: "configured";
	target: EvaluationTarget;
	projectName: string;
	publication: EvaluationPublicationService;
	comparison: EvaluationComparisonReader;
};

type IntegrationConfiguration = ConfiguredServices | { kind: "disabled" } | { kind: "unavailable"; error: string };

/** Carries a known facade status without exposing internal storage or platform errors. */
export class EvaluationIntegrationError extends Error {
	readonly status: 400 | 404 | 409 | 503;

	constructor(status: 400 | 404 | 409 | 503, message: string) {
		super(message);
		this.name = "EvaluationIntegrationError";
		this.status = status;
	}
}

/** Owns evaluation stores, services, one run controller, and their shared shutdown boundary. */
export class EvaluationIntegration {
	private readonly snapshotStore: EvaluationSnapshotStore;
	private readonly runStore: EvaluationRunStore;
	private readonly taskSetStore: EvaluationTaskSetStore;
	private readonly controller: LocalRunController;
	private readonly operationSignal = new AbortController();
	private readonly inFlight = new Set<Promise<unknown>>();
	private readonly completionObservers = new Set<Promise<void>>();
	private configuration: IntegrationConfiguration;
	private closing = false;
	private settling: Promise<void> | undefined;

	constructor(agentDir: string, runner: EvaluationRunner, config: OpikConfig | null) {
		this.snapshotStore = new EvaluationSnapshotStore(join(agentDir, "snapshots"));
		this.runStore = new EvaluationRunStore(agentDir);
		this.taskSetStore = new EvaluationTaskSetStore(agentDir);
		if (config === null) {
			this.configuration = { kind: "disabled" };
			this.controller = new LocalRunController(this.runStore, this.snapshotStore, runner, { kind: "local" });
			return;
		}
		const target = normalizeEvaluationTarget({ url: config.url, workspace: config.workspace });
		const preparer = new EvaluationExperimentPreparer(agentDir, this.runStore, this.snapshotStore);
		const publisher = new EvaluationRunItemResultPublisher(agentDir, this.runStore, this.snapshotStore);
		const finalizer = new EvaluationExperimentFinalizer(agentDir, this.runStore, this.snapshotStore);
		const lifecycle: EvaluationRunLifecycle = { kind: "opik", target, preparer, publisher, finalizer };
		this.controller = new LocalRunController(this.runStore, this.snapshotStore, runner, lifecycle);
		this.configuration = {
			kind: "configured",
			target,
			projectName: config.projectName,
			publication: new EvaluationPublicationService(agentDir, target, config.projectName),
			comparison: new EvaluationComparisonReader(agentDir, target),
		};
	}

	/** Reads optional server configuration once and returns an unavailable facade on parse failure. */
	static async create(agentDir: string, runner: EvaluationRunner): Promise<EvaluationIntegration> {
		try {
			return new EvaluationIntegration(agentDir, runner, await readOpikConfig(agentDir));
		} catch {
			const integration = new EvaluationIntegration(agentDir, runner, null);
			integration.configuration = { kind: "unavailable", error: "Unable to read Opik configuration" };
			return integration;
		}
	}

	/** Reports server-owned configuration without probing Opik. */
	status(): Promise<EvaluationConfigurationStatus> {
		return this.run(async () => configurationStatus(this.configuration));
	}

	/** Reads the bounded Opik dataset catalog. */
	catalog(): Promise<EvaluationDatasetCatalogEntry[]> {
		return this.run(async () => listEvaluationCatalog(this.requireConfigured().target));
	}

	/** Reads all versions for one explicitly selected dataset. */
	versions(datasetId: string): Promise<EvaluationDatasetVersion[]> {
		return this.run(async () => {
			if (!isOpikUuid(datasetId)) throw integrationError(400, "Evaluation dataset ID is invalid");
			return listEvaluationVersions(this.requireConfigured().target, datasetId);
		});
	}

	/** Reads and persists the complete snapshot for one explicitly selected dataset version. */
	preflight(datasetId: string, versionId: string): Promise<EvaluationSnapshotView> {
		return this.run(async () => {
			if (!isOpikUuid(datasetId) || !isOpikUuid(versionId))
				throw integrationError(400, "Evaluation dataset or version ID is invalid");
			const snapshot = await loadEvaluationSnapshot(
				this.requireConfigured().target,
				datasetId,
				versionId,
				this.snapshotStore,
			);
			return projectSnapshot(snapshot);
		});
	}

	/** Creates or reuses one locally validated manual task set. */
	createTaskSet(input: unknown): Promise<StoredEvaluationTaskSet> {
		return this.run(() => this.taskSetStore.create(input));
	}

	/** Returns the current task-set publication preview for the fixed server destination. */
	previewPublication(taskSetId: string): Promise<EvaluationPublicationPreview> {
		return this.run(async () => {
			assertHashId(taskSetId, "Evaluation task-set ID is invalid");
			return this.requireConfigured().publication.preview(taskSetId);
		});
	}

	/** Publishes only with the confirmation returned for the current task-set destination. */
	publishTaskSet(input: EvaluationPublicationConfirmation): Promise<EvaluationTaskSetPublicationResult> {
		return this.run(async () => {
			assertHashId(input.taskSetId, "Evaluation task-set ID is invalid");
			assertHashId(input.consentId, "Evaluation publication consent ID is invalid");
			return this.requireConfigured().publication.publish(input, this.operationSignal.signal);
		});
	}

	/** Reconciles an explicitly selected local task-set publication. */
	reconcilePublication(taskSetId: string): Promise<EvaluationTaskSetPublicationResult> {
		return this.run(async () => {
			assertHashId(taskSetId, "Evaluation task-set ID is invalid");
			return this.requireConfigured().publication.reconcile(taskSetId, this.operationSignal.signal);
		});
	}

	/** Starts only a ready pending run pinned to the requested snapshot and request identity. */
	start(input: EvaluationStartRequest): Promise<EvaluationRunDetail> {
		return this.run(async () => {
			assertHashId(input.snapshotId, "Evaluation snapshot ID is invalid");
			if (!clientRequestIdPattern.test(input.clientRequestId))
				throw integrationError(400, "Evaluation client request ID must be a canonical lowercase UUIDv4");
			const configuration = this.requireConfigured();
			const snapshot = await this.snapshotStore.read(input.snapshotId);
			if (!snapshot) throw integrationError(404, "Evaluation snapshot was not found");
			assertCurrentTarget(snapshot.target, configuration.target);
			if (this.closing) throw closingError();
			const existing = await this.runStore.read(input.clientRequestId);
			if (this.closing) throw closingError();
			if (existing.kind !== "missing" && existing.record.snapshotId !== snapshot.snapshotId)
				throw integrationError(409, "Evaluation request ID is already bound to another snapshot");
			const requested = await this.controller.createForRequest(snapshot.snapshotId, input.clientRequestId);
			if (requested.kind === "missing") throw integrationError(404, "Evaluation run was not found");
			assertSnapshotBinding(requested.record, snapshot);
			if (!sameTarget(requested.record.target, configuration.target))
				throw integrationError(409, "Evaluation run target does not match the configured Opik target");
			if (requested.kind === "recovery_required") return detailFor(requested.record, snapshot, "recovery_required");
			if (requested.record.state.kind !== "pending") return detailFor(requested.record, snapshot, "ready");
			if (this.closing) throw closingError();
			await this.observeStarted(this.controller.start(requested.record.runId));
			return this.readDetail(requested.record.runId);
		});
	}

	/** Lists local run summaries in the controller's durable creation order. */
	list(): Promise<EvaluationRunSummary[]> {
		return this.run(async () => {
			const entries = await this.controller.list();
			const summaries: EvaluationRunSummary[] = [];
			for (const entry of entries) {
				if (entry.kind === "missing") continue;
				summaries.push(projectSummary(entry.record, entry.kind));
			}
			return summaries;
		});
	}

	/** Reads one run and its matching snapshot without returning lease or raw dataset data. */
	get(runId: string): Promise<EvaluationRunDetail> {
		return this.run(async () => {
			assertRunId(runId);
			return this.readDetail(runId);
		});
	}

	/** Cancels only a run actively owned by this controller. */
	cancel(runId: string): Promise<EvaluationRunDetail> {
		return this.run(async () => {
			assertRunId(runId);
			const inspection = await this.controller.get(runId);
			if (inspection.kind === "missing") throw integrationError(404, "Evaluation run was not found");
			await this.controller.cancel(runId);
			return this.readDetail(runId);
		});
	}

	/** Resumes or reconciles a ready non-completed run with its original deadline. */
	resume(runId: string): Promise<EvaluationRunDetail> {
		return this.run(async () => {
			assertRunId(runId);
			const configuration = this.requireConfigured();
			const inspected = await this.readActionRun(runId, configuration.target);
			if (inspected.kind === "missing") throw integrationError(404, "Evaluation run was not found");
			if (inspected.kind === "recovery_required") throw recoveryError();
			const record = inspected.record;
			if (record.state.kind === "pending") throw integrationError(409, "A pending evaluation run must be started");
			if (record.state.kind === "completed")
				throw integrationError(409, "A completed evaluation run cannot be resumed");
			if (record.deadlineAt === null) throw integrationError(409, "Evaluation run has no original deadline");
			if (this.closing) throw closingError();
			await this.observeStarted(this.controller.resume(runId));
			return this.readDetail(runId);
		});
	}

	/** Explicitly finalizes an eligible ready run without rerunning samples. */
	finalize(runId: string): Promise<EvaluationRunDetail> {
		return this.run(async () => {
			assertRunId(runId);
			const configuration = this.requireConfigured();
			const inspected = await this.readActionRun(runId, configuration.target);
			if (inspected.kind === "missing") throw integrationError(404, "Evaluation run was not found");
			if (inspected.kind === "recovery_required") throw recoveryError();
			const record = inspected.record;
			if (record.state.kind === "pending")
				throw integrationError(409, "A pending evaluation run cannot be finalized");
			if (record.deadlineAt === null) throw integrationError(409, "Evaluation run has no original deadline");
			if (record.items.some((item) => item.state.kind === "pending" || item.state.kind === "running"))
				throw integrationError(409, "Evaluation run has pending or running items");
			if (this.closing) throw closingError();
			await this.observeStarted(this.controller.finalize(runId));
			return this.readDetail(runId);
		});
	}

	/** Reads a bounded comparison for explicitly selected runs that are not pending or running. */
	compare(selection: EvaluationComparisonSelection): Promise<EvaluationComparisonReadResult> {
		return this.run(() => this.requireConfigured().comparison.compare(selection, this.operationSignal.signal));
	}

	/** Stops new work, cancels the active run, and drains accepted finite reads and completion observers. */
	settle(): Promise<void> {
		if (this.settling) return this.settling;
		this.closing = true;
		this.operationSignal.abort();
		const controllerSettlement = this.controller.settle();
		this.settling = this.drain(controllerSettlement);
		return this.settling;
	}

	private run<T>(operation: () => Promise<T>): Promise<T> {
		if (this.closing) return Promise.reject(closingError());
		const promise = Promise.resolve()
			.then(operation)
			.catch((error: unknown) => {
				throw this.mapError(error);
			});
		this.inFlight.add(promise);
		void promise.finally(() => this.inFlight.delete(promise)).catch(() => undefined);
		return promise;
	}

	private async readDetail(runId: string): Promise<EvaluationRunDetail> {
		const inspection = await this.controller.get(runId);
		if (inspection.kind === "missing") throw integrationError(404, "Evaluation run was not found");
		const snapshot = await this.snapshotStore.read(inspection.record.snapshotId);
		if (!snapshot) throw new Error("Evaluation run snapshot is unavailable");
		assertSnapshotBinding(inspection.record, snapshot);
		return detailFor(inspection.record, snapshot, inspection.kind);
	}

	private async readActionRun(runId: string, target: EvaluationTarget): Promise<EvaluationRunRead> {
		const inspection = await this.controller.get(runId);
		if (inspection.kind === "missing") return inspection;
		const snapshot = await this.snapshotStore.read(inspection.record.snapshotId);
		if (!snapshot) throw new Error("Evaluation run snapshot is unavailable");
		assertSnapshotBinding(inspection.record, snapshot);
		assertCurrentTarget(inspection.record.target, target);
		assertCurrentTarget(snapshot.target, target);
		return inspection;
	}

	private requireConfigured(): ConfiguredServices {
		if (this.configuration.kind === "configured") return this.configuration;
		if (this.configuration.kind === "unavailable") throw integrationError(503, this.configuration.error);
		throw integrationError(503, "Opik evaluation is disabled");
	}

	private async observeStarted(started: Promise<EvaluationRunHandle>): Promise<EvaluationRunHandle> {
		const handle = await started;
		const observed = handle.completion.then(
			() => undefined,
			() => undefined,
		);
		this.completionObservers.add(observed);
		void observed.finally(() => this.completionObservers.delete(observed)).catch(() => undefined);
		return handle;
	}

	private async drain(controllerSettlement: Promise<void>): Promise<void> {
		let failure: { error: unknown } | undefined;
		try {
			await controllerSettlement;
		} catch (error) {
			failure = { error };
		}
		while (this.inFlight.size > 0 || this.completionObservers.size > 0) {
			await Promise.allSettled([...this.inFlight, ...this.completionObservers]);
		}
		if (failure) throw this.mapError(failure.error);
	}

	private mapError(error: unknown): unknown {
		if (error instanceof EvaluationIntegrationError) return error;
		if (error instanceof EvaluationRunBusyError) return integrationError(409, "Another evaluation run is active");
		if (error instanceof EvaluationRunNotActiveError) return integrationError(409, "Evaluation run is not active");
		if (error instanceof EvaluationRecoveryRequiredError) return recoveryError();
		if (error instanceof EvaluationPublicationServiceError) return integrationError(error.status, error.message);
		if (error instanceof EvaluationComparisonReadError)
			return integrationError(
				409,
				error.code === "recovery_required"
					? "Evaluation run requires recovery"
					: "Evaluation comparison is not ready",
			);
		return error;
	}
}

function configurationStatus(configuration: IntegrationConfiguration): EvaluationConfigurationStatus {
	switch (configuration.kind) {
		case "configured":
			return {
				kind: "configured",
				target: { url: configuration.target.url, workspace: configuration.target.workspace },
				publicationProjectName: configuration.projectName,
			};
		case "disabled":
			return { kind: "disabled" };
		case "unavailable":
			return { kind: "unavailable", error: configuration.error };
	}
}

function projectSnapshot(snapshot: EvaluationDatasetSnapshot): EvaluationSnapshotView {
	return {
		schemaVersion: 1,
		snapshotId: snapshot.snapshotId,
		contentHash: snapshot.contentHash,
		target: { url: snapshot.target.url, workspace: snapshot.target.workspace },
		datasetId: snapshot.datasetId,
		datasetName: snapshot.datasetName,
		projectId: snapshot.projectId,
		projectName: snapshot.projectName,
		versionId: snapshot.versionId,
		versionHash: snapshot.versionHash,
		itemsTotal: snapshot.itemsTotal,
		items: snapshot.items.map((item) => ({ sampleId: item.id, validation: projectValidation(item.validation) })),
	};
}

function projectSummary(record: EvaluationRunRecord, kind: EvaluationRunSummary["kind"]): EvaluationRunSummary {
	return {
		kind,
		runId: record.runId,
		snapshotId: record.snapshotId,
		contentHash: record.contentHash,
		target: { url: record.target.url, workspace: record.target.workspace },
		datasetId: record.datasetId,
		datasetName: record.datasetName,
		projectId: record.projectId,
		projectName: record.projectName,
		versionId: record.versionId,
		versionHash: record.versionHash,
		runner: { kind: record.runner.kind, version: record.runner.version },
		evaluator: { kind: record.evaluator.kind, version: record.evaluator.version },
		createdAt: record.createdAt,
		deadlineAt: record.deadlineAt,
		state: projectRunState(record.state),
		counts: countItems(record.items.map((item) => item.state)),
		accuracy: accuracy(record.items.map((item) => item.state)),
	};
}

function detailFor(
	record: EvaluationRunRecord,
	snapshot: EvaluationDatasetSnapshot,
	kind: EvaluationRunSummary["kind"],
): EvaluationRunDetail {
	assertSnapshotBinding(record, snapshot);
	return {
		summary: projectSummary(record, kind),
		items: record.items.map((item, index) => {
			const snapshotItem = snapshot.items[index];
			if (!snapshotItem) throw new Error("Evaluation run snapshot item is unavailable");
			return {
				sampleId: item.sampleId,
				validation: projectValidation(snapshotItem.validation),
				state: projectItemState(item.state),
			};
		}),
	};
}

function countItems(states: readonly EvaluationRunItemState[]): EvaluationItemCounts {
	const counts: EvaluationItemCounts = {
		pending: 0,
		running: 0,
		scored: 0,
		task_failed: 0,
		infrastructure_failed: 0,
		cancelled: 0,
		interrupted: 0,
	};
	for (const state of states) {
		switch (state.kind) {
			case "pending":
				counts.pending++;
				break;
			case "running":
				counts.running++;
				break;
			case "scored":
				counts.scored++;
				break;
			case "task_failed":
				counts.task_failed++;
				break;
			case "infrastructure_failed":
				counts.infrastructure_failed++;
				break;
			case "cancelled":
				counts.cancelled++;
				break;
			case "interrupted":
				counts.interrupted++;
				break;
			default: {
				const exhaustive: never = state;
				throw new Error(`Unexpected evaluation item state: ${exhaustive}`);
			}
		}
	}
	return counts;
}

function accuracy(states: readonly EvaluationRunItemState[]): number | null {
	let scored = 0;
	let correct = 0;
	for (const state of states) {
		if (state.kind !== "scored") continue;
		scored++;
		correct += state.score;
	}
	return scored === 0 ? null : correct / scored;
}

function projectValidation(validation: EvaluationSampleValidation): EvaluationSampleValidation {
	switch (validation.kind) {
		case "valid":
			return { kind: "valid", input: validation.input, expectedOutput: validation.expectedOutput };
		case "invalid_input":
			if (validation.reason === "field_too_large")
				return { kind: "invalid_input", reason: validation.reason, field: validation.field };
			return { kind: "invalid_input", reason: validation.reason };
	}
}

function projectRunState(state: EvaluationRunState): EvaluationRunState {
	switch (state.kind) {
		case "pending":
		case "running":
		case "completed":
		case "cancelled":
			return { kind: state.kind };
		case "failed":
			return { kind: "failed", code: state.code };
		case "interrupted":
			return { kind: "interrupted", reason: state.reason };
	}
}

function projectItemState(state: EvaluationRunItemState): EvaluationRunItemState {
	switch (state.kind) {
		case "pending":
			return { kind: "pending" };
		case "running":
			return { kind: "running", startedAt: state.startedAt };
		case "scored":
			return {
				kind: "scored",
				output: state.output,
				score: state.score,
				durationMs: state.durationMs,
				...(state.startedAt === undefined ? {} : { startedAt: state.startedAt }),
			};
		case "task_failed":
			return {
				kind: "task_failed",
				code: state.code,
				...(state.durationMs === undefined ? {} : { durationMs: state.durationMs }),
				...(state.startedAt === undefined ? {} : { startedAt: state.startedAt }),
			};
		case "infrastructure_failed":
			return {
				kind: "infrastructure_failed",
				code: state.code,
				...(state.durationMs === undefined ? {} : { durationMs: state.durationMs }),
				...(state.startedAt === undefined ? {} : { startedAt: state.startedAt }),
			};
		case "cancelled":
			return {
				kind: "cancelled",
				...(state.durationMs === undefined ? {} : { durationMs: state.durationMs }),
				...(state.startedAt === undefined ? {} : { startedAt: state.startedAt }),
			};
		case "interrupted":
			return {
				kind: "interrupted",
				reason: state.reason,
				...(state.durationMs === undefined ? {} : { durationMs: state.durationMs }),
				...(state.startedAt === undefined ? {} : { startedAt: state.startedAt }),
			};
	}
}

function assertRunId(runId: string): void {
	if (!canonicalRunIdPattern.test(runId)) throw integrationError(400, "Evaluation run ID is invalid");
}

function assertHashId(value: string, message: string): void {
	if (!lowercaseHashPattern.test(value)) throw integrationError(400, message);
}

function assertCurrentTarget(actual: EvaluationTarget, expected: EvaluationTarget): void {
	if (!sameTarget(actual, expected))
		throw integrationError(409, "Evaluation run target does not match the configured Opik target");
}

function sameTarget(left: EvaluationTarget, right: EvaluationTarget): boolean {
	return left.url === right.url && left.workspace === right.workspace;
}

function integrationError(status: 400 | 404 | 409 | 503, message: string): EvaluationIntegrationError {
	return new EvaluationIntegrationError(status, message);
}

function closingError(): EvaluationIntegrationError {
	return integrationError(503, "Evaluation integration is closing");
}

function recoveryError(): EvaluationIntegrationError {
	return integrationError(409, "Evaluation run requires manual recovery after closing every workbench");
}
