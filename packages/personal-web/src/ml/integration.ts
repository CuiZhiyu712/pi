// Owns explicit, recoverable Label Studio synchronization and immutable annotation versions.

import { createHash, randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { link, lstat, mkdir, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AnnotationVersionQuota } from "./annotation-quota.ts";
import { annotationVersionId, type StoredAnnotationSource, type StoredAnnotationVersion } from "./annotations.ts";
import { readLabelStudioConfig } from "./config.ts";
import { DatasetStore } from "./datasets.ts";
import type {
	MlAnnotationRow,
	MlAnnotationValue,
	MlAnnotationVersion,
	MlAnnotationVersionSummary,
	MlDatasetView,
	MlPendingOperation,
	MlPlatformStatus,
	MlSyncPreview,
	MlSyncState,
	MlSyncTarget,
	MlTaskMapEntry,
} from "./integration-types.ts";
import { LabelStudioClient, parseLabelStudioTaskMarker } from "./label-studio.ts";
import type {
	LabelStudioAnnotation,
	LabelStudioConfig,
	LabelStudioIdentity,
	LabelStudioImportTask,
	LabelStudioProject,
	LabelStudioProjectInput,
	LabelStudioTask,
} from "./platform-types.ts";
import { MLPlatformError } from "./platform-types.ts";
import type { MlDataset } from "./types.ts";
import { MlDataError } from "./types.ts";

const operationIdPattern = /^[a-f0-9]{64}$/;
const requestLimit = 2 * 1024 * 1024;
const operationLimit = 3 * 1024 * 1024;
const platformDeadlineMs = 30_000;
const annotationConcurrency = 8;
const annotationPerTaskLimit = 100;
const annotationResultLimit = 5000;
const annotationByteLimit = 8 * 1024 * 1024;
const annotationFileLimit = 10 * 1024 * 1024;
const projectTitleMaxCodePoints = 50;
const projectTitlePrefix = "Personal ML: ";
const operationStates = [
	"00-prepared-project.json",
	"10-submitted-project.json",
	"20-uncertain-project.json",
	"25-rejected-project.json",
	"30-prepared-tasks.json",
	"40-submitted-tasks.json",
	"50-uncertain-tasks.json",
	"55-rejected-tasks.json",
	"60-confirmed.json",
] as const;
const safeStateReasons = [
	"Previous write requires reconciliation",
	"Project write claim already exists",
	"Created project could not be verified",
	"Created project requires reconciliation",
	"Task import claim already exists",
	"Imported tasks could not be verified",
	"Imported tasks require reconciliation",
	"Project marker is not unique",
	"Project requires reconciliation",
	"Dataset changed after submission",
	"Label Studio project changed",
	"Task markers are incomplete or ambiguous",
	"Tasks require reconciliation",
	"Project creation requires reconciliation",
	"Task import requires reconciliation",
	"Project creation was rejected by Label Studio",
	"Task import was rejected by Label Studio",
];

interface StoredState {
	version: 1;
	updatedAt: string;
	state: NonLocalSyncState;
}

type NonLocalSyncState = Exclude<MlSyncState, { kind: "local" }>;

interface StoredPreview {
	version: 2;
	preview: MlSyncPreview;
	retryOf: string | null;
	projectMarkerId: string;
	priorTaskMap: MlTaskMapEntry[];
}

interface StoredActiveOperation {
	version: 1;
	datasetId: string;
	operationId: string;
}

interface OperationRecord extends StoredPreview {
	fullPreview: MlSyncPreview;
	state: NonLocalSyncState;
}

interface AttemptClaim {
	owner: string;
}

interface ImportedTaskMatch {
	valid: boolean;
	complete: boolean;
	taskMap: MlTaskMapEntry[];
	missingTasks: LabelStudioImportTask[];
}

/** Carries a safe local ML boundary status without exposing platform responses or credentials. */
export class MlIntegrationError extends Error {
	readonly status: 400 | 404 | 409 | 413 | 500 | 503;

	constructor(status: 400 | 404 | 409 | 413 | 500 | 503, message: string) {
		super(message);
		this.name = "MlIntegrationError";
		this.status = status;
	}
}

/** Owns local ML data and opt-in Label Studio workflows without coupling chat startup to the service. */
export class MlIntegration {
	private readonly agentDir: string;
	private readonly store: DatasetStore;
	private readonly root: string;
	private readonly annotationQuota: AnnotationVersionQuota;
	private config: LabelStudioConfig | null;
	private configurationError: string | undefined;
	private closing = false;
	private readonly inFlight = new Set<Promise<unknown>>();
	private readonly syncPending = new Map<string, Promise<MlSyncState>>();
	private readonly reconcilePending = new Map<string, Promise<MlSyncState>>();
	private readonly annotationPending = new Map<string, Promise<MlAnnotationVersion>>();

	private constructor(agentDir: string, config: LabelStudioConfig | null, configurationError?: string) {
		this.agentDir = agentDir;
		this.store = new DatasetStore(agentDir);
		this.root = join(agentDir, "ml", "label-studio");
		this.annotationQuota = new AnnotationVersionQuota(join(this.root, "annotations"));
		this.config = config;
		this.configurationError = configurationError;
	}

	/** Load optional server-owned configuration; malformed platform settings never block local dataset work. */
	static async create(agentDir: string): Promise<MlIntegration> {
		try {
			return new MlIntegration(agentDir, await readLabelStudioConfig(agentDir));
		} catch (error) {
			const message = error instanceof MLPlatformError ? error.message : "Unable to read Label Studio configuration";
			return new MlIntegration(agentDir, null, message);
		}
	}

	/** Validate and persist a local dataset independently from external platforms. */
	createDataset(input: unknown): Promise<MlDataset> {
		return this.run(() => this.store.create(input));
	}

	/** Read one locally stored dataset. */
	dataset(id: string): Promise<MlDataset> {
		return this.run(() => this.store.read(id));
	}

	/** List saved datasets with the state selected by the latest explicit preview intent. */
	list(): Promise<MlDatasetView[]> {
		return this.run(async () => {
			const datasets = await this.store.list();
			const pendingByDataset = await this.pendingOperationsByDataset(new Set(datasets.map((dataset) => dataset.id)));
			const views: MlDatasetView[] = [];
			for (const dataset of datasets) {
				let sync: MlSyncState;
				try {
					sync = (await this.activeOperationForDataset(dataset.id))?.state ?? {
						kind: "local",
						datasetId: dataset.id,
					};
				} catch {
					// Corrupt synchronization metadata does not hide validated local datasets.
					sync = { kind: "local", datasetId: dataset.id };
				}
				views.push({
					dataset,
					sync,
					annotationVersions: await this.listAnnotationSummaries(dataset.id),
					pendingOperations: pendingByDataset.get(dataset.id) ?? [],
				});
			}
			return views;
		});
	}

	private async pendingOperationsByDataset(
		datasetIds: ReadonlySet<string>,
	): Promise<Map<string, MlPendingOperation[]>> {
		const pendingByDataset = new Map<string, MlPendingOperation[]>();
		let directories: Dirent[];
		try {
			directories = await readdir(join(this.root, "operations"), { withFileTypes: true });
		} catch {
			return pendingByDataset;
		}
		for (const directory of directories) {
			if (!directory.isDirectory() || !operationIdPattern.test(directory.name)) continue;
			try {
				const stored = await this.readStoredPreview(directory.name);
				if (!stored || !datasetIds.has(stored.preview.datasetId)) continue;
				const state = await this.stateFor(directory.name);
				if (
					state.datasetId !== stored.preview.datasetId ||
					!sameTarget(state.target, stored.preview.target) ||
					(state.kind !== "submitted" && state.kind !== "uncertain")
				)
					continue;
				const pending = pendingByDataset.get(state.datasetId) ?? [];
				pending.push(state);
				pendingByDataset.set(state.datasetId, pending);
			} catch {
				// Malformed synchronization sidecars never hide local datasets.
			}
		}
		for (const pending of pendingByDataset.values())
			pending.sort((left, right) => left.operationId.localeCompare(right.operationId));
		return pendingByDataset;
	}

	/** Check Label Studio liveness and authenticated account identity on demand. */
	status(): Promise<MlPlatformStatus> {
		return this.run(async () => {
			await this.refreshConfig();
			if (!this.config)
				return this.configurationError
					? { kind: "unavailable", error: this.configurationError }
					: { kind: "disabled" };
			const config = this.config;
			const client = this.client(config);
			try {
				await client.health();
				const identity = await client.identity();
				return { kind: "ready", ...targetFrom(config, identity) };
			} catch (error) {
				const kind =
					error instanceof MLPlatformError && error.kind === "unauthenticated" ? "unauthenticated" : "unavailable";
				return { kind, url: config.url, error: safePlatformMessage(error) };
			}
		});
	}

	/** Build and durably store the exact remote request after a read-only identity check. */
	preview(datasetId: string): Promise<MlSyncPreview> {
		return this.run(async () => {
			await this.refreshConfig();
			const config = this.requireConfig();
			const dataset = await this.store.read(datasetId);
			const client = this.client(config);
			await client.health();
			const target = targetFrom(config, await client.identity());
			const initialId = consentId(target, datasetId);
			const active = await this.activeOperationForDataset(datasetId);
			if (active && sameTarget(active.preview.target, target) && active.state.kind !== "rejected")
				return active.preview;
			const latest = await this.latestOperationForTarget(dataset, target, initialId);
			if (latest) {
				if (latest.state.kind === "rejected")
					return this.previewRetry(dataset, target, latest, latest.state, client);
				await this.writeActiveOperation(datasetId, latest.preview.previewId);
				return latest.preview;
			}
			const preview = buildPreview(dataset, target, initialId);
			const stored: StoredPreview = {
				version: 2,
				preview,
				retryOf: null,
				projectMarkerId: initialId,
				priorTaskMap: [],
			};
			await this.persistPreview(stored, preparedProjectState(preview));
			return preview;
		});
	}

	/** Submit only the currently prepared stage; each POST has a permanent cross-process claim. */
	sync(previewId: string): Promise<MlSyncState> {
		if (!operationIdPattern.test(previewId)) return Promise.reject(new MlDataError(404, "Unknown ML preview"));
		const existing = this.syncPending.get(previewId);
		if (existing) return existing;
		const operation = this.run(() => this.syncOnce(previewId)).finally(() => this.syncPending.delete(previewId));
		this.syncPending.set(previewId, operation);
		return operation;
	}

	/** Resolve an uncertain write with bounded read-only project or task checks. */
	reconcile(operationId: string): Promise<MlSyncState> {
		if (!operationIdPattern.test(operationId)) return Promise.reject(new MlDataError(404, "Unknown ML operation"));
		const existing = this.reconcilePending.get(operationId);
		if (existing) return existing;
		const operation = this.run(() => this.reconcileOnce(operationId)).finally(() =>
			this.reconcilePending.delete(operationId),
		);
		this.reconcilePending.set(operationId, operation);
		return operation;
	}

	/** Pull validated Label Studio annotations into a new immutable local version. */
	annotations(datasetId: string): Promise<MlAnnotationVersion> {
		if (!operationIdPattern.test(datasetId)) return Promise.reject(new MlDataError(404, "Unknown dataset"));
		const existing = this.annotationPending.get(datasetId);
		if (existing) return existing;
		const operation = this.run(() => this.pullAnnotations(datasetId)).finally(() =>
			this.annotationPending.delete(datasetId),
		);
		this.annotationPending.set(datasetId, operation);
		return operation;
	}

	/** Read one existing immutable annotation version without refreshing the platform. */
	annotationVersion(datasetId: string, versionId: string): Promise<MlAnnotationVersion> {
		return this.run(() => this.readAnnotationVersion(datasetId, versionId));
	}

	/** Stop accepting work and wait for all finite operations already in flight. */
	async settle(): Promise<void> {
		this.closing = true;
		while (this.inFlight.size) await Promise.allSettled([...this.inFlight]);
	}

	private run<T>(operation: () => Promise<T>): Promise<T> {
		if (this.closing) return Promise.reject(new MlIntegrationError(503, "ML integration is closing"));
		const promise = Promise.resolve().then(operation);
		this.inFlight.add(promise);
		void promise.finally(() => this.inFlight.delete(promise)).catch(() => {});
		return promise;
	}

	private async previewRetry(
		dataset: MlDataset,
		target: MlSyncTarget,
		rejected: OperationRecord,
		rejectedState: Extract<MlSyncState, { kind: "rejected" }>,
		client: LabelStudioClient,
	): Promise<MlSyncPreview> {
		const retryOf = rejected.preview.previewId;
		const previewId = retryId(target, dataset.manifest.id, retryOf);
		const existing = await this.readStoredPreview(previewId);
		if (existing) {
			const operation = await this.readOperation(previewId);
			await this.writeActiveOperation(dataset.manifest.id, previewId);
			return operation.preview;
		}
		const projectMarkerId = rejectedState.stage === "tasks" ? rejected.projectMarkerId : previewId;
		const fullPreview = buildPreview(dataset, target, projectMarkerId);
		const preview: MlSyncPreview = { ...fullPreview, previewId };
		let priorTaskMap: MlTaskMapEntry[] = [];
		let nextState = preparedProjectState(preview);
		if (rejectedState.stage === "tasks") {
			const project = await client.project(rejectedState.projectId);
			if (!matchesProject(project, rejected.preview, target))
				throw new MlIntegrationError(409, "Label Studio project changed; create a new preview");
			const remoteTasks = await client.tasks(rejectedState.projectId);
			const match = matchTaskSubset(remoteTasks, fullPreview, rejectedState.projectId);
			if (!match.valid)
				throw new MlIntegrationError(409, "Existing Label Studio tasks are ambiguous; resolve them first");
			priorTaskMap = match.taskMap;
			nextState = {
				kind: "prepared",
				stage: "tasks",
				operationId: previewId,
				datasetId: dataset.manifest.id,
				target,
				projectId: rejectedState.projectId,
			};
			preview.tasks = match.missingTasks;
			preview.project = rejected.preview.project;
		}
		const stored: StoredPreview = { version: 2, preview, retryOf, projectMarkerId, priorTaskMap };
		await this.persistPreview(stored, nextState);
		return preview;
	}

	private async persistPreview(stored: StoredPreview, state: NonLocalSyncState): Promise<void> {
		const preview = stored.preview;
		const bytes = Buffer.byteLength(JSON.stringify({ project: preview.project, tasks: preview.tasks }), "utf8");
		if (bytes > requestLimit) throw new MlIntegrationError(413, "Label Studio request exceeds the 2 MiB limit");
		const directory = this.operationDirectory(preview.previewId);
		await mkdir(directory, { recursive: true, mode: 0o700 });
		const path = join(directory, "preview.json");
		const created = await publishImmutable(path, JSON.stringify(stored));
		if (!created) {
			const existing = await this.readStoredPreview(preview.previewId);
			if (!existing || !sameStoredPreview(existing, stored))
				throw new MlIntegrationError(409, "Conflicting ML preview intent");
		}
		await this.writeState(preview.previewId, state);
		await this.writeActiveOperation(preview.datasetId, preview.previewId);
	}

	private async activeOperationForDataset(datasetId: string): Promise<OperationRecord | null> {
		const operationId = await this.readActiveOperationId(datasetId);
		if (!operationId) return null;
		const operation = await this.readOperation(operationId);
		if (operation.preview.datasetId !== datasetId)
			throw new MlIntegrationError(500, "Active ML synchronization pointer is invalid");
		return operation;
	}

	private async latestOperationForTarget(
		dataset: MlDataset,
		target: MlSyncTarget,
		initialId: string,
	): Promise<OperationRecord | null> {
		let operationId = initialId;
		let latest: OperationRecord | null = null;
		while (await this.readStoredPreview(operationId)) {
			const operation = await this.readOperation(operationId);
			latest = operation;
			if (operation.state.kind !== "rejected") return operation;
			operationId = retryId(target, dataset.manifest.id, operationId);
		}
		return latest;
	}

	private async readActiveOperationId(datasetId: string): Promise<string | null> {
		const path = activeOperationPath(this.root, datasetId);
		try {
			const info = await lstat(path);
			if (!info.isFile() || info.size > 4096) throw new Error();
			const value: unknown = JSON.parse(await readFile(path, "utf8"));
			if (!isStoredActiveOperation(value, datasetId)) throw new Error();
			return value.operationId;
		} catch (error) {
			if (hasErrorCode(error, "ENOENT")) return null;
			throw new MlIntegrationError(500, "Active ML synchronization pointer is invalid");
		}
	}

	private async writeActiveOperation(datasetId: string, operationId: string): Promise<void> {
		const path = activeOperationPath(this.root, datasetId);
		const directory = join(this.root, "active");
		const temporary = `${path}.${randomUUID()}.tmp`;
		const content: StoredActiveOperation = { version: 1, datasetId, operationId };
		try {
			await mkdir(directory, { recursive: true, mode: 0o700 });
			await writeFile(temporary, JSON.stringify(content), { flag: "wx", mode: 0o600 });
			await rename(temporary, path);
		} catch {
			throw new MlIntegrationError(500, "Active ML synchronization pointer could not be stored");
		} finally {
			await rm(temporary, { force: true }).catch(() => undefined);
		}
	}

	private async syncOnce(operationId: string): Promise<MlSyncState> {
		const record = await this.readOperation(operationId);
		const dataset = await this.store.read(record.preview.datasetId);
		if (!previewMatchesDataset(record, dataset, record.fullPreview))
			throw new MlIntegrationError(409, "Dataset changed; create a new Label Studio preview");
		await this.refreshConfig();
		const client = this.client();
		await this.assertCurrentTarget(client, record.preview.target);
		let state = await this.stateFor(operationId);
		if (state.kind === "confirmed" || state.kind === "rejected") return state;
		if (state.kind === "submitted") {
			state = await this.writeState(operationId, uncertainState(state, "Previous write requires reconciliation"));
			return this.reconcileLoaded(operationId, record, state, client);
		}
		if (state.kind === "uncertain") return this.reconcileLoaded(operationId, record, state, client);
		if (state.stage === "project") return this.submitProject(operationId, record, client, state);
		return this.submitTasks(operationId, record, client, state);
	}

	private async submitProject(
		operationId: string,
		record: OperationRecord,
		client: LabelStudioClient,
		state: Extract<MlSyncState, { kind: "prepared"; stage: "project" }>,
	): Promise<MlSyncState> {
		const preview = record.preview;
		const submitted: MlSyncState = { ...state, kind: "submitted" };
		await this.writeState(operationId, submitted);
		const claim = await this.claim(operationId, "project");
		if (!claim) {
			const uncertain = await this.writeState(
				operationId,
				uncertainState(submitted, "Project write claim already exists"),
			);
			return this.reconcileLoaded(operationId, record, uncertain, client);
		}
		let created: LabelStudioProject;
		try {
			created = await client.createProject(projectInput(preview));
		} catch (error) {
			if (isPlatformError(error) && error.writeOutcome === "not-sent") {
				await this.releaseClaim(operationId, "project", claim.owner);
				await this.writeState(operationId, state);
				throw integrationPlatformError(error);
			}
			return this.writeState(operationId, failedWriteState(submitted, error, "Project creation"));
		}
		try {
			const verified = await client.project(created.id);
			if (!matchesProject(verified, preview, preview.target))
				return this.writeState(operationId, uncertainState(submitted, "Created project could not be verified"));
			return this.writeState(operationId, {
				kind: "prepared",
				stage: "tasks",
				operationId,
				datasetId: preview.datasetId,
				target: preview.target,
				projectId: verified.id,
			});
		} catch {
			return this.writeState(operationId, uncertainState(submitted, "Created project requires reconciliation"));
		}
	}

	private async submitTasks(
		operationId: string,
		record: OperationRecord,
		client: LabelStudioClient,
		state: Extract<MlSyncState, { kind: "prepared"; stage: "tasks" }>,
	): Promise<MlSyncState> {
		const preview = record.preview;
		const fullPreview = record.fullPreview;
		const dataset = await this.store.read(preview.datasetId);
		if (!previewMatchesDataset(record, dataset, fullPreview))
			throw new MlIntegrationError(409, "Dataset changed; create a new Label Studio preview");
		const project = await client.project(state.projectId);
		if (!matchesProject(project, preview, preview.target))
			throw new MlIntegrationError(409, "Label Studio project changed; create a new preview");
		const existingTasks = await client.tasks(state.projectId);
		const existingMatch = matchTaskSubset(existingTasks, fullPreview, state.projectId);
		if (
			!existingMatch.valid ||
			!sameTaskMap(existingMatch.taskMap, record.priorTaskMap) ||
			!sameTasks(existingMatch.missingTasks, preview.tasks)
		)
			throw new MlIntegrationError(409, "Label Studio tasks changed; create a new preview");
		if (preview.tasks.length === 0) {
			if (!existingMatch.complete)
				throw new MlIntegrationError(409, "Label Studio tasks are incomplete; create a new preview");
			return this.writeState(operationId, {
				kind: "confirmed",
				operationId,
				datasetId: preview.datasetId,
				target: preview.target,
				projectId: state.projectId,
				taskMap: existingMatch.taskMap,
			});
		}
		const submitted: MlSyncState = { ...state, kind: "submitted" };
		await this.writeState(operationId, submitted);
		const claim = await this.claim(operationId, "tasks");
		if (!claim) {
			const uncertain = await this.writeState(
				operationId,
				uncertainState(submitted, "Task import claim already exists"),
			);
			return this.reconcileLoaded(operationId, record, uncertain, client);
		}
		let responseTaskIds: number[];
		try {
			responseTaskIds = await client.importTasks(state.projectId, preview.tasks);
		} catch (error) {
			if (isPlatformError(error) && error.writeOutcome === "not-sent") {
				await this.releaseClaim(operationId, "tasks", claim.owner);
				await this.writeState(operationId, state);
				throw integrationPlatformError(error);
			}
			return this.writeState(operationId, failedWriteState(submitted, error, "Task import"));
		}
		try {
			const remoteTasks = await client.tasks(state.projectId);
			const match = matchTaskSubset(remoteTasks, fullPreview, state.projectId);
			const sentSamples = new Set(preview.tasks.map((task) => task.data.sample_id));
			const importedTaskIds = match.taskMap
				.filter((entry) => sentSamples.has(entry.sampleId))
				.map((entry) => entry.taskId);
			if (!match.valid || !match.complete || !sameNumberSet(responseTaskIds, importedTaskIds))
				return this.writeState(operationId, uncertainState(submitted, "Imported tasks could not be verified"));
			return this.writeState(operationId, {
				kind: "confirmed",
				operationId,
				datasetId: preview.datasetId,
				target: preview.target,
				projectId: state.projectId,
				taskMap: match.taskMap,
			});
		} catch {
			return this.writeState(operationId, uncertainState(submitted, "Imported tasks require reconciliation"));
		}
	}

	private async reconcileOnce(operationId: string): Promise<MlSyncState> {
		const record = await this.readOperation(operationId);
		const dataset = await this.store.read(record.preview.datasetId);
		if (!previewMatchesDataset(record, dataset, record.fullPreview))
			throw new MlIntegrationError(409, "Dataset changed; create a new Label Studio preview");
		await this.refreshConfig();
		const client = this.client();
		await this.assertCurrentTarget(client, record.preview.target);
		const state = await this.stateFor(operationId);
		return this.reconcileLoaded(operationId, record, state, client);
	}

	private async reconcileLoaded(
		operationId: string,
		record: OperationRecord,
		state: NonLocalSyncState,
		client: LabelStudioClient,
	): Promise<MlSyncState> {
		const preview = record.preview;
		if (state.kind === "submitted") {
			const uncertain = await this.writeState(
				operationId,
				uncertainState(state, "Previous write requires reconciliation"),
			);
			return this.reconcileLoaded(operationId, record, uncertain, client);
		}
		if (state.kind !== "uncertain") return state;
		if (state.stage === "project") {
			let matches: LabelStudioProject[];
			try {
				matches = (await client.listProjects()).filter((project) =>
					matchesProject(project, preview, preview.target),
				);
			} catch {
				return state;
			}
			if (matches.length !== 1)
				return this.writeState(operationId, uncertainState(state, "Project marker is not unique"));
			try {
				const verified = await client.project(matches[0].id);
				if (!matchesProject(verified, preview, preview.target))
					return this.writeState(operationId, uncertainState(state, "Project marker is not unique"));
				return this.writeState(operationId, {
					kind: "prepared",
					stage: "tasks",
					operationId,
					datasetId: preview.datasetId,
					target: preview.target,
					projectId: verified.id,
				});
			} catch {
				return this.writeState(operationId, uncertainState(state, "Project requires reconciliation"));
			}
		}
		const dataset = await this.store.read(preview.datasetId);
		if (!previewMatchesDataset(record, dataset, record.fullPreview))
			return this.writeState(operationId, uncertainState(state, "Dataset changed after submission"));
		try {
			const project = await client.project(state.projectId);
			if (!matchesProject(project, preview, preview.target))
				return this.writeState(operationId, uncertainState(state, "Label Studio project changed"));
			const tasks = await client.tasks(state.projectId);
			const match = matchTaskSubset(tasks, record.fullPreview, state.projectId);
			if (!match.valid || !match.complete)
				return this.writeState(operationId, uncertainState(state, "Task markers are incomplete or ambiguous"));
			return this.writeState(operationId, {
				kind: "confirmed",
				operationId,
				datasetId: preview.datasetId,
				target: preview.target,
				projectId: state.projectId,
				taskMap: match.taskMap,
			});
		} catch {
			return this.writeState(operationId, uncertainState(state, "Tasks require reconciliation"));
		}
	}

	private async pullAnnotations(datasetId: string): Promise<MlAnnotationVersion> {
		await this.refreshConfig();
		const config = this.requireConfig();
		const dataset = await this.store.read(datasetId);
		const record = await this.confirmedOperation(datasetId, config);
		const client = this.client(config);
		await this.assertCurrentTarget(client, record.preview.target);
		const state = await this.stateFor(record.preview.previewId);
		if (state.kind !== "confirmed") throw new MlIntegrationError(409, "Dataset sync is not confirmed");
		if (!previewMatchesDataset(record, dataset, record.fullPreview))
			throw new MlIntegrationError(409, "Dataset changed; create a new preview");
		const project = await client.project(state.projectId);
		if (!matchesProject(project, record.preview, record.preview.target))
			throw new MlIntegrationError(409, "Label Studio project changed; reconcile the dataset first");
		const tasks = await client.tasks(state.projectId);
		const match = matchTaskSubset(tasks, record.fullPreview, state.projectId);
		if (!match.valid || !match.complete || !sameTaskMap(match.taskMap, state.taskMap))
			throw new MlIntegrationError(409, "Label Studio task mapping changed; reconcile the dataset first");
		const taskById = new Map(tasks.map((task) => [task.id, task]));
		const rows: MlAnnotationRow[] = [];
		const sources: StoredAnnotationSource[] = [];
		let annotationCount = 0;
		let bytes = 0;
		let nextIndex = 0;
		const annotationsByRow: (MlAnnotationValue[] | undefined)[] = new Array(match.taskMap.length);
		const workers = Math.min(annotationConcurrency, match.taskMap.length);
		const pullWorker = async (): Promise<void> => {
			while (true) {
				const index = nextIndex++;
				const mapped = match.taskMap[index];
				if (!mapped) return;
				const task = taskById.get(mapped.taskId);
				if (!task) throw invalidAnnotationResponse();
				const annotations = await client.annotations(mapped.taskId);
				annotationCount += annotations.length;
				if (annotationCount > annotationResultLimit)
					throw new MlIntegrationError(413, "Annotation snapshot exceeds the item limit");
				const parsed = parseTaskAnnotations(annotations, mapped.taskId, state.projectId, dataset.manifest.classes);
				annotationsByRow[index] = parsed.values;
				sources.push(...parsed.sources);
				bytes += Buffer.byteLength(JSON.stringify(parsed), "utf8");
				if (bytes > annotationByteLimit)
					throw new MlIntegrationError(413, "Annotation snapshot exceeds the size limit");
			}
		};
		const outcomes = await Promise.allSettled(Array.from({ length: workers }, () => pullWorker()));
		const failed = outcomes.find((outcome) => outcome.status === "rejected");
		if (failed?.status === "rejected") {
			if (failed.reason instanceof MlIntegrationError || failed.reason instanceof MLPlatformError)
				throw failed.reason;
			throw new MlIntegrationError(500, "Label Studio annotations could not be validated");
		}
		for (let index = 0; index < match.taskMap.length; index++) {
			const mapped = match.taskMap[index];
			const task = mapped ? taskById.get(mapped.taskId) : undefined;
			const values = annotationsByRow[index];
			if (!mapped || !task || !values) throw invalidAnnotationResponse();
			const marker = parseLabelStudioTaskMarker(task);
			const labels = [...new Set(values.map((value) => value.label))];
			const common = {
				sampleId: mapped.sampleId,
				taskId: mapped.taskId,
				...(marker?.split === undefined ? {} : { split: marker.split }),
			};
			if (labels.length === 0) rows.push({ ...common, status: "unlabeled", annotations: [] });
			else if (labels.length === 1)
				rows.push({ ...common, status: "consistent", resolvedLabel: labels[0], annotations: values });
			else rows.push({ ...common, status: "conflict", annotations: values });
		}
		if (new Set(sources.map((source) => source.annotationId)).size !== sources.length)
			throw invalidAnnotationResponse();
		const orderedSources = sources.sort(
			(left, right) => left.taskId - right.taskId || left.annotationId - right.annotationId,
		);
		const versionId = annotationVersionId(datasetId, state.projectId, record.preview.previewId, rows, orderedSources);
		let capacity: Awaited<ReturnType<AnnotationVersionQuota["inspect"]>>;
		try {
			capacity = await this.annotationQuota.inspect(datasetId, versionId);
		} catch {
			throw new MlIntegrationError(500, "Annotation history quota is invalid");
		}
		if (capacity.kind === "existing") return this.readAnnotationVersion(datasetId, versionId, dataset);
		if (capacity.kind === "full") throw new MlIntegrationError(413, "Annotation history exceeds the version limit");
		const labeledCount = rows.filter((row) => row.status === "consistent").length;
		const conflictCount = rows.filter((row) => row.status === "conflict").length;
		const version: MlAnnotationVersion = {
			id: versionId,
			datasetId,
			projectId: state.projectId,
			createdAt: new Date().toISOString(),
			labeledCount,
			unlabeledCount: rows.length - labeledCount - conflictCount,
			conflictCount,
			rows,
		};
		const storedVersion: StoredAnnotationVersion = {
			version: 2,
			operationId: record.preview.previewId,
			source: orderedSources,
			annotationVersion: version,
		};
		if (Buffer.byteLength(JSON.stringify(storedVersion), "utf8") > annotationByteLimit)
			throw new MlIntegrationError(413, "Annotation snapshot exceeds the size limit");
		let published: Awaited<ReturnType<AnnotationVersionQuota["publish"]>>;
		try {
			published = await this.annotationQuota.publish(datasetId, versionId, JSON.stringify(storedVersion));
		} catch {
			throw new MlIntegrationError(500, "Annotation snapshot could not be stored");
		}
		if (published.kind === "full") throw new MlIntegrationError(413, "Annotation history exceeds the version limit");
		return this.readAnnotationVersion(datasetId, versionId, dataset);
	}

	private async confirmedOperation(datasetId: string, config: LabelStudioConfig): Promise<OperationRecord> {
		const record = await this.activeOperationForDataset(datasetId);
		if (!record || record.state.kind !== "confirmed")
			throw new MlIntegrationError(409, "Dataset sync is not confirmed");
		if (record.preview.target.url !== config.url)
			throw new MlIntegrationError(409, "Label Studio target changed; create a new preview");
		return record;
	}

	private async listAnnotationSummaries(datasetId: string): Promise<MlAnnotationVersionSummary[]> {
		let dataset: MlDataset;
		let entries: Awaited<ReturnType<AnnotationVersionQuota["entries"]>>;
		try {
			dataset = await this.store.read(datasetId);
			entries = await this.annotationQuota.entries(datasetId);
		} catch {
			return [];
		}
		const summaries: MlAnnotationVersionSummary[] = [];
		for (const entry of entries) {
			try {
				const stored = await this.readStoredAnnotationFile(datasetId, entry.path, dataset);
				const id = stored.annotationVersion.id;
				this.annotationQuota.remember(datasetId, entry.slot, id);
				summaries.push(summaryOf(stored.annotationVersion));
			} catch {
				// Invalid immutable history entries are skipped without loading sibling snapshots concurrently.
			}
		}
		return summaries.sort(
			(left, right) => right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id),
		);
	}

	private async readAnnotationVersion(
		datasetId: string,
		id: string,
		dataset?: MlDataset,
	): Promise<MlAnnotationVersion> {
		if (!operationIdPattern.test(datasetId) || !operationIdPattern.test(id))
			throw new MlDataError(404, "Unknown annotation version");
		let slot: Awaited<ReturnType<AnnotationVersionQuota["pathFor"]>>;
		try {
			slot = await this.annotationQuota.pathFor(datasetId, id);
		} catch {
			throw new MlIntegrationError(500, "Stored annotation version is invalid");
		}
		if (!slot) throw new MlIntegrationError(500, "Stored annotation version is invalid");
		try {
			const source = dataset ?? (await this.store.read(datasetId));
			const stored = await this.readStoredAnnotationFile(datasetId, slot.path, source, id);
			this.annotationQuota.remember(datasetId, slot.slot, id);
			return stored.annotationVersion;
		} catch {
			throw new MlIntegrationError(500, "Stored annotation version is invalid");
		}
	}

	private async readStoredAnnotationFile(
		datasetId: string,
		path: string,
		dataset: MlDataset,
		expectedId?: string,
	): Promise<StoredAnnotationVersion> {
		const info = await lstat(path);
		if (!info.isFile() || info.size > annotationFileLimit) throw new Error();
		const value: unknown = JSON.parse(await readFile(path, "utf8"));
		const id = expectedId ?? storedAnnotationVersionId(value);
		if (!id || !isStoredAnnotationVersion(value, datasetId, id) || !annotationVersionMatchesDataset(value, dataset))
			throw new Error();
		return value;
	}

	private async readStoredPreview(id: string): Promise<StoredPreview | null> {
		const path = join(this.operationDirectory(id), "preview.json");
		try {
			const info = await lstat(path);
			if (!info.isFile() || info.size > operationLimit) throw new Error();
			const value: unknown = JSON.parse(await readFile(path, "utf8"));
			if (!isStoredPreview(value, id)) throw new Error();
			return value;
		} catch (error) {
			if (hasErrorCode(error, "ENOENT")) return null;
			throw new MlIntegrationError(500, "Stored ML preview is invalid");
		}
	}

	private async readOperation(id: string): Promise<OperationRecord> {
		const stored = await this.readStoredPreview(id);
		if (!stored) throw new MlDataError(404, "Unknown ML preview");
		const state = await this.stateFor(id);
		if (state.datasetId !== stored.preview.datasetId || !sameTarget(state.target, stored.preview.target))
			throw new MlIntegrationError(500, "Stored ML operation is invalid");
		const dataset = await this.store.read(stored.preview.datasetId);
		await this.assertProjectMarkerLineage(id, stored, state, dataset);
		let fullPreview = buildPreview(dataset, stored.preview.target, stored.projectMarkerId);
		if (!previewMatchesDataset(stored, dataset, fullPreview)) {
			const legacyTitle = `${projectTitlePrefix}${[...dataset.manifest.name].slice(0, 100).join("")} (${dataset.manifest.id.slice(0, 8)})`;
			if (state.kind !== "rejected" || state.stage !== "project" || stored.preview.project.title !== legacyTitle)
				throw new MlIntegrationError(500, "Stored ML preview does not match its dataset");
			fullPreview = { ...fullPreview, project: { ...fullPreview.project, title: legacyTitle } };
			if (!previewMatchesDataset(stored, dataset, fullPreview))
				throw new MlIntegrationError(500, "Stored ML preview does not match its dataset");
		}
		if (state.kind === "confirmed") {
			if (
				state.taskMap.length !== fullPreview.tasks.length ||
				!state.taskMap.every((entry, index) => entry.sampleId === fullPreview.tasks[index].data.sample_id) ||
				new Set(state.taskMap.map((entry) => entry.taskId)).size !== state.taskMap.length
			)
				throw new MlIntegrationError(500, "Stored ML task mapping is invalid");
		}
		return { ...stored, fullPreview, state };
	}

	private async assertProjectMarkerLineage(
		id: string,
		stored: StoredPreview,
		state: NonLocalSyncState,
		dataset: MlDataset,
	): Promise<void> {
		let currentId = id;
		let current = stored;
		let childState = state;
		const visited = new Set<string>();
		while (true) {
			if (visited.has(currentId)) throw new MlIntegrationError(500, "Stored ML retry lineage is invalid");
			visited.add(currentId);
			if (current.retryOf === null) {
				if (current.projectMarkerId !== currentId)
					throw new MlIntegrationError(500, "Stored ML project marker lineage is invalid");
				return;
			}
			const parentId = current.retryOf;
			const parent = await this.readStoredPreview(parentId);
			if (
				!parent ||
				parent.preview.datasetId !== dataset.manifest.id ||
				!sameTarget(parent.preview.target, stored.preview.target)
			)
				throw new MlIntegrationError(500, "Stored ML retry lineage is invalid");
			const parentState = await this.stateFor(parentId);
			if (parentState.kind !== "rejected") throw new MlIntegrationError(500, "Stored ML retry lineage is invalid");
			if (parentState.stage === "tasks") {
				if (
					current.priorTaskMap.length > dataset.samples.length ||
					current.projectMarkerId !== parent.projectMarkerId
				)
					throw new MlIntegrationError(500, "Stored ML project marker lineage is invalid");
				const keepsParentProject =
					childState.kind === "confirmed"
						? childState.projectId === parentState.projectId
						: childState.stage === "tasks" && childState.projectId === parentState.projectId;
				if (!keepsParentProject) throw new MlIntegrationError(500, "Stored ML retry project is invalid");
			} else if (current.priorTaskMap.length > 0 || current.projectMarkerId !== currentId) {
				throw new MlIntegrationError(500, "Stored ML retry map or project marker is invalid");
			}
			currentId = parentId;
			current = parent;
			childState = parentState;
		}
	}

	private async stateFor(id: string): Promise<NonLocalSyncState> {
		return (await this.stateRecordFor(id)).state;
	}

	private async stateRecordFor(id: string): Promise<StoredState> {
		const directory = this.operationDirectory(id);
		let entries: string[];
		try {
			entries = await readdir(directory);
		} catch (error) {
			if (hasErrorCode(error, "ENOENT")) throw new MlDataError(404, "Unknown ML preview");
			throw new MlIntegrationError(500, "ML synchronization state could not be read");
		}
		let selected: StoredState | undefined;
		let selectedRank = -1;
		for (const name of operationStates) {
			if (!entries.includes(name)) continue;
			const state = await this.readStateFile(join(directory, name), id);
			const rank = stateRank(state.state);
			if (rank > selectedRank) {
				selected = state;
				selectedRank = rank;
			}
		}
		if (!selected) throw new MlIntegrationError(500, "ML synchronization state is missing");
		return selected;
	}

	private async readStateFile(path: string, id: string): Promise<StoredState> {
		try {
			const info = await lstat(path);
			if (!info.isFile() || info.size > operationLimit) throw new Error();
			const value: unknown = JSON.parse(await readFile(path, "utf8"));
			if (!isStoredState(value, id)) throw new Error();
			return value;
		} catch {
			throw new MlIntegrationError(500, "Stored ML synchronization state is invalid");
		}
	}

	private async writeState(id: string, state: NonLocalSyncState): Promise<NonLocalSyncState> {
		const directory = this.operationDirectory(id);
		await mkdir(directory, { recursive: true, mode: 0o700 });
		const name = stateFileName(state);
		const stored: StoredState = { version: 1, updatedAt: new Date().toISOString(), state };
		const path = join(directory, name);
		const content = JSON.stringify(stored);
		if (Buffer.byteLength(content, "utf8") > operationLimit)
			throw new MlIntegrationError(500, "ML synchronization state exceeds the storage limit");
		const created = await publishImmutable(path, content);
		if (!created) {
			const existing = await this.readStateFile(path, id);
			if (!sameState(existing.state, state))
				throw new MlIntegrationError(409, "Conflicting ML synchronization state");
		}
		return (await this.stateRecordFor(id)).state;
	}

	private async claim(id: string, stage: "project" | "tasks"): Promise<AttemptClaim | null> {
		const owner = randomUUID();
		const directory = this.operationDirectory(id);
		await mkdir(directory, { recursive: true, mode: 0o700 });
		try {
			await writeFile(join(directory, `${stage}.claim`), JSON.stringify({ owner }), { flag: "wx", mode: 0o600 });
			return { owner };
		} catch (error) {
			if (hasErrorCode(error, "EEXIST")) return null;
			throw new MlIntegrationError(500, "ML write claim could not be created");
		}
	}

	private async releaseClaim(id: string, stage: "project" | "tasks", owner: string): Promise<void> {
		const path = join(this.operationDirectory(id), `${stage}.claim`);
		try {
			const value: unknown = JSON.parse(await readFile(path, "utf8"));
			if (isRecord(value) && value.owner === owner) await unlink(path);
		} catch {
			// The claim remains consumed if ownership cannot be proven.
		}
	}

	private async assertCurrentTarget(client: LabelStudioClient, expected: MlSyncTarget): Promise<void> {
		const config = this.requireConfig();
		if (config.url !== expected.url)
			throw new MlIntegrationError(409, "Label Studio target changed; create a new preview");
		await client.health();
		const target = targetFrom(config, await client.identity());
		if (!sameTarget(target, expected))
			throw new MlIntegrationError(409, "Label Studio account changed; create a new preview");
	}

	private requireConfig(): LabelStudioConfig {
		if (!this.config) {
			if (this.configurationError) throw new MLPlatformError(500, "unavailable", this.configurationError);
			throw new MLPlatformError(503, "unavailable", "Label Studio is not configured in the server profile");
		}
		return this.config;
	}

	private async refreshConfig(): Promise<void> {
		try {
			this.config = await readLabelStudioConfig(this.agentDir);
			this.configurationError = undefined;
		} catch (error) {
			this.config = null;
			this.configurationError =
				error instanceof MLPlatformError ? error.message : "Unable to read Label Studio configuration";
		}
	}

	private client(config: LabelStudioConfig = this.requireConfig()): LabelStudioClient {
		const deadline = AbortSignal.timeout(platformDeadlineMs);
		const boundedFetch: typeof fetch = (input, init = {}) => {
			const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
			return fetch(input, { ...init, signal });
		};
		return new LabelStudioClient(config, boundedFetch);
	}

	private operationDirectory(id: string): string {
		if (!operationIdPattern.test(id)) throw new MlDataError(404, "Unknown ML operation");
		return join(this.root, "operations", id);
	}
}

