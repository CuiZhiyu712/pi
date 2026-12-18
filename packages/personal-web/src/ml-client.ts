/// <reference lib="dom" />
// Owns the independent browser controller and page for local ML datasets.
import type {
	MlAnnotationRow,
	MlAnnotationVersion,
	MlDatasetView,
	MlPendingOperation,
	MlPlatformStatus,
	MlSyncPreview,
	MlSyncState,
	MlSyncTarget,
} from "./ml/integration-types.ts";
import type { MlDataset, MlSample } from "./ml/types.ts";

type MlPanelOperation =
	| "idle"
	| "refreshing"
	| "loadingDataset"
	| "uploading"
	| "previewing"
	| "syncing"
	| "reconciling"
	| "loadingAnnotations";

interface MlPanelState {
	status: MlPlatformStatus | undefined;
	datasets: MlDatasetView[];
	selectedDatasetId: string | undefined;
	dataset: MlDataset | undefined;
	sync: MlSyncState | undefined;
	preview: MlSyncPreview | undefined;
	annotations: MlAnnotationVersion | undefined;
	operation: MlPanelOperation;
	requiresRefresh: boolean;
	error: string;
}

const maximumFileBytes = 1024 * 1024;

/** Controls local dataset and explicit Label Studio operations without reading chat state. */
export class MlPanelController {
	readonly state: MlPanelState = {
		status: undefined,
		datasets: [],
		selectedDatasetId: undefined,
		dataset: undefined,
		sync: undefined,
		preview: undefined,
		annotations: undefined,
		operation: "idle",
		requiresRefresh: false,
		error: "",
	};
	private readonly changed: () => void;
	private readonly fetch: typeof fetch;
	private generation = 0;

	constructor(changed: () => void, transport: typeof fetch = fetch) {
		this.changed = changed;
		this.fetch = transport;
	}

	get canUpload(): boolean {
		return this.state.operation === "idle" && !this.state.requiresRefresh;
	}

	get canSelectDataset(): boolean {
		return (
			this.state.operation === "idle" ||
			this.state.operation === "loadingDataset" ||
			this.state.operation === "previewing"
		);
	}

	get canPreview(): boolean {
		const dataset = this.state.dataset;
		return (
			this.state.operation === "idle" &&
			!this.state.requiresRefresh &&
			this.state.status?.kind === "ready" &&
			!!dataset &&
			dataset.manifest.id === this.state.selectedDatasetId &&
			dataset.manifest.classes.length >= 2 &&
			!hasPendingSyncForReadyTarget(this.state.sync, this.state.status)
		);
	}

	get canSync(): boolean {
		const preview = this.state.preview;
		return (
			this.state.operation === "idle" &&
			!this.state.requiresRefresh &&
			!!preview &&
			preview.datasetId === this.state.selectedDatasetId &&
			sameLabelStudioTarget(preview.target, this.state.status) &&
			!hasPendingSyncForReadyTarget(this.state.sync, this.state.status)
		);
	}

	get canReconcile(): boolean {
		return (
			this.state.operation === "idle" &&
			(this.state.sync?.kind === "uncertain" || this.state.sync?.kind === "submitted")
		);
	}

	/** Checks whether a non-active operation can be reconciled against the current target. */
	canReconcilePending(operationId: string): boolean {
		if (this.state.operation !== "idle") return false;
		const activeSync = this.state.sync;
		if (
			(activeSync?.kind === "uncertain" || activeSync?.kind === "submitted") &&
			activeSync.operationId === operationId
		)
			return false;
		const selected = this.state.datasets.find((entry) => entry.dataset.id === this.state.selectedDatasetId);
		const operation = selected?.pendingOperations.find((entry) => entry.operationId === operationId);
		return !!operation && sameLabelStudioTarget(operation.target, this.state.status);
	}

	get canLoadAnnotations(): boolean {
		return (
			this.state.operation === "idle" &&
			!!this.state.selectedDatasetId &&
			!!this.state.dataset &&
			this.state.sync?.kind === "confirmed"
		);
	}

