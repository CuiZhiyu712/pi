/// <reference lib="dom" />
// Owns the independent E1 evaluation browser controller and safe dialog DOM.

import type {
	EvaluationConfigurationStatus,
	EvaluationDatasetCatalogEntry,
	EvaluationDatasetVersion,
	EvaluationRunDetail,
	EvaluationRunSummary,
	EvaluationSnapshotView,
	StoredEvaluationTaskSet,
} from "./evaluation/api-types.ts";
import type { EvaluationComparisonSelection } from "./evaluation/comparison.ts";
import type { EvaluationComparisonReadResult } from "./evaluation/comparison-service.ts";
import type { EvaluationTaskSetPublicationResult } from "./evaluation/publication.ts";
import type { EvaluationPublicationPreview } from "./evaluation/publication-service.ts";
import type { EvaluationTarget } from "./evaluation/types.ts";
import { renderButtonListPreservingFocus } from "./ml-client.ts";

const pendingStartKey = "personal-agent:evaluation:pending-start:v1";
const taskSetLimitBytes = 8 * 1024 * 1024;
const taskSetFieldLimitBytes = 8 * 1024;
const taskSetSampleLimit = 200;
const evaluationItemLimit = 200;
const runPollIntervalMs = 2_000;
const hashPattern = /^[a-f0-9]{64}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const uuidV4Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Stores the minimal current-tab identity needed to recover one uncertain start. */
export interface EvaluationStartStorage {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
}

/** Binds a retryable start to one immutable snapshot and one UUIDv4 request ID. */
export interface EvaluationPendingStart {
	schemaVersion: 1;
	snapshotId: string;
	clientRequestId: string;
}

export interface EvaluationDraftSample {
	sampleId: string;
	input: string;
	expectedOutput: string | undefined;
}

type EvaluationOperation =
	| { kind: "idle" }
	| { kind: "refreshing" }
	| { kind: "loading_versions"; datasetId: string }
	| { kind: "preflighting" }
	| { kind: "saving_task_set" }
	| { kind: "previewing_publication" }
	| { kind: "publishing" }
	| { kind: "reconciling_publication" }
	| { kind: "starting"; requestId: string }
	| { kind: "restoring_start"; requestId: string }
	| { kind: "loading_run"; runId: string }
	| { kind: "cancelling_run"; runId: string }
	| { kind: "resuming_run"; runId: string }
	| { kind: "finalizing_run"; runId: string }
	| { kind: "comparing" };

interface EvaluationPanelState {
	configuration: EvaluationConfigurationStatus | undefined;
	catalog: EvaluationDatasetCatalogEntry[];
	catalogLoaded: boolean;
	versions: EvaluationDatasetVersion[];
	selectedDatasetId: string | undefined;
	selectedVersionId: string | undefined;
	snapshot: EvaluationSnapshotView | undefined;
	draftName: string;
	draftSamples: EvaluationDraftSample[];
	taskSet: StoredEvaluationTaskSet | undefined;
	publicationPreview: EvaluationPublicationPreview | undefined;
	publicationResult: EvaluationTaskSetPublicationResult | undefined;
	publicationResultTaskSetId: string | undefined;
	publicationResponseUnknown: boolean;
	summaries: EvaluationRunSummary[];
	runsLoaded: boolean;
	selectedRunId: string | undefined;
	detail: EvaluationRunDetail | undefined;
	comparisonSelection: EvaluationComparisonSelection | undefined;
	comparisonResult: EvaluationComparisonReadResult | undefined;
	pendingStart: EvaluationPendingStart | undefined;
	pendingStartProblem: "invalid_record" | "storage_unavailable" | undefined;
	pendingStartChecked: boolean;
	operation: EvaluationOperation;
	error: string;
}

type DraftField = "sampleId" | "input" | "expectedOutput";
type RunAction = { kind: "cancel" } | { kind: "resume" } | { kind: "finalize" };

/** Controls fixed-version E1 requests without reading chat, SSE, or ML state. */
export class EvaluationPanelController {
	readonly state: EvaluationPanelState = {
		configuration: undefined,
		catalog: [],
		catalogLoaded: false,
		versions: [],
		selectedDatasetId: undefined,
		selectedVersionId: undefined,
		snapshot: undefined,
		draftName: "",
		draftSamples: [{ sampleId: "", input: "", expectedOutput: undefined }],
		taskSet: undefined,
		publicationPreview: undefined,
		publicationResult: undefined,
		publicationResultTaskSetId: undefined,
		publicationResponseUnknown: false,
		summaries: [],
		runsLoaded: false,
		selectedRunId: undefined,
		detail: undefined,
		comparisonSelection: undefined,
		comparisonResult: undefined,
		pendingStart: undefined,
		pendingStartProblem: undefined,
		pendingStartChecked: false,
		operation: { kind: "idle" },
		error: "",
	};
	private readonly onChange: () => void;
	private readonly storage: EvaluationStartStorage;
	private readonly transport: typeof fetch;
	private generation = 0;
	private readController: AbortController | undefined;
	private pollTimer: ReturnType<typeof setTimeout> | undefined;
	private opened = false;
	private disposed = false;

	constructor(changed: () => void, storage: EvaluationStartStorage, transport: typeof fetch = fetch) {
		this.onChange = changed;
		this.storage = storage;
		this.transport = transport;
		this.readPendingStart();
	}

	get canPreflight(): boolean {
		return (
			this.state.operation.kind === "idle" &&
			this.state.configuration?.kind === "configured" &&
			this.state.catalogLoaded &&
			this.state.selectedDatasetId !== undefined &&
			this.state.selectedVersionId !== undefined
		);
	}

	get canStart(): boolean {
		return (
			this.state.operation.kind === "idle" &&
			this.state.configuration?.kind === "configured" &&
			this.state.snapshot !== undefined &&
			sameTarget(this.state.snapshot.target, this.state.configuration.target) &&
			this.state.pendingStart === undefined &&
			this.state.pendingStartProblem === undefined
		);
	}

	get canSaveTaskSet(): boolean {
		return this.canEditDraft && validateDraft(this.state.draftName, this.state.draftSamples) === undefined;
	}

	get canEditDraft(): boolean {
		return (
			this.state.operation.kind === "idle" &&
			!this.state.publicationResponseUnknown &&
			this.state.publicationResult?.kind !== "outcome_unknown"
		);
	}

	get canPreviewPublication(): boolean {
		return (
			this.state.operation.kind === "idle" &&
			this.state.configuration?.kind === "configured" &&
			this.state.taskSet !== undefined &&
			!this.state.publicationResponseUnknown &&
			this.state.publicationResult?.kind !== "outcome_unknown"
		);
	}

	get canPublish(): boolean {
		const preview = this.state.publicationPreview;
		const configuration = this.state.configuration;
		return (
			this.state.operation.kind === "idle" &&
			this.state.publicationResult === undefined &&
			!this.state.publicationResponseUnknown &&
			preview !== undefined &&
			this.state.taskSet !== undefined &&
			configuration?.kind === "configured" &&
			preview.taskSet.taskSetId === this.state.taskSet.taskSetId &&
			sameStoredTaskSet(preview.taskSet, this.state.taskSet) &&
			sameTarget(preview.target, configuration.target) &&
			preview.projectName === configuration.publicationProjectName
		);
	}

	get canCancel(): boolean {
		const detail = this.state.detail;
		return (
			this.state.operation.kind === "idle" &&
			detail?.summary.kind === "ready" &&
			(detail.summary.state.kind === "pending" || detail.summary.state.kind === "running")
		);
	}

	get canResume(): boolean {
		const detail = this.state.detail;
		return (
			this.state.operation.kind === "idle" &&
			this.state.configuration?.kind === "configured" &&
			detail?.summary.kind === "ready" &&
			sameTarget(detail.summary.target, this.state.configuration.target) &&
			detail.summary.state.kind !== "pending" &&
			detail.summary.state.kind !== "completed" &&
			detail.summary.deadlineAt !== null
		);
	}

	get canFinalize(): boolean {
		const detail = this.state.detail;
		return (
			this.state.operation.kind === "idle" &&
			this.state.configuration?.kind === "configured" &&
			detail?.summary.kind === "ready" &&
			sameTarget(detail.summary.target, this.state.configuration.target) &&
			detail.summary.state.kind !== "pending" &&
			detail.summary.deadlineAt !== null &&
			detail.items.every((item) => item.state.kind !== "pending" && item.state.kind !== "running")
		);
	}

	get canCompare(): boolean {
		const selection = this.state.comparisonSelection;
		if (this.state.operation.kind !== "idle" || this.state.configuration?.kind !== "configured" || !selection)
			return false;
		if (selection.kind === "single") return this.canCompareRun(selection.runId);
		const left = this.findSummary(selection.leftRunId);
		const right = this.findSummary(selection.rightRunId);
		return (
			selection.leftRunId !== selection.rightRunId &&
			left !== undefined &&
			right !== undefined &&
			left.snapshotId === right.snapshotId &&
			left.contentHash === right.contentHash &&
			this.canCompareRun(left.runId) &&
			this.canCompareRun(right.runId)
		);
	}

	/** Activates the page and reads configuration, catalog, local history, and any pending start. */
	open(): void {
		if (this.disposed) return;
		this.opened = true;
		void this.refresh();
	}

	/** Deactivates only this controller's reads and timer; it never sends a server cancel. */
	close(): void {
		this.opened = false;
		this.generation++;
		this.readController?.abort();
		this.readController = undefined;
		this.stopPolling();
		if (isReadOperation(this.state.operation)) this.state.operation = { kind: "idle" };
	}

	/** Permanently releases this controller's reads, timer, and panel callbacks. */
	dispose(): void {
		this.close();
		this.disposed = true;
	}

	/** Refreshes status and history independently so a catalog failure cannot hide local runs. */
	async refresh(): Promise<void> {
		if (this.disposed || this.state.operation.kind !== "idle") return;
		const { generation, signal } = this.beginRead();
		const selectedRunId = this.state.selectedRunId;
		this.state.operation = { kind: "refreshing" };
		this.state.error = "";
		this.changed();
		const [configurationResult, catalogResult, summariesResult, detailResult] = await Promise.allSettled([
			this.request("/api/evaluations/status", "GET", undefined, signal).then(parseConfiguration),
			this.request("/api/evaluations/catalog", "GET", undefined, signal).then(parseCatalog),
			this.request("/api/evaluations/runs", "GET", undefined, signal).then(parseSummaries),
			selectedRunId
				? this.request(`/api/evaluations/runs/${encodeURIComponent(selectedRunId)}`, "GET", undefined, signal).then(
						parseRunDetail,
					)
				: Promise.resolve(undefined),
		]);
		if (generation !== this.generation) return;

		const errors: string[] = [];
		if (configurationResult.status === "fulfilled") this.acceptConfiguration(configurationResult.value);
		else {
			const error = safeError(configurationResult.reason);
			this.acceptConfiguration({ kind: "unavailable", error });
			errors.push(error);
		}
		if (catalogResult.status === "fulfilled") {
			this.state.catalog = catalogResult.value;
			this.state.catalogLoaded = true;
		} else {
			this.state.catalogLoaded = false;
			errors.push(safeError(catalogResult.reason));
		}
		if (summariesResult.status === "fulfilled") {
			this.state.summaries = summariesResult.value;
			this.state.runsLoaded = true;
		} else errors.push(safeError(summariesResult.reason));
		if (detailResult.status === "fulfilled" && detailResult.value) {
			const listedSummary =
				summariesResult.status === "fulfilled"
					? summariesResult.value.find((summary) => summary.runId === selectedRunId)
					: undefined;
			if (
				detailResult.value.summary.runId === selectedRunId &&
				(!listedSummary || listedSummary.snapshotId === detailResult.value.summary.snapshotId)
			)
				this.acceptDetail(detailResult.value);
		} else if (detailResult.status === "rejected") errors.push(safeError(detailResult.reason));
		this.state.error = errors.join(" ");
		this.state.operation = { kind: "idle" };
		this.changed();

		if (this.state.pendingStart && generation === this.generation)
			await this.restorePendingStartFor(generation, signal);
		if (this.state.selectedRunId) this.schedulePolling(this.state.selectedRunId);
	}