function buildPreview(dataset: MlDataset, target: MlSyncTarget, previewId: string): MlSyncPreview {
	const classes = dataset.manifest.classes;
	if (classes.length < 2 || classes.some((value) => !isXmlAttributeValue(value)))
		throw new MLPlatformError(400, "rejected", "Label Studio needs at least two valid text classes");
	const suffix = ` (${dataset.manifest.id.slice(0, 8)})`;
	const nameBudget = projectTitleMaxCodePoints - projectTitlePrefix.length - suffix.length;
	const title = `${projectTitlePrefix}${[...dataset.manifest.name].slice(0, nameBudget).join("")}${suffix}`;
	const description = `Personal Agent ML dataset\ncodex_ml:operation_id=${previewId}\ncodex_ml:dataset_id=${dataset.manifest.id}`;
	const label_config = [
		"<View>",
		'  <Text name="text" value="$text" />',
		'  <Choices name="label" toName="text" choice="single">',
		...classes.map((label) => `    <Choice value="${escapeXml(label)}" />`),
		"  </Choices>",
		"</View>",
	].join("\n");
	const tasks: LabelStudioImportTask[] = dataset.samples.map((sample) => ({
		data: { sample_id: sample.sample_id, text: sample.text },
		meta: {
			codex_ml: {
				dataset_id: dataset.manifest.id,
				content_sha256: dataset.manifest.id,
				...(sample.split === undefined ? {} : { split: sample.split }),
			},
		},
	}));
	const preview = {
		previewId,
		datasetId: dataset.manifest.id,
		target,
		project: { title, description, label_config },
		tasks,
	};
	if (Buffer.byteLength(JSON.stringify({ project: preview.project, tasks: preview.tasks }), "utf8") > requestLimit)
		throw new MlIntegrationError(413, "Label Studio request exceeds the 2 MiB limit");
	return preview;
}