	/** Refreshes platform status and dataset versions without polling during chat updates. */
	async refresh(): Promise<void> {
		if (this.state.operation !== "idle" && this.state.operation !== "previewing") return;
		const generation = ++this.generation;
		this.state.preview = undefined;
		this.state.operation = "refreshing";
		this.state.error = "";
		this.changed();
		const [status, datasets] = await Promise.allSettled([
			this.request<MlPlatformStatus>("/api/ml/status"),
			this.request<MlDatasetView[]>("/api/ml/datasets"),
		]);
		if (generation !== this.generation) return;
		if (status.status === "fulfilled") {
			this.state.status = status.value;
		} else {
			this.state.status = { kind: "unavailable" };
			this.state.error = safeError(status.reason);
		}
		if (datasets.status === "fulfilled") {
			this.state.datasets = datasets.value;
			this.state.requiresRefresh = false;
			const selected = datasets.value.find((entry) => entry.dataset.id === this.state.selectedDatasetId);
			if (selected) this.state.sync = selected.sync;
			else if (this.state.selectedDatasetId) this.clearSelection();
		} else {
			this.state.error ||= safeError(datasets.reason);
		}
		this.state.operation = "idle";
		this.changed();
	}

	/** Selects a locally stored dataset and retires any preview tied to the previous version. */
	async selectDataset(datasetId: string): Promise<void> {
		if (!this.canSelectDataset) return;
		if (datasetId === this.state.selectedDatasetId && this.state.dataset) return;
		const view = this.state.datasets.find((entry) => entry.dataset.id === datasetId);
		if (!view) return;
		const generation = ++this.generation;
		this.state.selectedDatasetId = datasetId;
		this.state.dataset = undefined;
		this.state.sync = view.sync;
		this.state.preview = undefined;
		this.state.annotations = undefined;
		this.state.operation = "loadingDataset";
		this.state.error = "";
		this.changed();
		try {
			const dataset = await this.request<MlDataset>(`/api/ml/datasets/${encodeURIComponent(datasetId)}`);
			if (generation === this.generation && this.state.selectedDatasetId === datasetId) this.state.dataset = dataset;
		} catch (error) {
			if (generation === this.generation) this.state.error = safeError(error);
		} finally {
			if (generation === this.generation) {
				this.state.operation = "idle";
				this.changed();
			}
		}
	}

	/** Uploads one explicitly selected UTF-8 CSV or JSON file to local storage. */
	async upload(file: File, name: string, classesText: string): Promise<boolean> {
		if (!this.canUpload) return false;
		const trimmedName = name.trim();
		if (!trimmedName) return this.fail("请输入数据版本名称。");
		const format = file.name.toLowerCase().endsWith(".csv")
			? "csv"
			: file.name.toLowerCase().endsWith(".json")
				? "json"
				: undefined;
		if (!format) return this.fail("请选择 CSV 或 JSON 文件，不支持 JSONL。");
		if (file.size > maximumFileBytes) return this.fail("文件不能超过 1 MiB。");

		const generation = ++this.generation;
		this.state.preview = undefined;
		this.state.annotations = undefined;
		this.state.operation = "uploading";
		this.state.error = "";
		this.changed();
		let content: string;
		try {
			const bytes = await file.arrayBuffer();
			if (bytes.byteLength > maximumFileBytes) return this.failActiveUpload(generation, "文件不能超过 1 MiB。");
			content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
		} catch {
			return this.failActiveUpload(generation, "文件不是有效的 UTF-8 文本。");
		}
		const classes = classesText
			.split(/\r?\n/)
			.map((entry) => entry.trim())
			.filter(Boolean);
		try {
			const created = await this.request<MlDataset>("/api/ml/datasets", {
				name: trimmedName,
				format,
				content,
				...(classes.length ? { classes } : {}),
			});
			if (generation !== this.generation) return false;
			const existingView = this.state.datasets.find((entry) => entry.dataset.id === created.manifest.id);
			const sync = existingView?.sync ?? { kind: "local", datasetId: created.manifest.id };
			this.state.selectedDatasetId = created.manifest.id;
			this.state.dataset = created;
			this.state.sync = sync;
			this.state.datasets = [
				existingView
					? { ...existingView, dataset: created.manifest }
					: {
							dataset: created.manifest,
							sync,
							annotationVersions: [],
							pendingOperations: [],
						},
				...this.state.datasets.filter((entry) => entry.dataset.id !== created.manifest.id),
			];
			this.state.requiresRefresh = false;
			try {
				this.state.datasets = await this.request<MlDatasetView[]>("/api/ml/datasets");
				const selected = this.state.datasets.find((entry) => entry.dataset.id === created.manifest.id);
				if (selected) this.state.sync = selected.sync;
			} catch (error) {
				this.state.requiresRefresh = true;
				this.state.error = `${safeError(error)} 数据版本已保存，但列表未能刷新；请刷新后再继续。`;
			}
			return true;
		} catch (error) {
			if (generation === this.generation) {
				this.state.requiresRefresh = true;
				this.state.error = `${safeError(error)} 请刷新版本列表后再操作。`;
			}
			return false;
		} finally {
			if (generation === this.generation) {
				this.state.operation = "idle";
				this.changed();
			}
		}
	}