	/** Selects one catalog dataset, clears stale state, and reads its explicit versions. */
	async selectDataset(datasetId: string): Promise<void> {
		const selected = this.state.catalog.find((entry) => entry.id === datasetId);
		if (
			!this.state.catalogLoaded ||
			!selected ||
			(this.state.operation.kind !== "idle" && this.state.operation.kind !== "loading_versions")
		)
			return;
		const { generation, signal } = this.beginRead();
		this.state.selectedDatasetId = selected.id;
		this.state.selectedVersionId = undefined;
		this.state.versions = [];
		this.state.snapshot = undefined;
		this.clearComparison();
		this.invalidatePublication();
		this.state.operation = { kind: "loading_versions", datasetId: selected.id };
		this.state.error = "";
		this.changed();
		try {
			const versions = parseVersions(
				await this.request(
					`/api/evaluations/versions?datasetId=${encodeURIComponent(selected.id)}`,
					"GET",
					undefined,
					signal,
				),
			);
			if (generation !== this.generation || this.state.selectedDatasetId !== selected.id) return;
			if (versions.some((entry) => entry.datasetId !== selected.id)) throw invalidResponse();
			this.state.versions = versions;
		} catch (error) {
			if (generation === this.generation) this.state.error = safeError(error);
		} finally {
			if (generation === this.generation) {
				this.state.operation = { kind: "idle" };
				this.changed();
			}
		}
	}

	/** Selects a version without choosing latest or fetching a snapshot implicitly. */
	selectVersion(versionId: string): void {
		if (!this.state.catalogLoaded || this.state.operation.kind !== "idle") return;
		if (!this.state.versions.some((entry) => entry.id === versionId)) return;
		this.state.selectedVersionId = versionId;
		this.state.snapshot = undefined;
		this.clearComparison();
		this.changed();
	}

	/** Fetches and pins the selected dataset version only after an explicit user action. */
	async preflight(): Promise<void> {
		if (!this.canPreflight || !this.state.selectedDatasetId || !this.state.selectedVersionId) return;
		const datasetId = this.state.selectedDatasetId;
		const versionId = this.state.selectedVersionId;
		const { generation, signal } = this.beginRead();
		this.state.operation = { kind: "preflighting" };
		this.state.error = "";
		this.changed();
		try {
			const snapshot = parseSnapshot(
				await this.request("/api/evaluations/preflight", "POST", { datasetId, versionId }, signal),
			);
			if (generation !== this.generation) return;
			const configuration = this.state.configuration;
			if (
				snapshot.datasetId !== datasetId ||
				snapshot.versionId !== versionId ||
				configuration?.kind !== "configured" ||
				!sameTarget(snapshot.target, configuration.target)
			)
				throw invalidResponse();
			this.state.snapshot = snapshot;
			this.clearComparison();
		} catch (error) {
			if (generation === this.generation) this.state.error = safeError(error);
		} finally {
			if (generation === this.generation) {
				this.state.operation = { kind: "idle" };
				this.changed();
			}
		}
	}

	/** Updates the manually authored name and retires any preview tied to old content. */
	setDraftName(name: string): void {
		if (!this.canEditDraft) return;
		if (this.state.draftName === name) return;
		this.state.draftName = name;
		this.invalidateTaskSetConsent();
	}

	/** Updates one manual sample; undefined means expected output was never supplied. */
	setDraftSample(index: number, field: DraftField, value: string): void {
		if (!this.canEditDraft) return;
		const sample = this.state.draftSamples[index];
		if (!sample) return;
		if (field === "sampleId") {
			if (sample.sampleId === value) return;
			this.state.draftSamples[index] = { ...sample, sampleId: value };
		} else if (field === "input") {
			if (sample.input === value) return;
			this.state.draftSamples[index] = { ...sample, input: value };
		} else {
			const expectedOutput = value === "" ? undefined : value;
			if (sample.expectedOutput === expectedOutput) return;
			this.state.draftSamples[index] = { ...sample, expectedOutput };
		}
		this.invalidateTaskSetConsent();
	}

	/** Marks one sample's expected output as intentionally empty. */
	markDraftExpectedOutputEmpty(index: number): void {
		if (!this.canEditDraft) return;
		const sample = this.state.draftSamples[index];
		if (!sample || sample.expectedOutput === "") return;
		this.state.draftSamples[index] = { ...sample, expectedOutput: "" };
		this.invalidateTaskSetConsent();
	}

	/** Adds one blank manual sample whose expected output is deliberately unset. */
	addDraftSample(): void {
		if (!this.canEditDraft) return;
		if (this.state.draftSamples.length >= taskSetSampleLimit) return;
		this.state.draftSamples.push({ sampleId: "", input: "", expectedOutput: undefined });
		this.invalidateTaskSetConsent();
	}

	/** Removes one manual sample and retires any preview tied to old content. */
	removeDraftSample(index: number): void {
		if (!this.canEditDraft) return;
		if (this.state.draftSamples.length <= 1 || !this.state.draftSamples[index]) return;
		this.state.draftSamples.splice(index, 1);
		this.invalidateTaskSetConsent();
	}

	/** Saves only user-authored task-set fields; no agent result becomes expected output. */
	async saveTaskSet(): Promise<void> {
		if (!this.canSaveTaskSet) {
			this.state.error = validateDraft(this.state.draftName, this.state.draftSamples) ?? "当前不能保存任务集。";
			this.changed();
			return;
		}
		const taskSet = {
			schemaVersion: 1 as const,
			name: this.state.draftName,
			samples: this.state.draftSamples.map((sample) => ({
				sampleId: sample.sampleId,
				input: sample.input,
				expectedOutput: sample.expectedOutput!,
			})),
		};
		this.state.operation = { kind: "saving_task_set" };
		this.state.error = "";
		this.changed();
		try {
			const stored = parseStoredTaskSet(await this.request("/api/evaluations/task-sets", "POST", taskSet));
			if (stored.name !== taskSet.name || !sameTaskSetSamples(stored.samples, taskSet.samples))
				throw invalidResponse();
			this.state.taskSet = stored;
			this.state.publicationPreview = undefined;
			this.state.publicationResult = undefined;
			this.state.publicationResultTaskSetId = undefined;
			this.state.publicationResponseUnknown = false;
		} catch (error) {
			this.state.error = safeError(error);
		} finally {
			this.state.operation = { kind: "idle" };
			this.changed();
			this.refreshIfOpen();
		}
	}

	/** Requests a server preview bound to the current saved task set and target. */
	async previewPublication(): Promise<void> {
		if (!this.canPreviewPublication || !this.state.taskSet) return;
		const taskSetId = this.state.taskSet.taskSetId;
		const configuration = this.state.configuration;
		if (configuration?.kind !== "configured") return;
		this.state.publicationPreview = undefined;
		this.state.operation = { kind: "previewing_publication" };
		this.state.error = "";
		this.changed();
		try {
			const preview = parsePublicationPreview(
				await this.request("/api/evaluations/task-sets/preview", "POST", { taskSetId }),
			);
			if (
				preview.taskSet.taskSetId !== taskSetId ||
				!this.state.taskSet ||
				!sameStoredTaskSet(preview.taskSet, this.state.taskSet) ||
				!sameTarget(preview.target, configuration.target) ||
				preview.projectName !== configuration.publicationProjectName
			)
				throw invalidResponse();
			this.state.publicationPreview = preview;
			if (
				this.state.publicationResult?.kind === "awaiting_explicit_publish" &&
				this.state.publicationResultTaskSetId === taskSetId
			) {
				this.state.publicationResult = undefined;
				this.state.publicationResultTaskSetId = undefined;
			}
		} catch (error) {
			this.state.error = safeError(error);
		} finally {
			this.state.operation = { kind: "idle" };
			this.changed();
			this.refreshIfOpen();
		}
	}

	/** Publishes only the two IDs from the still-current server preview. */
	async publish(): Promise<void> {
		if (!this.canPublish || !this.state.publicationPreview) return;
		const confirmation = {
			taskSetId: this.state.publicationPreview.taskSet.taskSetId,
			consentId: this.state.publicationPreview.consentId,
		};
		this.state.operation = { kind: "publishing" };
		this.state.error = "";
		this.changed();
		try {
			this.state.publicationResult = parsePublicationResult(
				await this.request("/api/evaluations/task-sets/publish", "POST", confirmation),
			);
			this.state.publicationResultTaskSetId = confirmation.taskSetId;
			this.state.publicationResponseUnknown = false;
			this.state.publicationPreview = undefined;
		} catch (error) {
			this.state.error = safeError(error);
			if (!(error instanceof EvaluationClientError) || error.status === undefined || error.status >= 500) {
				this.state.publicationResponseUnknown = true;
				this.state.publicationResultTaskSetId = confirmation.taskSetId;
				this.state.publicationPreview = undefined;
			}
		} finally {
			this.state.operation = { kind: "idle" };
			this.changed();
			this.refreshIfOpen();
		}
	}

	/** Reconciles a publication as a separate explicit read/recovery action. */
	async reconcilePublication(): Promise<void> {
		if (
			this.state.operation.kind !== "idle" ||
			!this.state.taskSet ||
			this.state.configuration?.kind !== "configured"
		)
			return;
		const taskSetId = this.state.taskSet.taskSetId;
		this.state.operation = { kind: "reconciling_publication" };
		this.state.error = "";
		this.changed();
		try {
			this.state.publicationResult = parsePublicationResult(
				await this.request("/api/evaluations/task-sets/reconcile", "POST", { taskSetId }),
			);
			this.state.publicationResultTaskSetId = taskSetId;
			this.state.publicationResponseUnknown = false;
			this.state.publicationPreview = undefined;
		} catch (error) {
			this.state.error = safeError(error);
		} finally {
			this.state.operation = { kind: "idle" };
			this.changed();
			this.refreshIfOpen();
		}
	}