function preparedProjectState(preview: MlSyncPreview): NonLocalSyncState {
	return {
		kind: "prepared",
		stage: "project",
		operationId: preview.previewId,
		datasetId: preview.datasetId,
		target: preview.target,
	};
}

function projectInput(preview: MlSyncPreview): LabelStudioProjectInput {
	return { ...preview.project };
}

function consentId(target: MlSyncTarget, datasetId: string): string {
	return attemptId(target, datasetId, null);
}

function retryId(target: MlSyncTarget, datasetId: string, retryOf: string): string {
	return attemptId(target, datasetId, retryOf);
}

function attemptId(target: MlSyncTarget, datasetId: string, retryOf: string | null): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				"personal-agent:ml:label-studio:sync",
				2,
				target.url,
				target.userId,
				target.organizationId,
				datasetId,
				retryOf,
			]),
		)
		.digest("hex");
}

function targetFrom(config: LabelStudioConfig, identity: LabelStudioIdentity): MlSyncTarget {
	return { url: config.url, userId: identity.userId, organizationId: identity.activeOrganizationId };
}

function sameTarget(left: MlSyncTarget, right: MlSyncTarget): boolean {
	return left.url === right.url && left.userId === right.userId && left.organizationId === right.organizationId;
}

function samePreview(left: MlSyncPreview, right: MlSyncPreview): boolean {
	return (
		left.previewId === right.previewId &&
		left.datasetId === right.datasetId &&
		sameTarget(left.target, right.target) &&
		left.project.title === right.project.title &&
		left.project.description === right.project.description &&
		left.project.label_config === right.project.label_config &&
		left.tasks.length === right.tasks.length &&
		left.tasks.every((task, index) => sameTask(task, right.tasks[index]))
	);
}