	/** Requests the exact server-owned project and task payload for one selected version. */
	async preview(): Promise<void> {
		if (this.state.dataset && this.state.dataset.manifest.classes.length < 2 && this.state.operation === "idle") {
			this.fail("此版本少于两个类别，不能同步。请指定至少两个类别并重新上传一个版本。");
			return;
		}
		if (!this.canPreview || !this.state.selectedDatasetId) return;
		const datasetId = this.state.selectedDatasetId;
		const generation = ++this.generation;
		this.state.preview = undefined;
		this.state.operation = "previewing";
		this.state.error = "";
		this.changed();
		try {
			const preview = await this.request<MlSyncPreview>("/api/ml/preview", { datasetId });
			if (generation === this.generation && this.state.selectedDatasetId === datasetId) this.state.preview = preview;
		} catch (error) {
			if (generation === this.generation) this.state.error = safeError(error);
		} finally {
			if (generation === this.generation) {
				this.state.operation = "idle";
				this.changed();
			}
		}
	}

	/** Confirms only the opaque server preview ID, never a browser-edited payload. */
	async sync(): Promise<void> {
		if (!this.canSync || !this.state.preview) return;
		const previewId = this.state.preview.previewId;
		const generation = ++this.generation;
		this.state.preview = undefined;
		this.state.operation = "syncing";
		this.state.error = "";
		this.changed();
		try {
			const sync = await this.request<MlSyncState>("/api/ml/sync", { previewId });
			if (generation !== this.generation) return;
			this.setSync(sync);
			this.updatePendingOperation(sync);
		} catch (error) {
			if (generation === this.generation) {
				this.state.requiresRefresh = true;
				this.state.error = `${safeError(error)} 同步结果暂不能确认，请刷新版本列表后核对状态。`;
			}
		} finally {
			if (generation === this.generation) {
				this.state.operation = "idle";
				this.changed();
			}
		}
	}

	/** Reconciles an uncertain or submitted operation by its server-owned operation ID. */
	async reconcile(operationId?: string): Promise<void> {
		const activeSync = this.state.sync;
		const activeOperation =
			activeSync?.kind === "uncertain" || activeSync?.kind === "submitted" ? activeSync : undefined;
		if (operationId === undefined) {
			if (!this.canReconcile || !activeOperation) return;
			operationId = activeOperation.operationId;
		} else if (!this.canReconcilePending(operationId)) return;
		const reconcilesActive = activeOperation?.operationId === operationId;
		const generation = ++this.generation;
		this.state.operation = "reconciling";
		this.state.error = "";
		this.changed();
		try {
			const sync = await this.request<MlSyncState>("/api/ml/reconcile", { operationId });
			if (generation === this.generation) {
				if (reconcilesActive) this.setSync(sync);
				this.updatePendingOperation(sync);
			}
		} catch (error) {
			if (generation === this.generation) this.state.error = safeError(error);
		} finally {
			if (generation === this.generation) {
				this.state.operation = "idle";
				this.changed();
			}
		}
	}