	/** Persists a new request identity before sending the first run POST. */
	async start(): Promise<void> {
		if (!this.canStart || !this.state.snapshot) return;
		let pending: EvaluationPendingStart;
		try {
			pending = {
				schemaVersion: 1,
				snapshotId: this.state.snapshot.snapshotId,
				clientRequestId: globalThis.crypto.randomUUID().toLowerCase(),
			};
			this.storage.setItem(pendingStartKey, JSON.stringify(pending));
		} catch {
			this.state.pendingStartProblem = "storage_unavailable";
			this.state.error = "浏览器会话存储不可用，未发送评测启动请求。";
			this.changed();
			return;
		}
		this.state.pendingStart = pending;
		this.state.pendingStartChecked = false;
		this.state.operation = { kind: "starting", requestId: pending.clientRequestId };
		this.state.error = "";
		this.changed();
		await this.postPendingStart(pending);
	}

	/** Looks up a persisted start by its original ID; it never retries POST automatically. */
	async restorePendingStart(): Promise<void> {
		const pending = this.state.pendingStart;
		if (!pending || this.state.operation.kind !== "idle") return;
		const { generation, signal } = this.beginRead();
		await this.restorePendingStartFor(generation, signal);
	}

	/** Retries only the exact snapshot and client ID already persisted for this tab. */
	async retryPendingStart(): Promise<void> {
		const pending = this.state.pendingStart;
		if (!pending || !this.state.pendingStartChecked || this.state.operation.kind !== "idle") return;
		this.state.operation = { kind: "starting", requestId: pending.clientRequestId };
		this.state.error = "";
		this.changed();
		await this.postPendingStart(pending);
	}

	/** Drops only the local retry identity after an explicit user action. */
	abandonPendingStart(): void {
		if (this.state.operation.kind !== "idle" || (!this.state.pendingStartProblem && !this.state.pendingStart)) return;
		try {
			this.storage.removeItem(pendingStartKey);
			this.state.pendingStart = undefined;
			this.state.pendingStartProblem = undefined;
			this.state.pendingStartChecked = false;
			this.state.error = "本地启动身份已放弃；这不会取消服务器任务。";
		} catch {
			this.state.pendingStartProblem = "storage_unavailable";
			this.state.error = "无法清理浏览器中的评测启动身份。";
		}
		this.changed();
		this.refreshIfOpen();
	}

	/** Loads one local run detail and polls active details without overlapping requests. */
	async selectRun(runId: string): Promise<void> {
		if (this.state.operation.kind !== "idle" || !this.state.summaries.some((summary) => summary.runId === runId))
			return;
		const listedSummary = this.findSummary(runId);
		if (!listedSummary) return;
		const { generation, signal } = this.beginRead();
		this.state.selectedRunId = runId;
		this.state.detail = undefined;
		this.state.operation = { kind: "loading_run", runId };
		this.state.error = "";
		this.changed();
		try {
			const detail = parseRunDetail(
				await this.request(`/api/evaluations/runs/${encodeURIComponent(runId)}`, "GET", undefined, signal),
			);
			if (
				generation !== this.generation ||
				detail.summary.runId !== runId ||
				detail.summary.snapshotId !== listedSummary.snapshotId
			)
				return;
			this.acceptDetail(detail);
		} catch (error) {
			if (generation === this.generation) this.state.error = safeError(error);
		} finally {
			if (generation === this.generation) {
				this.state.operation = { kind: "idle" };
				this.changed();
				this.schedulePolling(runId);
			}
		}
	}

	/** Requests cancellation for the selected run through the dedicated cancel route. */
	async cancelRun(runId: string): Promise<void> {
		await this.runAction({ kind: "cancel" }, runId);
	}

	/** Resumes only a ready, non-pending, non-completed run with its saved deadline. */
	async resumeRun(runId: string): Promise<void> {
		await this.runAction({ kind: "resume" }, runId);
	}

	/** Finalizes only a ready run whose items are all terminal and deadline is known. */
	async finalizeRun(runId: string): Promise<void> {
		await this.runAction({ kind: "finalize" }, runId);
	}

	/** Selects one eligible local run for an explicit association comparison. */
	selectComparisonSingle(runId: string): void {
		if (this.state.operation.kind !== "idle" || !this.canCompareRun(runId)) return;
		this.state.comparisonSelection = { kind: "single", runId };
		this.state.comparisonResult = undefined;
		this.changed();
	}

	/** Selects two eligible runs; comparison remains disabled unless snapshots match. */
	selectComparisonPair(leftRunId: string, rightRunId: string): void {
		if (this.state.operation.kind !== "idle") return;
		this.state.comparisonSelection = { kind: "pair", leftRunId, rightRunId };
		this.state.comparisonResult = undefined;
		this.changed();
	}

	/** Reads comparison only after a valid single-run or same-snapshot pair is selected. */
	async compare(): Promise<void> {
		if (!this.canCompare || !this.state.comparisonSelection) return;
		const selection = this.state.comparisonSelection;
		const params = new URLSearchParams();
		params.set("kind", selection.kind);
		if (selection.kind === "single") params.set("runId", selection.runId);
		else {
			params.set("leftRunId", selection.leftRunId);
			params.set("rightRunId", selection.rightRunId);
		}
		const { generation, signal } = this.beginRead();
		this.state.operation = { kind: "comparing" };
		this.state.error = "";
		this.changed();
		try {
			const result = parseComparisonResult(
				await this.request(`/api/evaluations/compare?${params.toString()}`, "GET", undefined, signal),
			);
			if (generation !== this.generation) return;
			const expectedSnapshot = this.comparisonSnapshotId(selection);
			const expectedSummary = this.findSummary(selection.kind === "single" ? selection.runId : selection.leftRunId);
			const expectedRunIds =
				selection.kind === "single" ? [selection.runId] : [selection.leftRunId, selection.rightRunId];
			if (
				result.comparison.snapshotId !== expectedSnapshot ||
				result.comparison.contentHash !== expectedSummary?.contentHash ||
				result.comparison.columns.length !== expectedRunIds.length ||
				result.parents.length !== expectedRunIds.length ||
				result.comparison.columns.some((column, index) => column.runId !== expectedRunIds[index]) ||
				result.parents.some((parent, index) => parent.runId !== expectedRunIds[index]) ||
				result.comparison.rows.some(
					(row) =>
						row.cells.length !== expectedRunIds.length ||
						row.cells.some((cell, index) => cell.runId !== expectedRunIds[index]),
				)
			)
				throw invalidResponse();
			this.state.comparisonResult = result;
		} catch (error) {
			if (generation === this.generation) this.state.error = safeError(error);
		} finally {
			if (generation === this.generation) {
				this.state.operation = { kind: "idle" };
				this.changed();
			}
		}
	}

	private async runAction(action: RunAction, runId: string): Promise<void> {
		const detail = this.state.detail;
		if (!detail || detail.summary.runId !== runId || !this.isActionAllowed(action)) return;
		const path = `/api/evaluations/runs/${encodeURIComponent(runId)}/${action.kind}`;
		this.state.operation = {
			kind:
				action.kind === "cancel" ? "cancelling_run" : action.kind === "resume" ? "resuming_run" : "finalizing_run",
			runId,
		};
		this.state.error = "";
		this.changed();
		try {
			const updated = parseRunDetail(await this.request(path, "POST", {}));
			if (updated.summary.runId !== runId || updated.summary.snapshotId !== detail.summary.snapshotId)
				throw invalidResponse();
			this.acceptDetail(updated);
		} catch (error) {
			this.state.error = safeError(error);
		} finally {
			this.state.operation = { kind: "idle" };
			this.changed();
			this.schedulePolling(runId);
			this.refreshIfOpen();
		}
	}

	private isActionAllowed(action: RunAction): boolean {
		switch (action.kind) {
			case "cancel":
				return this.canCancel;
			case "resume":
				return this.canResume;
			case "finalize":
				return this.canFinalize;
		}
	}

	private async postPendingStart(pending: EvaluationPendingStart): Promise<void> {
		try {
			const detail = parseRunDetail(
				await this.request("/api/evaluations/runs", "POST", {
					snapshotId: pending.snapshotId,
					clientRequestId: pending.clientRequestId,
				}),
			);
			this.acceptPendingStartDetail(detail, pending);
		} catch (error) {
			if (this.state.pendingStart?.clientRequestId === pending.clientRequestId) {
				this.state.pendingStartChecked = false;
				this.state.error = safeError(error);
			}
		} finally {
			if (this.state.operation.kind === "starting" && this.state.operation.requestId === pending.clientRequestId)
				this.state.operation = { kind: "idle" };
			this.changed();
			this.refreshIfOpen();
		}
	}

	private async restorePendingStartFor(generation: number, signal: AbortSignal): Promise<void> {
		const pending = this.state.pendingStart;
		if (!pending || generation !== this.generation) return;
		this.state.operation = { kind: "restoring_start", requestId: pending.clientRequestId };
		this.state.error = "";
		this.changed();
		try {
			const detail = parseRunDetail(
				await this.request(
					`/api/evaluations/runs/${encodeURIComponent(pending.clientRequestId)}`,
					"GET",
					undefined,
					signal,
				),
			);
			if (generation !== this.generation) return;
			this.acceptPendingStartDetail(detail, pending);
		} catch (error) {
			if (generation === this.generation) {
				this.state.error =
					error instanceof EvaluationClientError && error.status === 404
						? "尚未找到未决启动；仍可使用相同身份显式重试。"
						: safeError(error);
			}
		} finally {
			if (
				generation === this.generation &&
				this.state.operation.kind === "restoring_start" &&
				this.state.operation.requestId === pending.clientRequestId
			)
				this.state.operation = { kind: "idle" };
			if (generation === this.generation && this.state.pendingStart?.clientRequestId === pending.clientRequestId)
				this.state.pendingStartChecked = true;
			if (generation === this.generation) this.changed();
		}
	}

	private acceptPendingStartDetail(detail: EvaluationRunDetail, pending: EvaluationPendingStart): void {
		const configuration = this.state.configuration;
		if (
			detail.summary.runId !== pending.clientRequestId ||
			detail.summary.snapshotId !== pending.snapshotId ||
			(configuration?.kind === "configured" && !sameTarget(detail.summary.target, configuration.target))
		)
			throw invalidResponse();
		this.acceptDetail(detail);
		try {
			this.storage.removeItem(pendingStartKey);
			this.state.pendingStart = undefined;
			this.state.pendingStartProblem = undefined;
			this.state.pendingStartChecked = false;
		} catch {
			this.state.pendingStartProblem = "storage_unavailable";
			this.state.pendingStartChecked = false;
			this.state.error = "启动已记录，但无法清理浏览器中的恢复身份。";
		}
	}

	private readPendingStart(): void {
		let raw: string | null;
		try {
			raw = this.storage.getItem(pendingStartKey);
		} catch {
			this.state.pendingStartProblem = "storage_unavailable";
			this.state.error = "无法读取浏览器会话存储；评测启动被禁用。";
			return;
		}
		if (raw === null) return;
		try {
			const value: unknown = JSON.parse(raw);
			this.state.pendingStart = parsePendingStart(value);
		} catch {
			this.state.pendingStartProblem = "invalid_record";
			this.state.error = "浏览器中的评测启动记录无效；请先显式清理恢复记录。";
		}
	}