function sameStoredPreview(left: StoredPreview, right: StoredPreview): boolean {
	return (
		left.retryOf === right.retryOf &&
		left.projectMarkerId === right.projectMarkerId &&
		sameTaskMap(left.priorTaskMap, right.priorTaskMap) &&
		samePreview(left.preview, right.preview)
	);
}

function sameTask(left: LabelStudioImportTask, right: LabelStudioImportTask): boolean {
	const leftMarker = left.meta.codex_ml;
	const rightMarker = right.meta.codex_ml;
	return (
		left.data.sample_id === right.data.sample_id &&
		left.data.text === right.data.text &&
		leftMarker.dataset_id === rightMarker.dataset_id &&
		leftMarker.content_sha256 === rightMarker.content_sha256 &&
		leftMarker.split === rightMarker.split
	);
}

function previewMatchesDataset(stored: StoredPreview, dataset: MlDataset, fullPreview: MlSyncPreview): boolean {
	if (stored.preview.datasetId !== dataset.manifest.id || !sameTarget(stored.preview.target, fullPreview.target))
		return false;
	if (!sameProject(stored.preview.project, fullPreview.project)) return false;
	const knownSampleIds = new Set(fullPreview.tasks.map((task) => task.data.sample_id));
	const priorSamples = new Set<string>();
	const priorTaskIds = new Set<number>();
	for (const entry of stored.priorTaskMap) {
		if (!knownSampleIds.has(entry.sampleId) || priorSamples.has(entry.sampleId) || priorTaskIds.has(entry.taskId))
			return false;
		priorSamples.add(entry.sampleId);
		priorTaskIds.add(entry.taskId);
	}
	const expectedToSend = fullPreview.tasks.filter((task) => !priorSamples.has(task.data.sample_id));
	return sameTasks(stored.preview.tasks, expectedToSend);
}