	/** Loads an immutable Label Studio annotation snapshot for the selected dataset. */
	async loadAnnotations(): Promise<void> {
		if (!this.canLoadAnnotations || !this.state.selectedDatasetId) return;
		const datasetId = this.state.selectedDatasetId;
		const generation = ++this.generation;
		this.state.annotations = undefined;
		this.state.operation = "loadingAnnotations";
		this.state.error = "";
		this.changed();
		try {
			const annotations = await this.request<MlAnnotationVersion>("/api/ml/annotations", { datasetId });
			if (generation === this.generation && this.state.selectedDatasetId === datasetId) {
				this.state.annotations = annotations;
				this.state.datasets = this.state.datasets.map((entry) =>
					entry.dataset.id === datasetId
						? {
								...entry,
								annotationVersions: [
									annotations,
									...entry.annotationVersions.filter((version) => version.id !== annotations.id),
								],
							}
						: entry,
				);
			}
		} catch (error) {
			if (generation === this.generation) this.state.error = safeError(error);
		} finally {
			if (generation === this.generation) {
				this.state.operation = "idle";
				this.changed();
			}
		}
	}

	/** Discards preview consent when the upload form changes the proposed classes. */
	invalidateConsent(): void {
		if (!this.state.preview && this.state.operation !== "previewing") return;
		this.generation++;
		this.state.preview = undefined;
		if (this.state.operation === "previewing") this.state.operation = "idle";
		this.changed();
	}

	private async request<T>(path: string, body?: object): Promise<T> {
		let response: Response;
		try {
			const transport = this.fetch;
			response = await transport(
				path,
				body === undefined
					? { cache: "no-store" }
					: {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify(body),
						},
			);
		} catch {
			throw new MlPanelError("无法连接机器学习数据服务。");
		}
		let data: unknown;
		try {
			data = await response.json();
		} catch {
			if (!response.ok) throw new MlPanelError(`机器学习数据服务请求失败 (${response.status})。`);
			throw new MlPanelError("机器学习数据服务返回了无效响应。");
		}
		if (!response.ok) {
			throw new MlPanelError(
				typeof data === "object" && data !== null && "error" in data && typeof data.error === "string"
					? data.error
					: `机器学习数据服务请求失败 (${response.status})。`,
			);
		}
		return data as T;
	}

	private setSync(sync: MlSyncState): void {
		this.state.sync = sync;
		this.state.datasets = this.state.datasets.map((entry) =>
			entry.dataset.id === sync.datasetId ? { ...entry, sync } : entry,
		);
	}

	private updatePendingOperation(sync: MlSyncState): void {
		if (sync.kind === "local") return;
		const remainsPending = sync.kind === "submitted" || sync.kind === "uncertain";
		this.state.datasets = this.state.datasets.map((entry) => {
			if (entry.dataset.id !== sync.datasetId) return entry;
			const pendingOperations = entry.pendingOperations.filter(
				(operation) => operation.operationId !== sync.operationId,
			);
			if (remainsPending) pendingOperations.push(sync);
			return { ...entry, pendingOperations };
		});
	}

	private clearSelection(): void {
		this.state.selectedDatasetId = undefined;
		this.state.dataset = undefined;
		this.state.sync = undefined;
		this.state.preview = undefined;
		this.state.annotations = undefined;
	}

	private fail(message: string): false {
		this.state.error = message;
		this.changed();
		return false;
	}

	private failActiveUpload(generation: number, message: string): false {
		if (generation === this.generation) {
			this.state.operation = "idle";
			this.state.error = message;
			this.changed();
		}
		return false;
	}
}