	private acceptConfiguration(configuration: EvaluationConfigurationStatus): void {
		const previous = this.state.configuration;
		if (!sameConfiguration(previous, configuration)) {
			this.invalidatePublication();
		}
		if (
			configuration.kind === "configured" &&
			this.state.snapshot &&
			!sameTarget(this.state.snapshot.target, configuration.target)
		) {
			this.state.snapshot = undefined;
			this.clearComparison();
		}
		this.state.configuration = configuration;
	}

	private acceptDetail(detail: EvaluationRunDetail): void {
		this.state.detail = detail;
		this.state.selectedRunId = detail.summary.runId;
		this.state.summaries = replaceSummary(this.state.summaries, detail.summary);
	}

	private canCompareRun(runId: string): boolean {
		const summary = this.findSummary(runId);
		return (
			summary !== undefined &&
			this.state.configuration?.kind === "configured" &&
			sameTarget(summary.target, this.state.configuration.target) &&
			summary.kind === "ready" &&
			summary.state.kind !== "pending" &&
			summary.state.kind !== "running"
		);
	}

	private findSummary(runId: string): EvaluationRunSummary | undefined {
		return this.state.summaries.find((summary) => summary.runId === runId);
	}

	private comparisonSnapshotId(selection: EvaluationComparisonSelection): string | undefined {
		if (selection.kind === "single") return this.findSummary(selection.runId)?.snapshotId;
		return this.findSummary(selection.leftRunId)?.snapshotId;
	}

	private async request(path: string, method: "GET" | "POST", body?: object, signal?: AbortSignal): Promise<unknown> {
		let response: Response;
		try {
			const transport = this.transport;
			response = await transport(
				path,
				method === "GET"
					? { method, cache: "no-store", signal }
					: { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) },
			);
		} catch {
			throw new EvaluationClientError("无法连接评测服务。");
		}
		let data: unknown;
		try {
			data = await response.json();
		} catch {
			if (response.ok) throw new EvaluationClientError("评测服务返回了无效响应。");
			throw new EvaluationClientError(`评测请求失败 (${response.status})。`, response.status);
		}
		if (!response.ok) {
			const message = serverErrorMessage(data);
			throw new EvaluationClientError(message ?? `评测请求失败 (${response.status})。`, response.status);
		}
		return data;
	}

	private beginRead(): { generation: number; signal: AbortSignal } {
		this.generation++;
		this.readController?.abort();
		this.stopPolling();
		const controller = new AbortController();
		this.readController = controller;
		return { generation: this.generation, signal: controller.signal };
	}

	private schedulePolling(runId: string): void {
		this.stopPolling();
		if (!this.opened || this.disposed || this.state.selectedRunId !== runId || !isActiveRun(this.state.detail))
			return;
		this.pollTimer = setTimeout(() => {
			this.pollTimer = undefined;
			void this.pollRun(runId);
		}, runPollIntervalMs);
	}

	private async pollRun(runId: string): Promise<void> {
		if (!this.opened || this.disposed || this.state.selectedRunId !== runId) return;
		const { generation, signal } = this.beginRead();
		try {
			const detail = parseRunDetail(
				await this.request(`/api/evaluations/runs/${encodeURIComponent(runId)}`, "GET", undefined, signal),
			);
			if (generation !== this.generation || this.state.selectedRunId !== runId || detail.summary.runId !== runId)
				return;
			this.acceptDetail(detail);
			this.changed();
		} catch (error) {
			if (generation === this.generation) {
				this.state.error = safeError(error);
				this.changed();
			}
		} finally {
			if (generation === this.generation) this.schedulePolling(runId);
		}
	}

	private stopPolling(): void {
		if (this.pollTimer !== undefined) clearTimeout(this.pollTimer);
		this.pollTimer = undefined;
	}

	private invalidateTaskSetConsent(): void {
		this.state.taskSet = undefined;
		this.invalidatePublication();
		this.state.error = "";
		this.changed();
	}

	private invalidatePublication(): void {
		this.state.publicationPreview = undefined;
	}

	private clearComparison(): void {
		this.state.comparisonSelection = undefined;
		this.state.comparisonResult = undefined;
	}

	private refreshIfOpen(): void {
		if (this.opened && !this.disposed) void this.refresh();
	}

	private changed(): void {
		if (!this.disposed) this.onChange();
	}
}

/** Mounts the independent E1 page using its static content container. */
export function mountEvaluationPanel(): {
	activate: () => void;
	deactivate: () => void;
	refresh: () => void;
	dispose: () => void;
} {
	const root = get("evaluation-panel", "div");
	const storage: EvaluationStartStorage = {
		getItem: (key) => globalThis.sessionStorage.getItem(key),
		setItem: (key, value) => globalThis.sessionStorage.setItem(key, value),
		removeItem: (key) => globalThis.sessionStorage.removeItem(key),
	};
	const content = buildPanel(root);
	let controller: EvaluationPanelController;
	controller = new EvaluationPanelController(() => renderPanel(content, controller), storage);
	renderPanel(content, controller);
	const listeners: { node: HTMLElement; type: string; listener: EventListener }[] = [];
	const listen = (node: HTMLElement, type: string, listener: EventListener): void => {
		node.addEventListener(type, listener);
		listeners.push({ node, type, listener });
	};
	listen(content.refreshButton, "click", () => void controller.refresh());
	listen(content.preflightButton, "click", () => void controller.preflight());
	listen(content.addSampleButton, "click", () => controller.addDraftSample());
	listen(content.saveTaskSetButton, "click", () => void controller.saveTaskSet());
	listen(content.previewPublicationButton, "click", () => void controller.previewPublication());
	listen(content.publishButton, "click", () => void controller.publish());
	listen(content.reconcilePublicationButton, "click", () => void controller.reconcilePublication());
	listen(content.startButton, "click", () => void controller.start());
	listen(content.restoreStartButton, "click", () => void controller.restorePendingStart());
	listen(content.retryStartButton, "click", () => void controller.retryPendingStart());
	listen(content.abandonStartButton, "click", () => controller.abandonPendingStart());
	listen(content.cancelButton, "click", () => {
		if (controller.state.selectedRunId) void controller.cancelRun(controller.state.selectedRunId);
	});
	listen(content.resumeButton, "click", () => {
		if (controller.state.selectedRunId) void controller.resumeRun(controller.state.selectedRunId);
	});
	listen(content.finalizeButton, "click", () => {
		if (controller.state.selectedRunId) void controller.finalizeRun(controller.state.selectedRunId);
	});
	listen(content.compareButton, "click", () => void controller.compare());
	listen(content.draftNameInput, "input", () => controller.setDraftName(content.draftNameInput.value));
	listen(content.draftSamples, "input", (event) => {
		const field = event.target;
		if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) return;
		const index = Number(field.dataset.sampleIndex);
		const name = field.dataset.sampleField;
		if (name === "sampleId" || name === "input" || name === "expectedOutput")
			controller.setDraftSample(index, name, field.value);
	});
	listen(content.draftSamples, "click", (event) => {
		const target = event.target;
		if (!(target instanceof HTMLElement)) return;
		const removeIndex = target.dataset.removeSample;
		if (removeIndex !== undefined) controller.removeDraftSample(Number(removeIndex));
		const emptyIndex = target.dataset.emptyExpected;
		if (emptyIndex !== undefined) controller.markDraftExpectedOutputEmpty(Number(emptyIndex));
	});
	listen(content.runList, "click", (event) => {
		const target = event.target;
		if (!(target instanceof HTMLElement)) return;
		const runId = target.dataset.runId;
		if (!runId) return;
		switch (target.dataset.runAction) {
			case "open":
				void controller.selectRun(runId);
				break;
			case "single":
				controller.selectComparisonSingle(runId);
				break;
			case "left":
				controller.selectComparisonPair(
					runId,
					controller.state.comparisonSelection?.kind === "pair"
						? controller.state.comparisonSelection.rightRunId
						: "",
				);
				break;
			case "right":
				controller.selectComparisonPair(
					controller.state.comparisonSelection?.kind === "pair"
						? controller.state.comparisonSelection.leftRunId
						: "",
					runId,
				);
				break;
		}
	});
	return {
		activate: () => controller.open(),
		deactivate: () => controller.close(),
		refresh: () => void controller.refresh(),
		dispose: () => {
			for (const entry of listeners) entry.node.removeEventListener(entry.type, entry.listener);
			controller.dispose();
			root.replaceChildren();
		},
	};
}

interface PanelElements {
	status: HTMLParagraphElement;
	target: HTMLParagraphElement;
	platformLink: HTMLAnchorElement;
	catalogList: HTMLDivElement;
	versionList: HTMLDivElement;
	preflightButton: HTMLButtonElement;
	snapshotSummary: HTMLParagraphElement;
	draftNameInput: HTMLInputElement;
	draftSamples: HTMLDivElement;
	addSampleButton: HTMLButtonElement;
	saveTaskSetButton: HTMLButtonElement;
	publicationSummary: HTMLParagraphElement;
	publicationPreviewText: HTMLPreElement;
	previewPublicationButton: HTMLButtonElement;
	publishButton: HTMLButtonElement;
	reconcilePublicationButton: HTMLButtonElement;
	startButton: HTMLButtonElement;
	restoreStartButton: HTMLButtonElement;
	retryStartButton: HTMLButtonElement;
	abandonStartButton: HTMLButtonElement;
	runList: HTMLDivElement;
	detailSummary: HTMLParagraphElement;
	itemList: HTMLDivElement;
	cancelButton: HTMLButtonElement;
	resumeButton: HTMLButtonElement;
	finalizeButton: HTMLButtonElement;
	comparisonSummary: HTMLParagraphElement;
	comparisonText: HTMLPreElement;
	compareButton: HTMLButtonElement;
	error: HTMLParagraphElement;
	refreshButton: HTMLButtonElement;
}