function sameProject(left: MlSyncPreview["project"], right: MlSyncPreview["project"]): boolean {
	return (
		left.title === right.title && left.description === right.description && left.label_config === right.label_config
	);
}

function sameTasks(left: LabelStudioImportTask[], right: LabelStudioImportTask[]): boolean {
	return left.length === right.length && left.every((task, index) => sameTask(task, right[index]));
}

function matchesProject(project: LabelStudioProject, preview: MlSyncPreview, target: MlSyncTarget): boolean {
	return (
		project.title === preview.project.title &&
		project.description === preview.project.description &&
		project.label_config === preview.project.label_config &&
		project.ownerId === target.userId
	);
}

function matchTaskSubset(tasks: LabelStudioTask[], preview: MlSyncPreview, projectId: number): ImportedTaskMatch {
	const expectedBySample = new Map(preview.tasks.map((task) => [task.data.sample_id, task]));
	const remoteBySample = new Map<string, LabelStudioTask>();
	let valid = tasks.length <= preview.tasks.length;
	for (const task of tasks) {
		const sampleId = task.data.sample_id;
		if (typeof sampleId !== "string") {
			valid = false;
			continue;
		}
		const expected = expectedBySample.get(sampleId);
		if (!expected || remoteBySample.has(sampleId)) {
			valid = false;
			continue;
		}
		if (!matchesImportedTask(task, expected, preview.datasetId, projectId)) valid = false;
		remoteBySample.set(sampleId, task);
	}
	const taskMap: MlTaskMapEntry[] = [];
	const missingTasks: LabelStudioImportTask[] = [];
	for (const expected of preview.tasks) {
		const task = remoteBySample.get(expected.data.sample_id);
		if (!task) {
			missingTasks.push(expected);
			continue;
		}
		taskMap.push({ sampleId: expected.data.sample_id, taskId: task.id });
	}
	if (new Set(taskMap.map((entry) => entry.taskId)).size !== taskMap.length) valid = false;
	const complete = valid && missingTasks.length === 0;
	return { valid, complete, taskMap, missingTasks };
}