/** Builds a safe Label Studio project URL using the documented project data route. */
export function labelStudioProjectUrl(base: string, projectId: number): string {
	return `${base}/projects/${projectId}/data`;
}

/** Writes JSON into a text node without interpreting API values as markup. */
export function writeMlJsonText(target: Pick<HTMLElement, "textContent">, value: unknown): void {
	target.textContent = JSON.stringify(value, null, 2) ?? "";
}

/** Rebuilds a button list and restores focus only when the same item remains. */
export function renderButtonListPreservingFocus(
	list: HTMLElement,
	render: (list: HTMLElement) => ReadonlyMap<string, HTMLButtonElement>,
): void {
	const focusedItemId = list.querySelector<HTMLButtonElement>("[data-list-item-id]:focus")?.dataset.listItemId;
	list.replaceChildren();
	const renderedItems = render(list);
	if (focusedItemId) renderedItems.get(focusedItemId)?.focus({ preventScroll: true });
}

/** Mounts the ML data page and refreshes it when the page becomes active. */
export function mountMlPanel(): { activate: () => void; refresh: () => Promise<void> } {
	const status = get("ml-status", "p");
	const target = get("ml-target", "p");
	const statusLink = get("ml-link", "a");
	const refreshButton = get("ml-refresh", "button");
	const datasetList = get("ml-datasets", "div");
	const fileInput = get("ml-file", "input");
	const nameInput = get("ml-name", "input");
	const classesInput = get("ml-classes", "textarea");
	const uploadButton = get("ml-upload", "button");
	const datasetSummary = get("ml-dataset-summary", "p");
	const sampleList = get("ml-samples", "div");
	const pendingOperations = get("ml-pending-operations", "div");
	const previewButton = get("ml-preview-button", "button");
	const previewSection = get("ml-preview-section", "section");
	const previewProject = get("ml-preview-project", "pre");
	const previewTasks = get("ml-preview-tasks", "pre");
	const syncButton = get("ml-sync-button", "button");
	const syncState = get("ml-sync-state", "div");
	const reconcileButton = get("ml-reconcile", "button");
	const annotationButton = get("ml-annotations-button", "button");
	const annotationSummary = get("ml-annotation-summary", "p");
	const annotationRows = get("ml-annotation-rows", "div");
	const error = get("ml-error", "p");
	let suggestedName = "";
	let displayedPreview: MlSyncPreview | undefined;
	const controller = new MlPanelController(() => {
		const state = controller.state;
		status.textContent =
			state.operation === "refreshing"
				? "正在检查 Label Studio…"
				: state.status
					? {
							ready: "Label Studio 已连接",
							disabled: "Label Studio 未启用",
							unavailable: "Label Studio 不可用",
							unauthenticated: "Label Studio 需要登录",
						}[state.status.kind]
					: "尚未检查 Label Studio 连接";
		const configuredUrl = state.status?.url;
		target.textContent = configuredUrl
			? `服务地址：${configuredUrl}\n用户 ID：${state.status?.userId ?? "—"}\n组织 ID：${state.status?.organizationId ?? "—"}`
			: "请在服务端配置 Label Studio 地址，再刷新连接。";
		statusLink.hidden = !configuredUrl;
		if (configuredUrl) statusLink.href = configuredUrl;
		refreshButton.disabled = state.operation !== "idle" && state.operation !== "previewing";
		uploadButton.disabled = !controller.canUpload;
		fileInput.disabled = !controller.canUpload;
		nameInput.disabled = !controller.canUpload;
		classesInput.disabled = !controller.canUpload;
		previewButton.disabled = !controller.canPreview;
		previewButton.textContent = state.operation === "previewing" ? "正在生成预览…" : "生成同步预览";
		syncButton.disabled = !controller.canSync;
		syncButton.hidden = !state.preview && state.operation !== "syncing";
		syncButton.textContent = state.operation === "syncing" ? "正在导入…" : "确认导入 Label Studio";
		reconcileButton.hidden = state.sync?.kind !== "uncertain" && state.sync?.kind !== "submitted";
		reconcileButton.disabled = !controller.canReconcile;
		reconcileButton.textContent = state.operation === "reconciling" ? "正在核对…" : "只核对上游状态";
		annotationButton.disabled = !controller.canLoadAnnotations;
		annotationButton.textContent = state.operation === "loadingAnnotations" ? "正在读取…" : "读取标注快照";
		error.textContent = state.error;
		error.hidden = !state.error;
		renderDatasetList(datasetList, state.datasets, state.selectedDatasetId, controller);
		renderDatasetSummary(datasetSummary, state.dataset);
		renderSamples(sampleList, state.dataset?.samples ?? []);
		renderSyncState(syncState, state.sync);
		renderPendingOperations(
			pendingOperations,
			state.datasets.find((entry) => entry.dataset.id === state.selectedDatasetId)?.pendingOperations ?? [],
			state.sync,
			state.status,
			controller,
		);
		previewSection.hidden = !state.preview;
		if (displayedPreview !== state.preview) {
			writeMlJsonText(previewProject, state.preview?.project);
			writeMlJsonText(previewTasks, state.preview?.tasks);
			displayedPreview = state.preview;
		}
		renderAnnotations(
			annotationSummary,
			annotationRows,
			state.annotations,
			state.datasets.find((entry) => entry.dataset.id === state.selectedDatasetId),
		);
	});
	refreshButton.addEventListener("click", () => void controller.refresh());
	fileInput.addEventListener("change", () => {
		const file = fileInput.files?.[0];
		if (!file) return;
		if (!nameInput.value || nameInput.value === suggestedName) nameInput.value = file.name;
		suggestedName = file.name;
	});
	classesInput.addEventListener("input", () => controller.invalidateConsent());
	get("ml-upload-form", "form").addEventListener("submit", async (event) => {
		event.preventDefault();
		const file = fileInput.files?.[0];
		if (!file) return;
		if (await controller.upload(file, nameInput.value || file.name, classesInput.value)) {
			fileInput.value = "";
			nameInput.value = "";
			classesInput.value = "";
			suggestedName = "";
		}
	});
	previewButton.addEventListener("click", () => void controller.preview());
	syncButton.addEventListener("click", () => void controller.sync());
	reconcileButton.addEventListener("click", () => void controller.reconcile());
	annotationButton.addEventListener("click", () => void controller.loadAnnotations());
	return {
		activate: () => {
			void controller.refresh();
		},
		refresh: () => controller.refresh(),
	};
}