function buildPanel(root: HTMLDivElement): PanelElements {
	root.replaceChildren();
	root.className = "evaluation-panel";
	const header = element("header", "evaluation-header");
	header.append(
		element("h2", "", "固定版本评测"),
		element("p", "", "pi-sdk-faux v1 + exact_match v1 是确定性执行链基线，不代表 LLM 能力得分。"),
	);
	const refreshButton = button("刷新状态与历史", "evaluation-refresh");
	header.append(refreshButton);
	const status = element("p", "evaluation-status");
	const target = element("p", "evaluation-target");
	const platformLink = element("a", "evaluation-link", "打开本机 Opik 页面");
	platformLink.target = "_blank";
	platformLink.rel = "noopener noreferrer";
	platformLink.hidden = true;

	const selection = section("选择任务集与固定版本", "evaluation-selection");
	const catalogList = element("div", "evaluation-dataset-list");
	const versionList = element("div", "evaluation-version-list");
	const preflightButton = button("读取所选版本并固定快照", "evaluation-preflight");
	const snapshotSummary = element("p", "evaluation-snapshot");
	selection.append(catalogList, versionList, preflightButton, snapshotSummary);

	const manual = section("手工任务集", "evaluation-manual");
	const draftNameInput = element("input", "evaluation-draft-name");
	draftNameInput.type = "text";
	draftNameInput.setAttribute("aria-label", "任务集名称");
	const draftSamples = element("div", "evaluation-samples");
	const addSampleButton = button("添加样本", "evaluation-add-sample");
	const saveTaskSetButton = button("保存本地任务集", "evaluation-save-task-set");
	manual.append(draftNameInput, draftSamples, addSampleButton, saveTaskSetButton);

	const publication = section("发布确认", "evaluation-publication");
	const publicationSummary = element("p", "evaluation-publication-state");
	const publicationPreviewText = element("pre", "evaluation-preview");
	const previewPublicationButton = button("预览确切任务集与目标", "evaluation-preview-publication");
	const publishButton = button("确认发布", "evaluation-publish");
	const reconcilePublicationButton = button("单独核对发布状态", "evaluation-reconcile-publication");
	publication.append(
		publicationSummary,
		publicationPreviewText,
		previewPublicationButton,
		publishButton,
		reconcilePublicationButton,
	);

	const runSection = section("评测运行", "evaluation-runs");
	const startButton = button("开始固定快照评测", "evaluation-start");
	const restoreStartButton = button("查询未决启动", "evaluation-restore-start");
	const retryStartButton = button("使用同一身份重试启动", "evaluation-retry-start");
	const abandonStartButton = button("放弃本地启动身份", "evaluation-abandon-start");
	const runList = element("div", "evaluation-run-list");
	const detailSummary = element("p", "evaluation-detail-summary");
	const itemList = element("div", "evaluation-item-list");
	const cancelButton = button("取消运行", "evaluation-cancel");
	const resumeButton = button("恢复运行", "evaluation-resume");
	const finalizeButton = button("终结运行", "evaluation-finalize");
	runSection.append(
		startButton,
		restoreStartButton,
		retryStartButton,
		abandonStartButton,
		runList,
		detailSummary,
		itemList,
		cancelButton,
		resumeButton,
		finalizeButton,
	);

	const comparison = section("同快照比较", "evaluation-comparison");
	const comparisonSummary = element("p", "evaluation-comparison-summary");
	const comparisonText = element("pre", "evaluation-comparison-result");
	const compareButton = button("读取比较关联", "evaluation-compare");
	comparison.append(comparisonSummary, compareButton, comparisonText);
	const error = element("p", "evaluation-error");
	error.setAttribute("role", "alert");
	root.append(header, status, target, platformLink, selection, manual, publication, runSection, comparison, error);
	return {
		status,
		target,
		platformLink,
		catalogList,
		versionList,
		preflightButton,
		snapshotSummary,
		draftNameInput,
		draftSamples,
		addSampleButton,
		saveTaskSetButton,
		publicationSummary,
		publicationPreviewText,
		previewPublicationButton,
		publishButton,
		reconcilePublicationButton,
		startButton,
		restoreStartButton,
		retryStartButton,
		abandonStartButton,
		runList,
		detailSummary,
		itemList,
		cancelButton,
		resumeButton,
		finalizeButton,
		comparisonSummary,
		comparisonText,
		compareButton,
		error,
		refreshButton,
	};
}

function renderPanel(nodes: PanelElements, controller: EvaluationPanelController): void {
	const state = controller.state;
	nodes.status.textContent =
		state.operation.kind === "refreshing"
			? "正在读取评测配置与本地历史…"
			: state.configuration
				? configurationLabel(state.configuration)
				: "尚未读取评测配置。";
	nodes.target.textContent =
		state.configuration?.kind === "configured"
			? `配置目标：${state.configuration.target.url}\n工作区：${state.configuration.target.workspace}\n发布项目：${state.configuration.publicationProjectName}\n此状态仅表示已读取配置，不是远端健康检查。`
			: state.configuration?.kind === "unavailable"
				? `评测配置不可用：${state.configuration.error}`
				: "评测未启用。";
	const loopback =
		state.configuration?.kind === "configured" ? loopbackUrl(state.configuration.target.url) : undefined;
	nodes.platformLink.hidden = loopback === undefined;
	if (loopback) nodes.platformLink.href = loopback;
	else nodes.platformLink.removeAttribute("href");
	nodes.refreshButton.disabled = state.operation.kind !== "idle";
	renderCatalog(nodes.catalogList, state.catalog, state.selectedDatasetId, controller);
	renderVersions(nodes.versionList, state.versions, state.selectedVersionId, controller);
	nodes.preflightButton.disabled = !controller.canPreflight;
	nodes.snapshotSummary.textContent = state.snapshot
		? `已固定 ${state.snapshot.datasetName} · ${state.snapshot.versionId} · ${state.snapshot.itemsTotal} 项 · snapshot ${state.snapshot.snapshotId}`
		: "未固定数据集版本；选择dataset与version后再显式读取。";
	if (document.activeElement !== nodes.draftNameInput) nodes.draftNameInput.value = state.draftName;
	nodes.draftNameInput.disabled = !controller.canEditDraft;
	renderDraftSamples(nodes.draftSamples, state.draftSamples, !controller.canEditDraft, controller);
	nodes.addSampleButton.disabled = state.draftSamples.length >= taskSetSampleLimit || !controller.canEditDraft;
	nodes.saveTaskSetButton.disabled = !controller.canSaveTaskSet;
	nodes.publicationSummary.textContent = publicationSummary(
		state.taskSet,
		state.publicationPreview,
		state.publicationResult,
		state.publicationResultTaskSetId,
		state.publicationResponseUnknown,
	);
	nodes.publicationPreviewText.textContent = state.publicationPreview
		? JSON.stringify(
				{
					target: state.publicationPreview.target,
					projectName: state.publicationPreview.projectName,
					taskSet: state.publicationPreview.taskSet,
				},
				null,
				2,
			)
		: "";
	nodes.previewPublicationButton.disabled = !controller.canPreviewPublication;
	nodes.publishButton.disabled = !controller.canPublish;
	nodes.reconcilePublicationButton.disabled =
		state.operation.kind !== "idle" || !state.taskSet || state.configuration?.kind !== "configured";
	nodes.startButton.disabled = !controller.canStart;
	nodes.startButton.hidden = state.pendingStart !== undefined || state.pendingStartProblem !== undefined;
	nodes.restoreStartButton.hidden = state.pendingStart === undefined;
	nodes.restoreStartButton.disabled = state.operation.kind !== "idle";
	nodes.retryStartButton.hidden = state.pendingStart === undefined || !state.pendingStartChecked;
	nodes.retryStartButton.disabled = state.operation.kind !== "idle";
	nodes.abandonStartButton.hidden = state.pendingStart === undefined && state.pendingStartProblem === undefined;
	nodes.abandonStartButton.disabled = state.operation.kind !== "idle";
	renderRunList(nodes.runList, state.summaries, state.selectedRunId, controller);
	nodes.detailSummary.textContent = state.detail
		? runDetailSummary(state.detail)
		: "选择一条本地运行记录查看输入、参考答案、输出与状态。";
	renderRunItems(nodes.itemList, state.detail);
	nodes.cancelButton.disabled = !controller.canCancel;
	nodes.resumeButton.disabled = !controller.canResume;
	nodes.finalizeButton.disabled = !controller.canFinalize;
	nodes.comparisonSummary.textContent = state.comparisonSelection
		? `已显式选择 ${state.comparisonSelection.kind === "single" ? state.comparisonSelection.runId : `${state.comparisonSelection.leftRunId} 与 ${state.comparisonSelection.rightRunId}`}`
		: "先从历史运行中选择单条记录，或选择同一snapshot的两条记录。";
	nodes.compareButton.disabled = !controller.canCompare;
	nodes.comparisonText.textContent = state.comparisonResult ? comparisonText(state.comparisonResult) : "";
	nodes.error.textContent = state.error;
	nodes.error.hidden = !state.error;
}

function renderCatalog(
	list: HTMLDivElement,
	entries: EvaluationDatasetCatalogEntry[],
	selectedId: string | undefined,
	controller: EvaluationPanelController,
): void {
	renderButtonListPreservingFocus(list, (target) => {
		const buttons = new Map<string, HTMLButtonElement>();
		for (const entry of entries) {
			const item = button(`${entry.name} · ${entry.id}`, "evaluation-dataset");
			item.dataset.listItemId = entry.id;
			item.setAttribute("aria-pressed", String(entry.id === selectedId));
			item.disabled =
				!controller.state.catalogLoaded ||
				(controller.state.operation.kind !== "idle" && controller.state.operation.kind !== "loading_versions");
			item.addEventListener("click", () => void controller.selectDataset(entry.id));
			buttons.set(entry.id, item);
			target.append(item);
		}
		if (!entries.length) target.append(element("p", "evaluation-empty", "尚无可选数据集，或目录尚未读取成功。"));
		return buttons;
	});
}

function renderVersions(
	list: HTMLDivElement,
	entries: EvaluationDatasetVersion[],
	selectedId: string | undefined,
	controller: EvaluationPanelController,
): void {
	renderButtonListPreservingFocus(list, (target) => {
		const buttons = new Map<string, HTMLButtonElement>();
		for (const entry of entries) {
			const item = button(
				`${entry.versionName} · ${entry.itemsTotal} 项 · ${entry.versionHash}`,
				"evaluation-version",
			);
			item.dataset.listItemId = entry.id;
			item.setAttribute("aria-pressed", String(entry.id === selectedId));
			item.disabled = !controller.state.catalogLoaded || controller.state.operation.kind !== "idle";
			item.addEventListener("click", () => controller.selectVersion(entry.id));
			buttons.set(entry.id, item);
			target.append(item);
		}
		if (controller.state.selectedDatasetId && !entries.length)
			target.append(element("p", "evaluation-empty", "此数据集没有可选版本。"));
		return buttons;
	});
}