function matchesImportedTask(
	task: LabelStudioTask,
	expected: LabelStudioImportTask,
	datasetId: string,
	projectId: number,
): boolean {
	const marker = parseLabelStudioTaskMarker(task);
	const rawMarker = task.meta?.codex_ml;
	const expectedMarker = expected.meta.codex_ml;
	return (
		task.project === projectId &&
		task.data.sample_id === expected.data.sample_id &&
		task.data.text === expected.data.text &&
		marker?.dataset_id === datasetId &&
		marker.content_sha256 === datasetId &&
		marker.split === expectedMarker.split &&
		Object.keys(task.data).length === 2 &&
		Object.hasOwn(task.data, "sample_id") &&
		Object.hasOwn(task.data, "text") &&
		!!task.meta &&
		Object.keys(task.meta).length === 1 &&
		isRecord(rawMarker) &&
		Object.keys(rawMarker).length === (expectedMarker.split === undefined ? 2 : 3) &&
		rawMarker.dataset_id === datasetId &&
		rawMarker.content_sha256 === datasetId &&
		rawMarker.split === expectedMarker.split
	);
}

function sameTaskMap(left: MlTaskMapEntry[], right: MlTaskMapEntry[]): boolean {
	return (
		left.length === right.length &&
		left.every((entry, index) => entry.sampleId === right[index].sampleId && entry.taskId === right[index].taskId)
	);
}

function sameNumberSet(left: number[], right: number[]): boolean {
	return (
		left.length === right.length &&
		new Set(left).size === left.length &&
		new Set(right).size === right.length &&
		left.every((value) => right.includes(value))
	);
}

function uncertainState(state: NonLocalSyncState, reason: string): NonLocalSyncState {
	if (state.kind === "confirmed") return state;
	if (state.stage === "project")
		return {
			kind: "uncertain",
			stage: "project",
			operationId: state.operationId,
			datasetId: state.datasetId,
			target: state.target,
			reason,
		};
	return {
		kind: "uncertain",
		stage: "tasks",
		operationId: state.operationId,
		datasetId: state.datasetId,
		target: state.target,
		projectId: state.projectId,
		reason,
	};
}

function failedWriteState(state: NonLocalSyncState, error: unknown, operation: string): NonLocalSyncState {
	if (state.kind === "confirmed") return state;
	if (isPlatformError(error) && error.writeOutcome === "rejected") {
		const reason = `${operation} was rejected by Label Studio`;
		if (state.stage === "project")
			return {
				kind: "rejected",
				stage: "project",
				operationId: state.operationId,
				datasetId: state.datasetId,
				target: state.target,
				reason,
			};
		return {
			kind: "rejected",
			stage: "tasks",
			operationId: state.operationId,
			datasetId: state.datasetId,
			target: state.target,
			projectId: state.projectId,
			reason,
		};
	}
	return uncertainState(state, `${operation} requires reconciliation`);
}

function stateFileName(state: NonLocalSyncState): (typeof operationStates)[number] {
	switch (state.kind) {
		case "prepared":
			return state.stage === "project" ? operationStates[0] : operationStates[4];
		case "submitted":
			return state.stage === "project" ? operationStates[1] : operationStates[5];
		case "uncertain":
			return state.stage === "project" ? operationStates[2] : operationStates[6];
		case "rejected":
			return state.stage === "project" ? operationStates[3] : operationStates[7];
		case "confirmed":
			return operationStates[8];
	}
}

function stateRank(state: MlSyncState): number {
	if (state.kind === "local") return -1;
	switch (state.kind) {
		case "prepared":
			return state.stage === "project" ? 0 : 3;
		case "submitted":
			return state.stage === "project" ? 1 : 4;
		case "uncertain":
			return state.stage === "project" ? 2 : 5;
		case "rejected":
			return state.stage === "project" ? 2.5 : 5.5;
		case "confirmed":
			return 6;
	}
}

function sameState(left: MlSyncState, right: MlSyncState): boolean {
	if (left.kind !== right.kind) return false;
	if (left.kind === "local" || right.kind === "local")
		return left.kind === "local" && right.kind === "local" && left.datasetId === right.datasetId;
	if (
		left.operationId !== right.operationId ||
		left.datasetId !== right.datasetId ||
		!sameTarget(left.target, right.target)
	)
		return false;
	if (left.kind === "confirmed" || right.kind === "confirmed")
		return (
			left.kind === "confirmed" &&
			right.kind === "confirmed" &&
			left.projectId === right.projectId &&
			sameTaskMap(left.taskMap, right.taskMap)
		);
	if (left.stage !== right.stage) return false;
	if (left.stage === "tasks" && right.stage === "tasks" && left.projectId !== right.projectId) return false;
	if (left.kind === "uncertain" || left.kind === "rejected") return left.kind === right.kind;
	return right.kind === "prepared" || right.kind === "submitted";
}