function renderDatasetList(
	list: HTMLElement,
	datasets: MlDatasetView[],
	selectedDatasetId: string | undefined,
	controller: MlPanelController,
): void {
	renderButtonListPreservingFocus(list, (list) => {
		const buttons = new Map<string, HTMLButtonElement>();
		for (const view of datasets) {
			const button = element("button", "ml-dataset-item");
			button.type = "button";
			button.dataset.listItemId = view.dataset.id;
			button.setAttribute("aria-pressed", String(view.dataset.id === selectedDatasetId));
			button.disabled = !controller.canSelectDataset;
			button.append(
				element("strong", "", view.dataset.name),
				element("span", "", `${view.dataset.sampleCount} 条样本 · ${view.dataset.classes.length} 类`),
				element("small", "", syncKindLabel(view.sync.kind)),
			);
			button.addEventListener("click", () => void controller.selectDataset(view.dataset.id));
			buttons.set(view.dataset.id, button);
			list.append(button);
		}
		if (!datasets.length)
			list.append(element("p", "ml-empty", "尚无本地数据版本。选择 CSV 或 JSON 文件后，可显式保存一个版本。"));
		return buttons;
	});
}

function renderDatasetSummary(node: HTMLElement, dataset: MlDataset | undefined): void {
	if (!dataset) {
		node.textContent = "选择一个数据版本查看样本和分布。";
		return;
	}
	const { manifest } = dataset;
	node.textContent = [
		`版本：${manifest.name} · ${manifest.id}`,
		`来源：${manifest.source.format.toUpperCase()} · ${manifest.source.bytes} bytes · SHA-256 ${manifest.source.sha256}`,
		`样本：${manifest.sampleCount} · 类别：${manifest.classes.join("、") || "未推断"}`,
		`划分：训练 ${manifest.splitCounts.train} · 验证 ${manifest.splitCounts.validation} · 测试 ${manifest.splitCounts.test} · 未分配 ${manifest.splitCounts.unassigned}`,
	].join("\n");
}