function renderDraftSamples(
	container: HTMLDivElement,
	samples: EvaluationDraftSample[],
	disabled: boolean,
	controller: EvaluationPanelController,
): void {
	const focused = container.querySelector<HTMLElement>("[data-focus-key]:focus");
	const focusKey = focused?.dataset.focusKey;
	const selectionStart =
		focused instanceof HTMLTextAreaElement || focused instanceof HTMLInputElement ? focused.selectionStart : null;
	const selectionEnd =
		focused instanceof HTMLTextAreaElement || focused instanceof HTMLInputElement ? focused.selectionEnd : null;
	container.replaceChildren();
	for (const [index, sample] of samples.entries()) {
		const card = element("fieldset", "evaluation-sample");
		card.append(element("legend", "", `样本 ${index + 1}`));
		const sampleId = element("input", "evaluation-sample-id");
		sampleId.type = "text";
		sampleId.value = sample.sampleId;
		sampleId.disabled = disabled;
		sampleId.dataset.sampleIndex = String(index);
		sampleId.dataset.sampleField = "sampleId";
		sampleId.dataset.focusKey = `${index}:sampleId`;
		sampleId.setAttribute("aria-label", `样本 ${index + 1} ID`);
		const input = element("textarea", "evaluation-sample-input");
		input.value = sample.input;
		input.disabled = disabled;
		input.dataset.sampleIndex = String(index);
		input.dataset.sampleField = "input";
		input.dataset.focusKey = `${index}:input`;
		input.setAttribute("aria-label", `样本 ${index + 1} 输入`);
		const expected = element("textarea", "evaluation-sample-expected");
		expected.value = sample.expectedOutput ?? "";
		expected.disabled = disabled;
		expected.dataset.sampleIndex = String(index);
		expected.dataset.sampleField = "expectedOutput";
		expected.dataset.focusKey = `${index}:expectedOutput`;
		expected.setAttribute("aria-label", `样本 ${index + 1} 期望输出`);
		const status = element(
			"small",
			"evaluation-expected-status",
			sample.expectedOutput === undefined ? "未填写期望输出" : "期望输出已由用户填写",
		);
		const empty = button("明确标记为空答案", "evaluation-empty-answer");
		empty.dataset.emptyExpected = String(index);
		empty.disabled = disabled;
		const remove = button("删除样本", "evaluation-remove-sample");
		remove.dataset.removeSample = String(index);
		remove.disabled = samples.length <= 1 || controller.state.operation.kind !== "idle";
		card.append(sampleId, input, expected, status, empty, remove);
		container.append(card);
	}
	if (focusKey) {
		const replacement = container.querySelector<HTMLElement>(`[data-focus-key="${focusKey}"]`);
		replacement?.focus({ preventScroll: true });
		if (
			(replacement instanceof HTMLTextAreaElement || replacement instanceof HTMLInputElement) &&
			selectionStart !== null &&
			selectionEnd !== null
		)
			replacement.setSelectionRange(selectionStart, selectionEnd);
	}
}

function renderRunList(
	list: HTMLDivElement,
	summaries: EvaluationRunSummary[],
	selectedId: string | undefined,
	controller: EvaluationPanelController,
): void {
	renderButtonListPreservingFocus(list, (target) => {
		const buttons = new Map<string, HTMLButtonElement>();
		const groups = new Map<string, EvaluationRunSummary[]>();
		for (const summary of summaries) {
			const groupKey = `${summary.snapshotId}:${summary.datasetId}:${summary.versionId}`;
			const group = groups.get(groupKey);
			if (group) group.push(summary);
			else groups.set(groupKey, [summary]);
		}
		for (const group of groups.values()) {
			const first = group[0];
			if (!first) continue;
			const section = element("section", "evaluation-run-group");
			section.append(
				element("h4", "", `${first.datasetName} · ${first.versionHash} · snapshot ${first.snapshotId}`),
			);
			for (const summary of group) {
				const row = element("article", "evaluation-run");
				const open = button(
					`${summary.datasetName} · ${summary.versionHash} · ${summary.state.kind} · ${summary.runId}`,
					"evaluation-run-open",
				);
				open.dataset.listItemId = `${summary.runId}:open`;
				open.dataset.runId = summary.runId;
				open.dataset.runAction = "open";
				open.setAttribute("aria-pressed", String(summary.runId === selectedId));
				open.disabled = controller.state.operation.kind !== "idle";
				const single = button("比较此运行", "evaluation-compare-single");
				single.dataset.listItemId = `${summary.runId}:single`;
				single.dataset.runId = summary.runId;
				single.dataset.runAction = "single";
				single.disabled = controller.state.operation.kind !== "idle";
				const left = button("设为左侧", "evaluation-compare-left");
				left.dataset.listItemId = `${summary.runId}:left`;
				left.dataset.runId = summary.runId;
				left.dataset.runAction = "left";
				left.disabled = controller.state.operation.kind !== "idle";
				const right = button("设为右侧", "evaluation-compare-right");
				right.dataset.listItemId = `${summary.runId}:right`;
				right.dataset.runId = summary.runId;
				right.dataset.runAction = "right";
				right.disabled = controller.state.operation.kind !== "idle";
				row.append(open, single, left, right);
				section.append(row);
				buttons.set(open.dataset.listItemId, open);
				buttons.set(single.dataset.listItemId, single);
				buttons.set(left.dataset.listItemId, left);
				buttons.set(right.dataset.listItemId, right);
			}
			target.append(section);
		}
		if (!summaries.length) target.append(element("p", "evaluation-empty", "暂无本地评测运行记录。"));
		return buttons;
	});
}

function renderRunItems(container: HTMLDivElement, detail: EvaluationRunDetail | undefined): void {
	container.replaceChildren();
	if (!detail) return;
	for (const item of detail.items) {
		const card = element("article", `evaluation-item evaluation-item-${item.state.kind}`);
		card.append(element("h4", "", item.sampleId));
		card.append(
			element(
				"p",
				"evaluation-item-input",
				`输入：${item.validation.kind === "valid" ? item.validation.input : "未通过输入校验"}`,
			),
		);
		card.append(
			element(
				"p",
				"evaluation-item-expected",
				`期望输出：${item.validation.kind === "valid" ? item.validation.expectedOutput : validationMessage(item.validation)}`,
			),
		);
		switch (item.state.kind) {
			case "pending":
				card.append(element("p", "", "状态：等待执行"));
				break;
			case "running":
				card.append(element("p", "", `状态：执行中 · 开始 ${item.state.startedAt}`));
				break;
			case "scored":
				card.append(element("p", "evaluation-item-output", `输出：${item.state.output}`));
				card.append(
					element(
						"p",
						"",
						`状态：已评分 · score ${item.state.score} · ${item.state.score === 1 ? "匹配" : "不匹配"}`,
					),
				);
				card.append(element("small", "", `记录耗时：${item.state.durationMs} ms · token usage：未记录`));
				break;
			case "task_failed":
			case "infrastructure_failed":
				card.append(element("p", "", `状态：失败 · ${item.state.code}`));
				card.append(
					element(
						"small",
						"",
						item.state.durationMs === undefined
							? "记录耗时：未记录 · token usage：未记录"
							: `记录耗时：${item.state.durationMs} ms · token usage：未记录`,
					),
				);
				break;
			case "cancelled":
				card.append(element("p", "", "状态：已取消"));
				card.append(
					element(
						"small",
						"",
						item.state.durationMs === undefined
							? "记录耗时：未记录 · token usage：未记录"
							: `记录耗时：${item.state.durationMs} ms · token usage：未记录`,
					),
				);
				break;
			case "interrupted":
				card.append(element("p", "", `状态：中断 · ${item.state.reason}`));
				card.append(
					element(
						"small",
						"",
						item.state.durationMs === undefined
							? "记录耗时：未记录 · token usage：未记录"
							: `记录耗时：${item.state.durationMs} ms · token usage：未记录`,
					),
				);
				break;
		}
		container.append(card);
	}
}

function runDetailSummary(detail: EvaluationRunDetail): string {
	const { summary } = detail;
	const accuracy = summary.accuracy === null ? "未计算（没有已评分样本）" : `${(summary.accuracy * 100).toFixed(1)}%`;
	const lifecycle = summary.kind === "recovery_required" ? "需要人工恢复；页面不会接管未知lease" : summary.state.kind;
	return [
		`运行 ${summary.runId} · ${lifecycle}`,
		`快照 ${summary.snapshotId} · ${summary.versionHash}`,
		`准确率 ${accuracy} · scored ${summary.counts.scored} · failed ${summary.counts.task_failed + summary.counts.infrastructure_failed}`,
		`创建 ${summary.createdAt} · 原deadline ${summary.deadlineAt ?? "未记录"}`,
		"Runner pi-sdk-faux v1 · evaluator exact_match v1 · token usage 未记录",
	].join("\n");
}

function publicationSummary(
	taskSet: StoredEvaluationTaskSet | undefined,
	preview: EvaluationPublicationPreview | undefined,
	result: EvaluationTaskSetPublicationResult | undefined,
	resultTaskSetId: string | undefined,
	responseUnknown: boolean,
): string {
	const current = taskSet
		? `当前任务集 ${taskSet.name} · ${taskSet.samples.length} 项 · ${taskSet.taskSetId}`
		: "当前草稿尚未保存。";
	if (responseUnknown)
		return `发布 POST 响应未知 · 任务集 ${resultTaskSetId ?? "—"} · 服务端阶段尚未返回；请单独核对，不要重发。\n${current}`;
	if (result?.kind === "published") {
		const receipt = result.receipt;
		return `已读回任务集 ${receipt.taskSetId} 的发布回执 · dataset ${receipt.datasetId} · version ${receipt.versionId} · snapshot ${receipt.snapshotId}\n${current}`;
	}
	if (result?.kind === "awaiting_explicit_publish")
		return `任务集 ${resultTaskSetId ?? "—"} 等待明确发布操作 · 阶段 ${result.stage}\n${current}`;
	if (result?.kind === "outcome_unknown")
		return `任务集 ${resultTaskSetId ?? "—"} 发布结果未知 · 阶段 ${result.stage} · 请单独核对，页面不会自动重发\n${current}`;
	if (preview)
		return `待确认：${preview.taskSet.name} · ${preview.target.url} · ${preview.target.workspace} · 项目 ${preview.projectName} · consent ${preview.consentId}\n${current}`;
	return `${current} 先填写并保存人工任务集；不会从Agent输出生成期望答案。`;
}

function comparisonText(result: EvaluationComparisonReadResult): string {
	const lines = [
		`resultsSource: ${result.comparison.resultsSource}`,
		`remoteVerification: ${result.comparison.remoteVerification}`,
		`remoteCompletion: ${result.remoteCompletion}`,
		...result.parents.map(
			(parent) => `experiment ${parent.experimentId} · 运行 ${parent.runId} · 上游状态 ${parent.status}`,
		),
		...result.comparison.columns.map(
			(column) =>
				`运行 ${column.runId} · experiment ${column.experimentId} · accuracy ${column.accuracy === null ? "未计算" : column.accuracy} · scored ${column.scoredCount} · pending ${column.pendingCount} · running ${column.runningCount}`,
		),
		...result.comparison.rows.map(
			(row) =>
				`${row.sampleId}: ${row.cells.map((cell) => `${cell.runId} ${cell.association} ${cell.state.kind}`).join(" | ")}`,
		),
	];
	return lines.join("\n");
}

function configurationLabel(configuration: EvaluationConfigurationStatus): string {
	switch (configuration.kind) {
		case "configured":
			return "已读取固定评测配置；尚未探测远端健康状态。";
		case "disabled":
			return "评测未启用；本地历史仍可读取。";
		case "unavailable":
			return `评测配置不可用：${configuration.error}`;
	}
}

function validationMessage(validation: EvaluationRunDetail["items"][number]["validation"]): string {
	if (validation.kind === "valid") return "";
	return `输入无效：${validation.reason}${validation.reason === "field_too_large" ? ` (${validation.field})` : ""}`;
}

function section(title: string, className: string): HTMLElement {
	const node = element("section", className);
	node.append(element("h3", "", title));
	return node;
}

function button(text: string, className: string): HTMLButtonElement {
	const node = element("button", className, text);
	node.type = "button";
	return node;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	node.className = className;
	node.textContent = text;
	return node;
}

function get<K extends keyof HTMLElementTagNameMap>(id: string, tag: K): HTMLElementTagNameMap[K] {
	const node = document.getElementById(id);
	if (!node || node.localName !== tag) throw new Error(`Missing ${tag}#${id}`);
	return node as HTMLElementTagNameMap[K];
}