function parseTaskAnnotations(
	annotations: LabelStudioAnnotation[],
	taskId: number,
	projectId: number,
	classes: string[],
): { values: MlAnnotationValue[]; sources: StoredAnnotationSource[] } {
	if (annotations.length > annotationPerTaskLimit)
		throw new MlIntegrationError(413, "Annotation task exceeds the item limit");
	const values: MlAnnotationValue[] = [];
	const sources: StoredAnnotationSource[] = [];
	for (const annotation of annotations) {
		if (
			annotation.id < 1 ||
			annotation.task !== taskId ||
			annotation.project !== projectId ||
			annotation.was_cancelled === true ||
			!isPlatformTimestamp(annotation.created_at) ||
			!isPlatformTimestamp(annotation.updated_at)
		)
			throw invalidAnnotationResponse();
		const source: StoredAnnotationSource = { taskId, annotationId: annotation.id, updatedAt: annotation.updated_at };
		sources.push(source);
		if (Array.isArray(annotation.result) && annotation.result.length === 0) continue;
		if (!Array.isArray(annotation.result) || annotation.result.length !== 1) throw invalidAnnotationResponse();
		const result: unknown = annotation.result[0];
		if (
			!isRecord(result) ||
			result.from_name !== "label" ||
			result.to_name !== "text" ||
			result.type !== "choices" ||
			!isRecord(result.value) ||
			!Array.isArray(result.value.choices) ||
			result.value.choices.length !== 1 ||
			typeof result.value.choices[0] !== "string" ||
			!classes.includes(result.value.choices[0])
		)
			throw invalidAnnotationResponse();
		const label = result.value.choices[0];
		values.push({
			id: annotation.id,
			label,
			...(annotation.completed_by === undefined ? {} : { completedBy: annotation.completed_by }),
			updatedAt: annotation.updated_at,
		});
	}
	if (new Set(sources.map((source) => source.annotationId)).size !== sources.length) throw invalidAnnotationResponse();
	values.sort((left, right) => left.id - right.id);
	return { values, sources };
}

function isXmlAttributeValue(value: string): boolean {
	for (let index = 0; index < value.length; index++) {
		const point = value.codePointAt(index);
		if (point === undefined) return false;
		if (point > 0xffff) index++;
		if (
			!(
				point === 0x9 ||
				point === 0xa ||
				point === 0xd ||
				(point >= 0x20 && point <= 0xd7ff) ||
				(point >= 0xe000 && point <= 0xfffd) ||
				(point >= 0x10000 && point <= 0x10ffff)
			)
		)
			return false;
	}
	return true;
}

function escapeXml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;")
		.replaceAll("\t", "&#x9;")
		.replaceAll("\n", "&#xA;")
		.replaceAll("\r", "&#xD;");
}

function invalidAnnotationResponse(): MlIntegrationError {
	return new MlIntegrationError(500, "Label Studio annotations do not match the confirmed dataset");
}

function summaryOf(version: MlAnnotationVersion): MlAnnotationVersionSummary {
	return {
		id: version.id,
		datasetId: version.datasetId,
		projectId: version.projectId,
		createdAt: version.createdAt,
		labeledCount: version.labeledCount,
		unlabeledCount: version.unlabeledCount,
		conflictCount: version.conflictCount,
	};
}

function activeOperationPath(root: string, datasetId: string): string {
	if (!operationIdPattern.test(datasetId)) throw new MlDataError(404, "Unknown dataset");
	return join(root, "active", `${datasetId}.json`);
}

function annotationVersionMatchesDataset(stored: StoredAnnotationVersion, dataset: MlDataset): boolean {
	const version = stored.annotationVersion;
	if (version.rows.length !== dataset.samples.length) return false;
	const taskIds = new Set<number>();
	const classes = new Set(dataset.manifest.classes);
	for (let index = 0; index < version.rows.length; index++) {
		const row = version.rows[index];
		const sample = dataset.samples[index];
		if (!row || !sample || row.sampleId !== sample.sample_id || row.split !== sample.split || taskIds.has(row.taskId))
			return false;
		taskIds.add(row.taskId);
		if (row.status === "consistent" && !classes.has(row.resolvedLabel)) return false;
		if (row.annotations.some((annotation) => !classes.has(annotation.label))) return false;
	}
	const annotationIds = new Set<number>();
	for (const source of stored.source) {
		if (!taskIds.has(source.taskId) || annotationIds.has(source.annotationId)) return false;
		annotationIds.add(source.annotationId);
	}
	return true;
}

function isStoredPreview(value: unknown, id: string): value is StoredPreview {
	if (
		!isRecord(value) ||
		!hasExactKeys(
			value,
			["version", "preview", "retryOf", "projectMarkerId", "priorTaskMap"],
			["version", "preview", "retryOf", "projectMarkerId", "priorTaskMap"],
		) ||
		value.version !== 2 ||
		!isPreview(value.preview) ||
		!(value.retryOf === null || (typeof value.retryOf === "string" && operationIdPattern.test(value.retryOf))) ||
		typeof value.projectMarkerId !== "string" ||
		!operationIdPattern.test(value.projectMarkerId) ||
		!Array.isArray(value.priorTaskMap) ||
		!value.priorTaskMap.every(isTaskMapEntry)
	)
		return false;
	if (value.retryOf === null && (value.priorTaskMap.length > 0 || value.projectMarkerId !== id)) return false;
	return (
		value.preview.previewId === id &&
		attemptId(value.preview.target, value.preview.datasetId, value.retryOf) === id &&
		new Set(value.priorTaskMap.map((entry) => entry.sampleId)).size === value.priorTaskMap.length &&
		new Set(value.priorTaskMap.map((entry) => entry.taskId)).size === value.priorTaskMap.length
	);
}

function isStoredActiveOperation(value: unknown, datasetId: string): value is StoredActiveOperation {
	return (
		isRecord(value) &&
		hasExactKeys(value, ["version", "datasetId", "operationId"], ["version", "datasetId", "operationId"]) &&
		value.version === 1 &&
		value.datasetId === datasetId &&
		operationIdPattern.test(datasetId) &&
		typeof value.operationId === "string" &&
		operationIdPattern.test(value.operationId)
	);
}

function isPreview(value: unknown): value is MlSyncPreview {
	if (
		!isRecord(value) ||
		!hasExactKeys(
			value,
			["previewId", "datasetId", "target", "project", "tasks"],
			["previewId", "datasetId", "target", "project", "tasks"],
		)
	)
		return false;
	if (typeof value.previewId !== "string" || !operationIdPattern.test(value.previewId)) return false;
	if (typeof value.datasetId !== "string" || !operationIdPattern.test(value.datasetId) || !isTarget(value.target))
		return false;
	if (
		!isRecord(value.project) ||
		!hasExactKeys(
			value.project,
			["title", "description", "label_config"],
			["title", "description", "label_config"],
		) ||
		typeof value.project.title !== "string" ||
		typeof value.project.description !== "string" ||
		typeof value.project.label_config !== "string"
	)
		return false;
	if (!Array.isArray(value.tasks) || value.tasks.length > 2000 || !value.tasks.every(isImportTask)) return false;
	return value.tasks.every(
		(task) =>
			task.meta.codex_ml.dataset_id === value.datasetId && task.meta.codex_ml.content_sha256 === value.datasetId,
	);
}

function isTaskMapEntry(value: unknown): value is MlTaskMapEntry {
	return (
		isRecord(value) &&
		hasExactKeys(value, ["sampleId", "taskId"], ["sampleId", "taskId"]) &&
		typeof value.sampleId === "string" &&
		value.sampleId.length > 0 &&
		typeof value.taskId === "number" &&
		Number.isSafeInteger(value.taskId) &&
		value.taskId > 0
	);
}

function isImportTask(value: unknown): value is LabelStudioImportTask {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, ["data", "meta"], ["data", "meta"]) ||
		!isRecord(value.data) ||
		!hasExactKeys(value.data, ["sample_id", "text"], ["sample_id", "text"]) ||
		!isRecord(value.meta) ||
		!hasExactKeys(value.meta, ["codex_ml"], ["codex_ml"]) ||
		!isRecord(value.meta.codex_ml)
	)
		return false;
	const marker = value.meta.codex_ml;
	const markerKeys =
		marker.split === undefined ? ["dataset_id", "content_sha256"] : ["dataset_id", "content_sha256", "split"];
	return (
		hasExactKeys(marker, markerKeys, markerKeys) &&
		typeof value.data.sample_id === "string" &&
		typeof value.data.text === "string" &&
		typeof marker.dataset_id === "string" &&
		typeof marker.content_sha256 === "string" &&
		(marker.split === undefined || typeof marker.split === "string")
	);
}

function isTarget(value: unknown): value is MlSyncTarget {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, ["url", "userId", "organizationId"], ["url", "userId", "organizationId"])
	)
		return false;
	if (
		typeof value.url !== "string" ||
		typeof value.userId !== "number" ||
		!Number.isSafeInteger(value.userId) ||
		value.userId < 1
	)
		return false;
	if (
		!(
			value.organizationId === null ||
			(typeof value.organizationId === "number" &&
				Number.isSafeInteger(value.organizationId) &&
				value.organizationId > 0)
		)
	)
		return false;
	try {
		const url = new URL(value.url);
		return url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname) && url.origin === value.url;
	} catch {
		return false;
	}
}