function renderSamples(list: HTMLElement, samples: MlSample[]): void {
	list.replaceChildren();
	for (const sample of samples.slice(0, 20)) {
		const card = element("article", "ml-sample");
		card.append(
			element("strong", "", sample.sample_id),
			element("p", "", sample.text),
			element("small", "", `参考标签：${sample.label ?? "未提供"} · 划分：${sample.split ?? "未分配"}`),
		);
		list.append(card);
	}
	if (!samples.length) list.append(element("p", "ml-empty", "此版本没有样本。"));
	else if (samples.length > 20) list.append(element("p", "ml-empty", `仅预览前 20 条，共 ${samples.length} 条。`));
}

/** Builds the status and project link from the immutable synchronization receipt. */
export function presentMlSyncState(sync: MlSyncState | undefined): {
	summary: string;
	projectUrl?: string;
	taskIds?: string;
} {
	if (!sync) return { summary: "尚无同步状态。" };
	switch (sync.kind) {
		case "local":
			return { summary: "此版本只保存在本地，尚未预览或导入。" };
		case "prepared":
			return { summary: `等待明确确认 · 操作 ${sync.operationId} · 阶段 ${sync.stage}` };
		case "submitted":
			return { summary: `已提交，需核对上游状态 · 操作 ${sync.operationId}` };
		case "uncertain":
			return { summary: `结果未知 · 操作 ${sync.operationId} · 请先核对上游状态` };
		case "rejected":
			return { summary: `上游拒绝了操作 ${sync.operationId} · 可检查配置后重新预览` };
		case "confirmed":
			return {
				summary: `已确认导入 · 项目 ${sync.projectId} · ${sync.taskMap.length} 个任务`,
				projectUrl: labelStudioProjectUrl(sync.target.url, sync.projectId),
				taskIds: sync.taskMap.map((entry) => `${entry.sampleId}: ${entry.taskId}`).join("\n"),
			};
	}
}

function renderSyncState(node: HTMLElement, sync: MlSyncState | undefined): void {
	const presentation = presentMlSyncState(sync);
	if (sync?.kind !== "confirmed") {
		node.textContent = presentation.summary;
		return;
	}
	node.replaceChildren(element("span", "", presentation.summary));
	if (presentation.projectUrl) {
		const link = element("a", "secondary-button", "打开 Label Studio 项目");
		link.href = presentation.projectUrl;
		link.target = "_blank";
		link.rel = "noopener noreferrer";
		node.append(link);
	}
	const pre = element("pre", "ml-task-ids", presentation.taskIds || "没有已确认任务");
	node.append(pre);
}