class EvaluationClientError extends Error {
	readonly status: number | undefined;

	constructor(message: string, status?: number) {
		super(message);
		this.name = "EvaluationClientError";
		this.status = status;
	}
}

function safeError(error: unknown): string {
	return error instanceof EvaluationClientError ? error.message : "评测服务请求失败。";
}

function serverErrorMessage(value: unknown): string | undefined {
	if (!isRecord(value) || typeof value.error !== "string" || !value.error) return undefined;
	return value.error;
}

function invalidResponse(): EvaluationClientError {
	return new EvaluationClientError("评测服务返回了无效数据。");
}

function parsePendingStart(value: unknown): EvaluationPendingStart {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, ["schemaVersion", "snapshotId", "clientRequestId"]) ||
		value.schemaVersion !== 1 ||
		!isHash(value.snapshotId) ||
		!isUuidV4(value.clientRequestId)
	)
		throw invalidResponse();
	return { schemaVersion: 1, snapshotId: value.snapshotId, clientRequestId: value.clientRequestId };
}

function parseConfiguration(value: unknown): EvaluationConfigurationStatus {
	const record = recordValue(value);
	switch (record.kind) {
		case "configured":
			return {
				kind: "configured",
				target: parseTarget(record.target),
				publicationProjectName: stringField(record, "publicationProjectName"),
			};
		case "disabled":
			return { kind: "disabled" };
		case "unavailable":
			return { kind: "unavailable", error: stringField(record, "error") };
		default:
			throw invalidResponse();
	}
}

function parseCatalog(value: unknown): EvaluationDatasetCatalogEntry[] {
	return arrayValue(value).map((entry) => {
		const record = recordValue(entry);
		const projectId = record.projectId;
		if (!Object.hasOwn(record, "projectId")) throw invalidResponse();
		let parsedProjectId: string | null;
		if (projectId === null) parsedProjectId = null;
		else if (isUuid(projectId)) parsedProjectId = projectId;
		else throw invalidResponse();
		return { id: uuidField(record, "id"), name: nonEmptyStringField(record, "name"), projectId: parsedProjectId };
	});
}

function parseVersions(value: unknown): EvaluationDatasetVersion[] {
	return arrayValue(value).map((entry) => {
		const record = recordValue(entry);
		return {
			id: uuidField(record, "id"),
			datasetId: uuidField(record, "datasetId"),
			versionHash: nonEmptyStringField(record, "versionHash"),
			versionName: nonEmptyStringField(record, "versionName"),
			itemsTotal: countField(record, "itemsTotal"),
		};
	});
}

function parseSnapshot(value: unknown): EvaluationSnapshotView {
	const record = recordValue(value);
	if (record.schemaVersion !== 1) throw invalidResponse();
	const items = arrayValue(record.items).map((entry) => {
		const item = recordValue(entry);
		return { sampleId: nonEmptyStringField(item, "sampleId"), validation: parseValidation(item.validation) };
	});
	if (
		items.length !== countField(record, "itemsTotal") ||
		items.length > evaluationItemLimit ||
		new Set(items.map((item) => item.sampleId)).size !== items.length
	)
		throw invalidResponse();
	return {
		schemaVersion: 1,
		snapshotId: hashField(record, "snapshotId"),
		contentHash: hashField(record, "contentHash"),
		target: parseTarget(record.target),
		datasetId: uuidField(record, "datasetId"),
		datasetName: nonEmptyStringField(record, "datasetName"),
		projectId: uuidField(record, "projectId"),
		projectName: nonEmptyStringField(record, "projectName"),
		versionId: uuidField(record, "versionId"),
		versionHash: nonEmptyStringField(record, "versionHash"),
		itemsTotal: countField(record, "itemsTotal"),
		items,
	};
}

function parseStoredTaskSet(value: unknown): StoredEvaluationTaskSet {
	const record = recordValue(value);
	if (record.schemaVersion !== 1) throw invalidResponse();
	const samples = arrayValue(record.samples).map((entry) => {
		const sample = recordValue(entry);
		return {
			sampleId: nonEmptyStringField(sample, "sampleId"),
			input: stringField(sample, "input"),
			expectedOutput: stringField(sample, "expectedOutput"),
		};
	});
	const taskSetId = hashField(record, "taskSetId");
	const contentHash = hashField(record, "contentHash");
	if (
		taskSetId !== contentHash ||
		samples.length < 1 ||
		samples.length > taskSetSampleLimit ||
		new Set(samples.map((sample) => sample.sampleId)).size !== samples.length
	)
		throw invalidResponse();
	return { schemaVersion: 1, name: nonEmptyStringField(record, "name"), samples, taskSetId, contentHash };
}

function parsePublicationPreview(value: unknown): EvaluationPublicationPreview {
	const record = recordValue(value);
	return {
		consentId: hashField(record, "consentId"),
		target: parseTarget(record.target),
		projectName: nonEmptyStringField(record, "projectName"),
		taskSet: parseStoredTaskSet(record.taskSet),
	};
}

function parsePublicationResult(value: unknown): EvaluationTaskSetPublicationResult {
	const record = recordValue(value);
	switch (record.kind) {
		case "awaiting_explicit_publish":
		case "outcome_unknown":
			if (record.stage !== "dataset" && record.stage !== "items") throw invalidResponse();
			return { kind: record.kind, stage: record.stage };
		case "published":
			return { kind: "published", receipt: parseReceipt(record.receipt) };
		default:
			throw invalidResponse();
	}
}

function parseReceipt(value: unknown): Extract<EvaluationTaskSetPublicationResult, { kind: "published" }>["receipt"] {
	const record = recordValue(value);
	if (record.kind !== "receipt" || record.schemaVersion !== 1) throw invalidResponse();
	const rowIds = arrayValue(record.rowIds).map((entry) => nonEmptyString(entry));
	if (
		rowIds.length !== countField(record, "itemsTotal") ||
		rowIds.length > evaluationItemLimit ||
		new Set(rowIds).size !== rowIds.length
	)
		throw invalidResponse();
	return {
		kind: "receipt",
		schemaVersion: 1,
		taskSetId: hashField(record, "taskSetId"),
		contentHash: hashField(record, "contentHash"),
		target: parseTarget(record.target),
		projectId: uuidField(record, "projectId"),
		projectName: nonEmptyStringField(record, "projectName"),
		datasetId: uuidField(record, "datasetId"),
		datasetName: nonEmptyStringField(record, "datasetName"),
		createdAt: stringField(record, "createdAt"),
		rowIds,
		versionId: uuidField(record, "versionId"),
		versionHash: nonEmptyStringField(record, "versionHash"),
		itemsTotal: countField(record, "itemsTotal"),
		snapshotId: hashField(record, "snapshotId"),
		snapshotContentHash: hashField(record, "snapshotContentHash"),
		completedAt: stringField(record, "completedAt"),
	};
}

function parseSummaries(value: unknown): EvaluationRunSummary[] {
	return arrayValue(value).map(parseRunSummary);
}

function parseRunDetail(value: unknown): EvaluationRunDetail {
	const record = recordValue(value);
	const summary = parseRunSummary(record.summary);
	const items = arrayValue(record.items).map((entry) => {
		const item = recordValue(entry);
		return {
			sampleId: nonEmptyStringField(item, "sampleId"),
			validation: parseValidation(item.validation),
			state: parseItemState(item.state),
		};
	});
	if (
		items.length > evaluationItemLimit ||
		items.length !==
			summary.counts.pending +
				summary.counts.running +
				summary.counts.scored +
				summary.counts.task_failed +
				summary.counts.infrastructure_failed +
				summary.counts.cancelled +
				summary.counts.interrupted
	)
		throw invalidResponse();
	return { summary, items };
}

function parseRunSummary(value: unknown): EvaluationRunSummary {
	const record = recordValue(value);
	const kind = record.kind;
	if (kind !== "ready" && kind !== "recovery_required") throw invalidResponse();
	const runner = recordValue(record.runner);
	const evaluator = recordValue(record.evaluator);
	if (
		runner.kind !== "pi-sdk-faux" ||
		runner.version !== 1 ||
		evaluator.kind !== "exact_match" ||
		evaluator.version !== 1
	)
		throw invalidResponse();
	const deadlineAt = record.deadlineAt;
	if (deadlineAt !== null && typeof deadlineAt !== "string") throw invalidResponse();
	const accuracy = record.accuracy;
	if (
		accuracy !== null &&
		(typeof accuracy !== "number" || !Number.isFinite(accuracy) || accuracy < 0 || accuracy > 1)
	)
		throw invalidResponse();
	return {
		kind,
		runId: uuidField(record, "runId"),
		snapshotId: hashField(record, "snapshotId"),
		contentHash: hashField(record, "contentHash"),
		target: parseTarget(record.target),
		datasetId: uuidField(record, "datasetId"),
		datasetName: nonEmptyStringField(record, "datasetName"),
		projectId: uuidField(record, "projectId"),
		projectName: nonEmptyStringField(record, "projectName"),
		versionId: uuidField(record, "versionId"),
		versionHash: nonEmptyStringField(record, "versionHash"),
		runner: { kind: "pi-sdk-faux", version: 1 },
		evaluator: { kind: "exact_match", version: 1 },
		createdAt: stringField(record, "createdAt"),
		deadlineAt,
		state: parseRunState(record.state),
		counts: parseItemCounts(record.counts),
		accuracy,
	};
}

function parseItemCounts(value: unknown): EvaluationRunSummary["counts"] {
	const record = recordValue(value);
	return {
		pending: countField(record, "pending"),
		running: countField(record, "running"),
		scored: countField(record, "scored"),
		task_failed: countField(record, "task_failed"),
		infrastructure_failed: countField(record, "infrastructure_failed"),
		cancelled: countField(record, "cancelled"),
		interrupted: countField(record, "interrupted"),
	};
}

function parseRunState(value: unknown): EvaluationRunSummary["state"] {
	const record = recordValue(value);
	switch (record.kind) {
		case "pending":
		case "running":
		case "completed":
		case "cancelled":
			return { kind: record.kind };
		case "failed":
			if (
				record.code !== "runner_initialization_failed" &&
				record.code !== "provider_failed" &&
				record.code !== "cleanup_failed"
			)
				throw invalidResponse();
			return { kind: "failed", code: record.code };
		case "interrupted":
			if (
				record.reason !== "process_restarted" &&
				record.reason !== "deadline_exceeded" &&
				record.reason !== "remote_results_unresolved"
			)
				throw invalidResponse();
			return { kind: "interrupted", reason: record.reason };
		default:
			throw invalidResponse();
	}
}