function isStoredState(value: unknown, id: string): value is StoredState {
	if (!isRecord(value) || !hasExactKeys(value, ["version", "updatedAt", "state"], ["version", "updatedAt", "state"]))
		return false;
	if (value.version !== 1 || typeof value.updatedAt !== "string" || !isIsoTimestamp(value.updatedAt)) return false;
	const state = value.state;
	if (
		!isRecord(state) ||
		state.operationId !== id ||
		!isTarget(state.target) ||
		typeof state.datasetId !== "string" ||
		!operationIdPattern.test(state.datasetId)
	)
		return false;
	if (state.kind === "confirmed") {
		if (
			!hasExactKeys(
				state,
				["kind", "operationId", "datasetId", "target", "projectId", "taskMap"],
				["kind", "operationId", "datasetId", "target", "projectId", "taskMap"],
			)
		)
			return false;
		return (
			typeof state.projectId === "number" &&
			Number.isSafeInteger(state.projectId) &&
			state.projectId > 0 &&
			Array.isArray(state.taskMap) &&
			state.taskMap.length <= 2000 &&
			state.taskMap.every(
				(entry: unknown) =>
					isRecord(entry) &&
					hasExactKeys(entry, ["sampleId", "taskId"], ["sampleId", "taskId"]) &&
					typeof entry.sampleId === "string" &&
					typeof entry.taskId === "number" &&
					Number.isSafeInteger(entry.taskId) &&
					entry.taskId > 0,
			)
		);
	}
	if (
		!(
			state.kind === "prepared" ||
			state.kind === "submitted" ||
			state.kind === "uncertain" ||
			state.kind === "rejected"
		)
	)
		return false;
	const common = ["kind", "stage", "operationId", "datasetId", "target"];
	if (state.stage === "project") {
		const allowed = state.kind === "uncertain" || state.kind === "rejected" ? [...common, "reason"] : common;
		if (!hasExactKeys(state, allowed, allowed)) return false;
		return (
			state.kind === "prepared" ||
			state.kind === "submitted" ||
			(typeof state.reason === "string" && safeStateReasons.includes(state.reason))
		);
	}
	const allowed =
		state.kind === "uncertain" || state.kind === "rejected"
			? [...common, "projectId", "reason"]
			: [...common, "projectId"];
	return (
		state.stage === "tasks" &&
		hasExactKeys(state, allowed, allowed) &&
		typeof state.projectId === "number" &&
		Number.isSafeInteger(state.projectId) &&
		state.projectId > 0 &&
		(state.kind === "prepared" ||
			state.kind === "submitted" ||
			(typeof state.reason === "string" && safeStateReasons.includes(state.reason)))
	);
}

function isStoredAnnotationVersion(value: unknown, datasetId: string, id: string): value is StoredAnnotationVersion {
	if (
		!isRecord(value) ||
		!hasExactKeys(
			value,
			["version", "operationId", "source", "annotationVersion"],
			["version", "operationId", "source", "annotationVersion"],
		) ||
		value.version !== 2 ||
		typeof value.operationId !== "string" ||
		!operationIdPattern.test(value.operationId) ||
		!Array.isArray(value.source) ||
		!isRecord(value.annotationVersion)
	)
		return false;
	const source = value.source;
	if (source.length > annotationResultLimit || !source.every(isStoredAnnotationSource)) return false;
	const version = value.annotationVersion;
	if (
		!hasExactKeys(
			version,
			["id", "datasetId", "projectId", "createdAt", "labeledCount", "unlabeledCount", "conflictCount", "rows"],
			["id", "datasetId", "projectId", "createdAt", "labeledCount", "unlabeledCount", "conflictCount", "rows"],
		) ||
		version.id !== id ||
		version.datasetId !== datasetId ||
		typeof version.projectId !== "number" ||
		!Number.isSafeInteger(version.projectId) ||
		typeof version.createdAt !== "string" ||
		!isIsoTimestamp(version.createdAt) ||
		typeof version.labeledCount !== "number" ||
		!Number.isSafeInteger(version.labeledCount) ||
		version.labeledCount < 0 ||
		typeof version.unlabeledCount !== "number" ||
		!Number.isSafeInteger(version.unlabeledCount) ||
		version.unlabeledCount < 0 ||
		typeof version.conflictCount !== "number" ||
		!Number.isSafeInteger(version.conflictCount) ||
		version.conflictCount < 0 ||
		!Array.isArray(version.rows)
	)
		return false;
	const rows = version.rows;
	if (rows.length > 2000 || !rows.every(isAnnotationRow)) return false;
	if (
		rows.filter((row) => row.status === "consistent").length !== version.labeledCount ||
		rows.filter((row) => row.status === "unlabeled").length !== version.unlabeledCount ||
		rows.filter((row) => row.status === "conflict").length !== version.conflictCount
	)
		return false;
	return (
		new Set(rows.map((row) => row.taskId)).size === rows.length &&
		annotationVersionId(datasetId, version.projectId, value.operationId, rows, source) === id
	);
}

function storedAnnotationVersionId(value: unknown): string | null {
	if (!isRecord(value) || !isRecord(value.annotationVersion)) return null;
	const id = value.annotationVersion.id;
	return typeof id === "string" && operationIdPattern.test(id) ? id : null;
}

function isStoredAnnotationSource(value: unknown): value is StoredAnnotationSource {
	return (
		isRecord(value) &&
		hasExactKeys(value, ["taskId", "annotationId", "updatedAt"], ["taskId", "annotationId", "updatedAt"]) &&
		typeof value.taskId === "number" &&
		Number.isSafeInteger(value.taskId) &&
		value.taskId > 0 &&
		typeof value.annotationId === "number" &&
		Number.isSafeInteger(value.annotationId) &&
		value.annotationId > 0 &&
		typeof value.updatedAt === "string" &&
		isPlatformTimestamp(value.updatedAt)
	);
}

function isAnnotationRow(value: unknown): value is MlAnnotationRow {
	if (
		!isRecord(value) ||
		!hasExactKeys(
			value,
			["sampleId", "taskId", "split", "status", "resolvedLabel", "annotations"],
			["sampleId", "taskId", "status", "annotations"],
		)
	)
		return false;
	if (
		typeof value.sampleId !== "string" ||
		!value.sampleId ||
		typeof value.taskId !== "number" ||
		!Number.isSafeInteger(value.taskId) ||
		value.taskId < 1
	)
		return false;
	if (value.split !== undefined && typeof value.split !== "string") return false;
	if (!Array.isArray(value.annotations) || !value.annotations.every(isAnnotationValue)) return false;
	switch (value.status) {
		case "unlabeled":
			return (
				hasExactKeys(
					value,
					["sampleId", "taskId", "split", "status", "annotations"],
					["sampleId", "taskId", "status", "annotations"],
				) && value.annotations.length === 0
			);
		case "consistent":
			return (
				hasExactKeys(
					value,
					["sampleId", "taskId", "split", "status", "resolvedLabel", "annotations"],
					["sampleId", "taskId", "status", "resolvedLabel", "annotations"],
				) &&
				typeof value.resolvedLabel === "string" &&
				value.annotations.length > 0 &&
				value.annotations.every((annotation) => annotation.label === value.resolvedLabel)
			);
		case "conflict":
			return (
				hasExactKeys(
					value,
					["sampleId", "taskId", "split", "status", "annotations"],
					["sampleId", "taskId", "status", "annotations"],
				) &&
				value.annotations.length > 1 &&
				new Set(value.annotations.map((annotation) => annotation.label)).size > 1
			);
		default:
			return false;
	}
}

function isAnnotationValue(value: unknown): value is MlAnnotationValue {
	return (
		isRecord(value) &&
		hasExactKeys(value, ["id", "label", "completedBy", "updatedAt"], ["id", "label", "updatedAt"]) &&
		typeof value.id === "number" &&
		Number.isSafeInteger(value.id) &&
		typeof value.label === "string" &&
		(value.completedBy === undefined ||
			value.completedBy === null ||
			(typeof value.completedBy === "number" && Number.isSafeInteger(value.completedBy))) &&
		typeof value.updatedAt === "string" &&
		isPlatformTimestamp(value.updatedAt)
	);
}

function hasExactKeys(
	value: Record<string, unknown>,
	allowed: readonly string[],
	required: readonly string[],
): boolean {
	return (
		required.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => allowed.includes(key))
	);
}

function safePlatformMessage(error: unknown): string {
	if (!(error instanceof MLPlatformError)) return "Label Studio is unavailable";
	return error.kind === "unauthenticated" ? "Label Studio authentication failed" : error.message;
}

function integrationPlatformError(error: MLPlatformError): MlIntegrationError {
	if (error.kind === "unauthenticated") return new MlIntegrationError(503, "Label Studio authentication failed");
	if (
		error.status === 400 ||
		error.status === 404 ||
		error.status === 409 ||
		error.status === 413 ||
		error.status === 500 ||
		error.status === 503
	)
		return new MlIntegrationError(error.status, error.message);
	if (error.kind === "invalid-response") return new MlIntegrationError(500, "Invalid Label Studio response");
	return new MlIntegrationError(503, "Label Studio is unavailable");
}

function isPlatformError(error: unknown): error is MLPlatformError {
	return error instanceof MLPlatformError;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isIsoTimestamp(value: string): boolean {
	const date = new Date(value);
	return Number.isFinite(date.valueOf()) && date.toISOString() === value;
}

function isPlatformTimestamp(value: string): boolean {
	return Number.isFinite(Date.parse(value));
}

function hasErrorCode(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}

async function publishImmutable(path: string, content: string): Promise<boolean> {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
		try {
			await link(temporary, path);
			return true;
		} catch (error) {
			if (hasErrorCode(error, "EEXIST")) return false;
			throw error;
		}
	} catch (error) {
		if (error instanceof MlIntegrationError) throw error;
		throw new MlIntegrationError(500, "ML record could not be stored");
	} finally {
		await rm(temporary, { force: true }).catch(() => undefined);
	}
}