function renderPendingOperations(
	list: HTMLElement,
	operations: MlPendingOperation[],
	activeSync: MlSyncState | undefined,
	status: MlPlatformStatus | undefined,
	controller: MlPanelController,
): void {
	const activeOperationId = activeSync && activeSync.kind !== "local" ? activeSync.operationId : undefined;
	const pending = operations.filter((operation) => operation.operationId !== activeOperationId);
	renderButtonListPreservingFocus(list, (list) => {
		const buttons = new Map<string, HTMLButtonElement>();
		if (pending.length) list.append(element("h4", "", "其他未决操作"));
		for (const operation of pending) {
			const targetMatches = sameLabelStudioTarget(operation.target, status);
			const phase = operation.stage === "project" ? "项目创建" : `任务导入（项目 ${operation.projectId}）`;
			const reason = operation.kind === "uncertain" ? ` · 原因：${operation.reason}` : "";
			const row = element("article", "ml-sample ml-pending-operation");
			row.append(
				element(
					"p",
					"",
					`${operation.kind === "uncertain" ? "结果未知" : "已提交待核对"} · 操作 ${operation.operationId} · ${operation.target.url} · 用户 ${operation.target.userId} · 组织 ${operation.target.organizationId ?? "无"} · 阶段 ${phase}${reason}`,
				),
			);
			const button = element("button", "secondary-button", "只核对此操作");
			button.type = "button";
			button.dataset.listItemId = operation.operationId;
			button.setAttribute("aria-label", `核对操作 ${operation.operationId}`);
			button.disabled = !controller.canReconcilePending(operation.operationId);
			button.addEventListener("click", () => void controller.reconcile(operation.operationId));
			row.append(button);
			if (!targetMatches) row.append(element("small", "", "当前连接目标不同，请切回原目标后核对。"));
			buttons.set(operation.operationId, button);
			list.append(row);
		}
		if (!pending.length) list.append(element("p", "ml-empty", "没有其他需要核对的未决操作。"));
		return buttons;
	});
}

function renderAnnotations(
	summary: HTMLElement,
	list: HTMLElement,
	annotations: MlAnnotationVersion | undefined,
	view: MlDatasetView | undefined,
): void {
	list.replaceChildren();
	for (const version of view?.annotationVersions ?? []) {
		list.append(
			element(
				"p",
				"ml-annotation-version",
				`版本 ${version.id} · ${version.createdAt} · 已标 ${version.labeledCount} · 未标 ${version.unlabeledCount} · 冲突 ${version.conflictCount}`,
			),
		);
	}
	if (!annotations) {
		summary.textContent = "标注来自 Label Studio，读取后按样本关联另存为本地版本；未标注样本和冲突需要处理。";
		return;
	}
	summary.textContent = `快照 ${annotations.id} · 已标 ${annotations.labeledCount} · 未标 ${annotations.unlabeledCount} · 冲突 ${annotations.conflictCount}。标注来自 Label Studio，已另存为版本；未标注样本和冲突需要处理。`;
	for (const row of annotations.rows) list.append(renderAnnotationRow(row));
	if (!annotations.rows.length) list.append(element("p", "ml-empty", "快照中没有可对应的样本。"));
}

function renderAnnotationRow(row: MlAnnotationRow): HTMLElement {
	const status = row.status === "unlabeled" ? "未标注" : row.status === "conflict" ? "冲突" : "一致";
	const labels =
		row.status === "consistent"
			? `解析标签：${row.resolvedLabel}`
			: row.annotations.map((value) => value.label).join("、");
	const card = element("article", `ml-sample ml-annotation ${row.status}`);
	card.append(
		element("strong", "", row.sampleId),
		element("p", "", `${status} · 任务 ${row.taskId}${row.split ? ` · ${row.split}` : ""}`),
		element("small", "", labels || "没有标注值"),
	);
	return card;
}

function syncKindLabel(kind: MlSyncState["kind"]): string {
	return {
		local: "本地版本",
		prepared: "等待确认",
		submitted: "已提交，待核对",
		uncertain: "结果未知，需核对",
		rejected: "上游拒绝",
		confirmed: "已确认导入",
	}[kind];
}

function safeError(error: unknown): string {
	return error instanceof MlPanelError ? error.message : "机器学习数据服务请求失败。";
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

class MlPanelError extends Error {}

function sameLabelStudioTarget(target: MlSyncTarget, status: MlPlatformStatus | undefined): boolean {
	return (
		status?.kind === "ready" &&
		status.url === target.url &&
		status.userId === target.userId &&
		status.organizationId === target.organizationId
	);
}

function hasPendingSyncForReadyTarget(sync: MlSyncState | undefined, status: MlPlatformStatus | undefined): boolean {
	if (sync?.kind !== "uncertain" && sync?.kind !== "submitted") return false;
	return sameLabelStudioTarget(sync.target, status);
}