function parseItemState(value: unknown): EvaluationRunDetail["items"][number]["state"] {
	const record = recordValue(value);
	const startedAt = optionalString(record, "startedAt");
	const durationMs = record.durationMs;
	if (durationMs !== undefined && (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0))
		throw invalidResponse();
	switch (record.kind) {
		case "pending":
			return { kind: "pending" };
		case "running":
			return { kind: "running", startedAt: stringField(record, "startedAt") };
		case "scored":
			if (durationMs === undefined || (record.score !== 0 && record.score !== 1)) throw invalidResponse();
			return {
				kind: "scored",
				output: stringField(record, "output"),
				score: record.score,
				durationMs,
				...(startedAt === undefined ? {} : { startedAt }),
			};
		case "task_failed":
			if (record.code !== "invalid_input" && record.code !== "output_too_large") throw invalidResponse();
			return {
				kind: "task_failed",
				code: record.code,
				...(durationMs === undefined ? {} : { durationMs }),
				...(startedAt === undefined ? {} : { startedAt }),
			};
		case "infrastructure_failed":
			if (
				record.code !== "runner_initialization_failed" &&
				record.code !== "provider_failed" &&
				record.code !== "cleanup_failed"
			)
				throw invalidResponse();
			return {
				kind: "infrastructure_failed",
				code: record.code,
				...(durationMs === undefined ? {} : { durationMs }),
				...(startedAt === undefined ? {} : { startedAt }),
			};
		case "cancelled":
			return {
				kind: "cancelled",
				...(durationMs === undefined ? {} : { durationMs }),
				...(startedAt === undefined ? {} : { startedAt }),
			};
		case "interrupted":
			if (record.reason !== "process_restarted" && record.reason !== "deadline_exceeded") throw invalidResponse();
			return {
				kind: "interrupted",
				reason: record.reason,
				...(durationMs === undefined ? {} : { durationMs }),
				...(startedAt === undefined ? {} : { startedAt }),
			};
		default:
			throw invalidResponse();
	}
}

function parseValidation(value: unknown): EvaluationRunDetail["items"][number]["validation"] {
	const record = recordValue(value);
	if (record.kind === "valid")
		return {
			kind: "valid",
			input: stringField(record, "input"),
			expectedOutput: stringField(record, "expectedOutput"),
		};
	if (record.kind !== "invalid_input") throw invalidResponse();
	switch (record.reason) {
		case "data_not_object":
		case "input_missing":
		case "input_not_string":
		case "expected_output_missing":
		case "expected_output_not_string":
			return { kind: "invalid_input", reason: record.reason };
		case "field_too_large":
			if (record.field !== "input" && record.field !== "expected_output") throw invalidResponse();
			return { kind: "invalid_input", reason: "field_too_large", field: record.field };
		default:
			throw invalidResponse();
	}
}

function parseComparisonResult(value: unknown): EvaluationComparisonReadResult {
	const record = recordValue(value);
	if (record.kind !== "comparison" || record.remoteCompletion !== "not_asserted") throw invalidResponse();
	const comparison = recordValue(record.comparison);
	if (comparison.resultsSource !== "local_run_record" || comparison.remoteVerification !== "association_only")
		throw invalidResponse();
	const columns = arrayValue(comparison.columns).map((entry) => {
		const column = recordValue(entry);
		const accuracy = column.accuracy;
		if (
			accuracy !== null &&
			(typeof accuracy !== "number" || !Number.isFinite(accuracy) || accuracy < 0 || accuracy > 1)
		)
			throw invalidResponse();
		return {
			runId: uuidField(column, "runId"),
			experimentId: uuidField(column, "experimentId"),
			aggregate: parseRunState(column.aggregate),
			accuracy,
			scoredCount: countField(column, "scoredCount"),
			errorCount: countField(column, "errorCount"),
			cancelledCount: countField(column, "cancelledCount"),
			interruptedCount: countField(column, "interruptedCount"),
			pendingCount: countField(column, "pendingCount"),
			runningCount: countField(column, "runningCount"),
		};
	});
	const rows = arrayValue(comparison.rows).map((entry) => {
		const row = recordValue(entry);
		return {
			sampleId: nonEmptyStringField(row, "sampleId"),
			validation: parseValidation(row.validation),
			cells: arrayValue(row.cells).map((cellValue) => {
				const cell = recordValue(cellValue);
				let association: EvaluationComparisonReadResult["comparison"]["rows"][number]["cells"][number]["association"];
				if (cell.association === "matched") association = "matched";
				else if (cell.association === "missing") association = "missing";
				else throw invalidResponse();
				return {
					runId: uuidField(cell, "runId"),
					association,
					state: parseItemState(cell.state),
				};
			}),
		};
	});
	const parents = arrayValue(record.parents).map((entry) => {
		const parent = recordValue(entry);
		let status: EvaluationComparisonReadResult["parents"][number]["status"];
		if (parent.status === "running") status = "running";
		else if (parent.status === "completed") status = "completed";
		else if (parent.status === "cancelled") status = "cancelled";
		else if (parent.status === "failed") status = "failed";
		else throw invalidResponse();
		return {
			runId: uuidField(parent, "runId"),
			experimentId: uuidField(parent, "experimentId"),
			status,
		};
	});
	return {
		kind: "comparison",
		comparison: {
			resultsSource: "local_run_record",
			remoteVerification: "association_only",
			snapshotId: hashField(comparison, "snapshotId"),
			contentHash: hashField(comparison, "contentHash"),
			columns,
			rows,
		},
		parents,
		remoteCompletion: "not_asserted",
	};
}

function recordValue(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) throw invalidResponse();
	return value;
}

function arrayValue(value: unknown): unknown[] {
	if (!Array.isArray(value)) throw invalidResponse();
	return value;
}

function stringField(record: Record<string, unknown>, key: string): string {
	const value = record[key];
	if (typeof value !== "string") throw invalidResponse();
	return value;
}

function nonEmptyStringField(record: Record<string, unknown>, key: string): string {
	const value = stringField(record, key);
	if (!value) throw invalidResponse();
	return value;
}

function nonEmptyString(value: unknown): string {
	if (typeof value !== "string" || !value) throw invalidResponse();
	return value;
}

function uuidField(record: Record<string, unknown>, key: string): string {
	const value = record[key];
	if (!isUuid(value)) throw invalidResponse();
	return value;
}

function hashField(record: Record<string, unknown>, key: string): string {
	const value = record[key];
	if (!isHash(value)) throw invalidResponse();
	return value;
}

function countField(record: Record<string, unknown>, key: string): number {
	const value = record[key];
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw invalidResponse();
	return value;
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
	if (!Object.hasOwn(record, key)) return undefined;
	return stringField(record, key);
}

function parseTarget(value: unknown): EvaluationTarget {
	const record = recordValue(value);
	return { url: nonEmptyStringField(record, "url"), workspace: nonEmptyStringField(record, "workspace") };
}

function isUuid(value: unknown): value is string {
	return typeof value === "string" && uuidPattern.test(value);
}

function isUuidV4(value: unknown): value is string {
	return typeof value === "string" && uuidV4Pattern.test(value);
}

function isHash(value: unknown): value is string {
	return typeof value === "string" && hashPattern.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
	const keys = Object.keys(value);
	return keys.length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}

function sameTarget(left: { url: string; workspace: string }, right: { url: string; workspace: string }): boolean {
	return left.url === right.url && left.workspace === right.workspace;
}

function sameConfiguration(
	left: EvaluationConfigurationStatus | undefined,
	right: EvaluationConfigurationStatus,
): boolean {
	if (!left || left.kind !== right.kind) return false;
	switch (left.kind) {
		case "disabled":
			return true;
		case "unavailable":
			return right.kind === "unavailable" && left.error === right.error;
		case "configured":
			return (
				right.kind === "configured" &&
				sameTarget(left.target, right.target) &&
				left.publicationProjectName === right.publicationProjectName
			);
	}
}

function sameStoredTaskSet(left: StoredEvaluationTaskSet, right: StoredEvaluationTaskSet): boolean {
	return (
		left.taskSetId === right.taskSetId &&
		left.contentHash === right.contentHash &&
		left.name === right.name &&
		sameTaskSetSamples(left.samples, right.samples)
	);
}

function sameTaskSetSamples(
	left: readonly { sampleId: string; input: string; expectedOutput: string }[],
	right: readonly { sampleId: string; input: string; expectedOutput: string }[],
): boolean {
	return (
		left.length === right.length &&
		left.every((sample, index) => {
			const other = right[index];
			return (
				other !== undefined &&
				sample.sampleId === other.sampleId &&
				sample.input === other.input &&
				sample.expectedOutput === other.expectedOutput
			);
		})
	);
}

function replaceSummary(summaries: EvaluationRunSummary[], next: EvaluationRunSummary): EvaluationRunSummary[] {
	const existingIndex = summaries.findIndex((summary) => summary.runId === next.runId);
	if (existingIndex < 0) return [next, ...summaries];
	return summaries.map((summary, index) => (index === existingIndex ? next : summary));
}

function isActiveRun(detail: EvaluationRunDetail | undefined): boolean {
	return (
		detail?.summary.kind === "ready" &&
		(detail.summary.state.kind === "pending" || detail.summary.state.kind === "running")
	);
}

function isReadOperation(operation: EvaluationOperation): boolean {
	switch (operation.kind) {
		case "refreshing":
		case "loading_versions":
		case "preflighting":
		case "restoring_start":
		case "loading_run":
		case "comparing":
			return true;
		case "idle":
		case "saving_task_set":
		case "previewing_publication":
		case "publishing":
		case "reconciling_publication":
		case "starting":
		case "cancelling_run":
		case "resuming_run":
		case "finalizing_run":
			return false;
	}
}

function validateDraft(name: string, samples: readonly EvaluationDraftSample[]): string | undefined {
	if (!name) return "请输入任务集名称。";
	if (new TextEncoder().encode(name).byteLength > taskSetFieldLimitBytes) return "任务集名称不能超过 8 KiB。";
	if (!samples.length) return "至少需要一个样本。";
	if (samples.length > taskSetSampleLimit) return "任务集不能超过 200 个样本。";
	const ids = new Set<string>();
	const completeSamples: { sampleId: string; input: string; expectedOutput: string }[] = [];
	for (const sample of samples) {
		if (!sample.sampleId) return "每个样本都需要 ID。";
		if (sample.expectedOutput === undefined) return "请填写期望输出，或明确标记为空答案。";
		for (const value of [sample.sampleId, sample.input, sample.expectedOutput]) {
			if (new TextEncoder().encode(value).byteLength > taskSetFieldLimitBytes) return "每个字段不能超过 8 KiB。";
		}
		if (ids.has(sample.sampleId)) return "样本 ID 不能重复。";
		ids.add(sample.sampleId);
		completeSamples.push({ sampleId: sample.sampleId, input: sample.input, expectedOutput: sample.expectedOutput });
	}
	const taskSet = { schemaVersion: 1, name, samples: completeSamples };
	if (new TextEncoder().encode(JSON.stringify(taskSet)).byteLength > taskSetLimitBytes)
		return "任务集不能超过 8 MiB。";
	return undefined;
}

function loopbackUrl(value: string): string | undefined {
	try {
		const url = new URL(value);
		if (
			url.protocol !== "http:" ||
			url.username ||
			url.password ||
			!new Set(["localhost", "127.0.0.1", "[::1]"]).has(url.hostname.toLowerCase())
		)
			return undefined;
		return url.href;
	} catch {
		return undefined;
	}
}
