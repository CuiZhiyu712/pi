/// <reference lib="dom" />
// Owns the fixed-source local ML evaluation controls and safe result rendering.

import type { MlEvaluationRunRecord } from "./ml/evaluation/run-store.ts";
import type { MlEvaluationResult } from "./ml/evaluation/types.ts";
import type { MlDatasetView } from "./ml/integration-types.ts";
import type { MlDatasetFormat } from "./ml/types.ts";

const storageKey = "personal-agent:ml-evaluation:pending:v1";
const maxPredictionBytes = 1024 * 1024;
const maxPredictions = 2000;
const maxLabelScalars = 100;
const uuidV4Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha256Pattern = /^[a-f0-9]{64}$/;

/** Stores only the local run identity and the fixed source needed to retry it. */
export interface MlEvaluationStorage {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
}

type MlEvaluationSource = Pick<MlDatasetView, "dataset" | "annotationVersions">;

interface MlEvaluationPendingRun {
	schemaVersion: 1;
	kind: "retryable";
	runId: string;
	datasetId: string;
	annotationVersionId: string;
	predictionFileSha256: string;
}

type MlEvaluationOperation =
	| { kind: "idle" }
	| { kind: "refreshing" }
	| { kind: "reading_file" }
	| { kind: "posting"; runId: string }
	| { kind: "reading_run"; runId: string };

type MlEvaluationStorageProblem = "read_failed" | "invalid_record" | "write_failed" | undefined;

interface MlEvaluationClientState {
	sources: MlEvaluationSource[];
	selectedDatasetId: string | undefined;
	selectedAnnotationVersionId: string | undefined;
	pendingRun: MlEvaluationPendingRun | undefined;
	runIdInput: string;
	record: MlEvaluationRunRecord | undefined;
	operation: MlEvaluationOperation;
	status: string;
	error: string;
	storageProblem: MlEvaluationStorageProblem;
	storageError: string;
}

/** Controls fixed local sources, explicit prediction files, and ID-based run recovery. */
export class MlEvaluationClientController {
	readonly state: MlEvaluationClientState = {
		sources: [],
		selectedDatasetId: undefined,
		selectedAnnotationVersionId: undefined,
		pendingRun: undefined,
		runIdInput: "",
		record: undefined,
		operation: { kind: "idle" },
		status: "尚未读取本地数据集和标注版本。",
		error: "",
		storageProblem: undefined,
		storageError: "",
	};
	private readonly onChange: () => void;
	private readonly storage: MlEvaluationStorage;
	private readonly transport: typeof fetch;
	private generation = 0;
	private opened = false;
	private disposed = false;

	constructor(changed: () => void, storage: MlEvaluationStorage, transport: typeof fetch = fetch) {
		this.onChange = changed;
		this.storage = storage;
		this.transport = transport;
		this.readStoredRun();
	}

	get canStartNew(): boolean {
		const source = this.selectedSource();
		return (
			this.state.operation.kind === "idle" &&
			this.state.storageProblem === undefined &&
			source !== undefined &&
			source.dataset.classes.length > 0 &&
			source.dataset.splitCounts.test > 0
		);
	}

	get canRetry(): boolean {
		const pending = this.state.pendingRun;
		const source = this.selectedSource();
		return (
			this.state.operation.kind === "idle" &&
			pending !== undefined &&
			this.state.record?.runId !== pending.runId &&
			this.state.storageProblem !== "read_failed" &&
			this.state.storageProblem !== "invalid_record" &&
			source !== undefined &&
			source.dataset.id === pending.datasetId &&
			source.annotationVersion.id === pending.annotationVersionId
		);
	}

	/** Reads local dataset summaries and the saved run ID without submitting work. */
	async open(): Promise<void> {
		if (this.disposed) return;
		this.opened = true;
		await this.refresh();
	}

	/** Invalidates this dialog's reads but never cancels a local evaluation POST. */
	close(): void {
		this.opened = false;
		this.generation++;
		if (this.state.operation.kind !== "posting") this.state.operation = { kind: "idle" };
		this.changed();
	}

	/** Permanently releases the panel callback and invalidates any outstanding reads. */
	dispose(): void {
		this.close();
		this.disposed = true;
	}

	/** Refreshes fixed local source options and reads the saved run ID with GET only. */
	async refresh(): Promise<void> {
		if (this.disposed || this.state.operation.kind !== "idle") return;
		const generation = ++this.generation;
		const pendingRun = this.state.pendingRun;
		this.state.operation = { kind: "refreshing" };
		this.state.error = "";
		this.state.status = "正在读取本地数据集和恢复的评测…";
		this.changed();

		const sourceRequest = this.request("/api/ml/datasets", { method: "GET", cache: "no-store" }).then(
			parseSourceList,
		);
		const runRequest = pendingRun
			? this.request(`/api/ml/evaluations/runs/${encodeURIComponent(pendingRun.runId)}`, {
					method: "GET",
					cache: "no-store",
				}).then((value) => parseRunRecord(value, pendingRun.runId))
			: Promise.resolve(undefined);
		const [sourcesResult, runResult] = await Promise.allSettled([sourceRequest, runRequest] as const);
		if (generation !== this.generation) return;

		const errors: string[] = [];
		if (sourcesResult.status === "fulfilled") {
			this.acceptSources(sourcesResult.value);
			this.state.status = "本地数据集和固定标注版本已读取；未访问远端标注平台。";
		} else {
			this.state.status = "本地数据源暂不可用；仍可手工只读读取运行 ID。";
			errors.push(safeError(sourcesResult.reason));
		}
		if (runResult.status === "fulfilled" && runResult.value) {
			try {
				this.assertPendingBinding(runResult.value, pendingRun);
				this.state.record = runResult.value;
				this.state.runIdInput = runResult.value.runId;
				this.state.status = "已只读恢复本地评测结果。";
			} catch (error) {
				errors.push(safeError(error));
			}
		} else if (runResult.status === "rejected" && pendingRun) {
			errors.push(runReadError(runResult.reason, pendingRun.runId, pendingRun));
		}
		this.state.error = errors.join(" ");
		this.state.operation = { kind: "idle" };
		this.changed();
	}

	/** Selects one already-listed local dataset without choosing a version implicitly. */
	selectDataset(datasetId: string): void {
		if (this.state.operation.kind !== "idle" || !this.state.sources.some((entry) => entry.dataset.id === datasetId))
			return;
		if (this.state.selectedDatasetId === datasetId) return;
		this.state.selectedDatasetId = datasetId;
		this.state.selectedAnnotationVersionId = undefined;
		this.state.error = "";
		this.changed();
	}

	/** Selects one annotation snapshot listed for the selected local dataset. */
	selectAnnotationVersion(annotationVersionId: string): void {
		if (this.state.operation.kind !== "idle") return;
		const source = this.state.sources.find((entry) => entry.dataset.id === this.state.selectedDatasetId);
		if (!source?.annotationVersions.some((entry) => entry.id === annotationVersionId)) return;
		this.state.selectedAnnotationVersionId = annotationVersionId;
		this.state.error = "";
		this.changed();
	}

	/** Creates one UUIDv4 run after validating the selected file and persisting its retry identity. */
	async startNew(file: File | undefined): Promise<boolean> {
		if (!this.canStartNew) return false;
		const selected = this.selectedSource();
		if (!selected) return this.fail("请选择数据集和固定标注版本。");
		if (!file) return this.fail("请明确选择预测 JSON 文件。");
		const generation = ++this.generation;
		this.state.operation = { kind: "reading_file" };
		this.state.error = "";
		this.state.status = "正在验证预测文件…";
		this.changed();

		let prediction: ReadPredictionFileResult;
		try {
			prediction = await readPredictionFile(file, selected.dataset, selected.annotationVersion.id);
		} catch (error) {
			return this.finishFileFailure(generation, error);
		}
		if (generation !== this.generation) return false;

		let runId: string;
		try {
			runId = globalThis.crypto.randomUUID().toLowerCase();
		} catch {
			return this.finishFileFailure(generation, new MlEvaluationClientError("浏览器无法生成本地运行 ID。"));
		}
		const pendingRun: MlEvaluationPendingRun = {
			schemaVersion: 1,
			kind: "retryable",
			runId,
			datasetId: selected.dataset.id,
			annotationVersionId: selected.annotationVersion.id,
			predictionFileSha256: prediction.sha256,
		};
		this.state.pendingRun = pendingRun;
		this.state.runIdInput = runId;
		if (!this.persistPendingRun(pendingRun)) {
			this.state.operation = { kind: "idle" };
			this.state.status = "未发送评测；会话存储不可用，运行 ID 尚未安全保存。";
			this.changed();
			return false;
		}
		this.state.record = undefined;
		this.state.status = "运行 ID 已保存；正在本地计算评测…";
		return this.postPendingRun(pendingRun, prediction.json, generation);
	}

	/** Retries the saved ID only when the selected source and file bytes match exactly. */
	async retry(file: File | undefined): Promise<boolean> {
		if (!this.canRetry) return false;
		const pendingRun = this.state.pendingRun;
		const selected = this.selectedSource();
		if (!pendingRun || !selected) return false;
		if (!file) return this.fail("请选择与原评测相同的预测 JSON 文件后再重试。");
		const generation = ++this.generation;
		this.state.operation = { kind: "reading_file" };
		this.state.error = "";
		this.state.status = "正在核对原运行 ID、数据版本和预测文件…";
		this.changed();

		let prediction: ReadPredictionFileResult;
		try {
			prediction = await readPredictionFile(file, selected.dataset, selected.annotationVersion.id);
		} catch (error) {
			return this.finishFileFailure(generation, error);
		}
		if (generation !== this.generation) return false;
		if (
			selected.dataset.id !== pendingRun.datasetId ||
			selected.annotationVersion.id !== pendingRun.annotationVersionId ||
			prediction.sha256 !== pendingRun.predictionFileSha256
		)
			return this.finishFileFailure(
				generation,
				new MlEvaluationClientError("重试必须使用原数据集、原标注版本和完全相同的预测文件字节。"),
			);
		if (!this.persistPendingRun(pendingRun)) {
			this.state.operation = { kind: "idle" };
			this.state.status = "未发送重试；会话存储不可用，运行 ID 尚未安全保存。";
			this.changed();
			return false;
		}
		this.state.runIdInput = pendingRun.runId;
		return this.postPendingRun(pendingRun, prediction.json, generation);
	}

	/** Sets the visible run ID field without submitting a request. */
	setRunIdInput(value: string): void {
		if (this.state.operation.kind !== "idle") return;
		this.state.runIdInput = value;
		this.changed();
	}

	/** Reads the entered run ID with GET only; the ID remains available after a 404. */
	async readRun(runId = this.state.runIdInput): Promise<boolean> {
		if (this.disposed || this.state.operation.kind !== "idle") return false;
		const requestedRunId = runId.trim().toLowerCase();
		if (!uuidV4Pattern.test(requestedRunId)) return this.fail("请输入有效的 UUIDv4 运行 ID。");
		const generation = ++this.generation;
		this.state.runIdInput = requestedRunId;
		this.state.operation = { kind: "reading_run", runId: requestedRunId };
		this.state.error = "";
		this.state.status = "正在只读读取本地评测结果…";
		this.changed();
		try {
			const record = parseRunRecord(
				await this.request(`/api/ml/evaluations/runs/${encodeURIComponent(requestedRunId)}`, {
					method: "GET",
					cache: "no-store",
				}),
				requestedRunId,
			);
			if (generation !== this.generation) return false;
			this.assertPendingBinding(
				record,
				this.state.pendingRun?.runId === requestedRunId ? this.state.pendingRun : undefined,
			);
			this.state.record = record;
			this.state.status = "已只读读取本地评测结果。";
			return true;
		} catch (error) {
			if (generation === this.generation)
				this.state.error = runReadError(error, requestedRunId, this.state.pendingRun);
			return false;
		} finally {
			if (generation === this.generation) {
				this.state.operation = { kind: "idle" };
				this.changed();
			}
		}
	}

	/** Retries reading a session-storage pointer after the browser denied access. */
	recoverStorage(): boolean {
		if (this.state.operation.kind !== "idle") return false;
		this.readStoredRun();
		this.changed();
		return this.state.storageProblem === undefined;
	}

	/** Clears only a corrupt browser recovery pointer after an explicit user action. */
	clearStoredRun(): boolean {
		if (this.state.operation.kind !== "idle") return false;
		try {
			this.storage.removeItem(storageKey);
			if (this.storage.getItem(storageKey) !== null) throw new Error("storage pointer remains");
		} catch {
			this.setStorageProblem("read_failed");
			this.changed();
			return false;
		}
		this.state.pendingRun = undefined;
		this.state.storageProblem = undefined;
		this.state.storageError = "";
		this.state.error = "";
		this.state.status = "已清理损坏的浏览器恢复指针；本地评测记录未删除。";
		this.changed();
		return true;
	}

	private async postPendingRun(
		pendingRun: MlEvaluationPendingRun,
		predictionJson: string,
		generation: number,
	): Promise<boolean> {
		this.state.operation = { kind: "posting", runId: pendingRun.runId };
		this.state.error = "";
		this.changed();
		try {
			const record = parseRunRecord(
				await this.request("/api/ml/evaluations/runs", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ runId: pendingRun.runId, predictionJson }),
				}),
				pendingRun.runId,
			);
			this.assertPendingBinding(record, pendingRun);
			if (generation !== this.generation) return false;
			this.state.record = record;
			this.state.status = "本地评测完成，结果已保存在本机。";
			return true;
		} catch (error) {
			if (generation === this.generation) {
				this.state.error = safeError(error);
				this.state.status = "结果暂未确认；运行 ID 已保留，可只读重查或使用同一文件显式重试。";
			}
			return false;
		} finally {
			if (this.state.operation.kind === "posting" && this.state.operation.runId === pendingRun.runId) {
				this.state.operation = { kind: "idle" };
				this.changed();
				if (generation !== this.generation && this.opened && !this.disposed) void this.refresh();
			}
		}
	}

	private async request(path: string, init: RequestInit): Promise<unknown> {
		let response: Response;
		try {
			const transport = this.transport;
			response = await transport(path, init);
		} catch {
			throw new MlEvaluationClientError("无法连接本地 ML 评测服务。");
		}
		let data: unknown;
		try {
			data = await response.json();
		} catch {
			if (!response.ok)
				throw new MlEvaluationClientError(`本地 ML 评测请求失败 (${response.status})。`, response.status);
			throw invalidResponse();
		}
		if (!response.ok) {
			const message = serverErrorMessage(data);
			throw new MlEvaluationClientError(message ?? `本地 ML 评测请求失败 (${response.status})。`, response.status);
		}
		return data;
	}

	private selectedSource():
		| { dataset: MlEvaluationSource["dataset"]; annotationVersion: MlEvaluationSource["annotationVersions"][number] }
		| undefined {
		const source = this.state.sources.find((entry) => entry.dataset.id === this.state.selectedDatasetId);
		const annotationVersion = source?.annotationVersions.find(
			(entry) => entry.id === this.state.selectedAnnotationVersionId,
		);
		return source && annotationVersion ? { dataset: source.dataset, annotationVersion } : undefined;
	}

	private acceptSources(sources: MlEvaluationSource[]): void {
		this.state.sources = sources;
		const selected = sources.find((entry) => entry.dataset.id === this.state.selectedDatasetId);
		if (!selected) {
			this.state.selectedDatasetId = undefined;
			this.state.selectedAnnotationVersionId = undefined;
			return;
		}
		if (!selected.annotationVersions.some((entry) => entry.id === this.state.selectedAnnotationVersionId))
			this.state.selectedAnnotationVersionId = undefined;
	}

	private assertPendingBinding(record: MlEvaluationRunRecord, pending: MlEvaluationPendingRun | undefined): void {
		if (
			pending &&
			(record.runId !== pending.runId ||
				record.predictionFileSha256 !== pending.predictionFileSha256 ||
				record.result.datasetId !== pending.datasetId ||
				record.result.annotationVersionId !== pending.annotationVersionId)
		)
			throw invalidResponse();
	}

	private persistPendingRun(pendingRun: MlEvaluationPendingRun): boolean {
		try {
			this.storage.setItem(storageKey, JSON.stringify(pendingRun));
			this.state.storageProblem = undefined;
			this.state.storageError = "";
			return true;
		} catch {
			this.setStorageProblem("write_failed");
			return false;
		}
	}

	private readStoredRun(): void {
		let raw: string | null;
		try {
			raw = this.storage.getItem(storageKey);
		} catch {
			this.setStorageProblem("read_failed");
			return;
		}
		if (raw === null) {
			this.state.pendingRun = undefined;
			this.state.storageProblem = undefined;
			this.state.storageError = "";
			return;
		}
		try {
			const value: unknown = JSON.parse(raw);
			const pending = parsePendingRun(value);
			this.state.pendingRun = pending;
			this.state.runIdInput = pending.runId;
			if (this.state.selectedDatasetId === undefined) this.state.selectedDatasetId = pending.datasetId;
			if (this.state.selectedAnnotationVersionId === undefined)
				this.state.selectedAnnotationVersionId = pending.annotationVersionId;
			this.state.storageProblem = undefined;
			this.state.storageError = "";
		} catch {
			this.state.pendingRun = undefined;
			this.setStorageProblem("invalid_record");
		}
	}

	private setStorageProblem(problem: Exclude<MlEvaluationStorageProblem, undefined>): void {
		this.state.storageProblem = problem;
		this.state.storageError = {
			read_failed: "无法读取浏览器会话存储；新评测被阻止，仍可手工只读读取运行 ID。",
			invalid_record: "浏览器中的评测恢复记录无效；请重试读取或显式清理该恢复指针。",
			write_failed: "无法保存浏览器会话存储中的运行 ID；评测请求未发送。",
		}[problem];
	}

	private finishFileFailure(generation: number, error: unknown): false {
		if (generation === this.generation) {
			this.state.operation = { kind: "idle" };
			this.state.error = safeError(error);
			this.state.status = "预测文件未发送；修正输入后可以继续。";
			this.changed();
		}
		return false;
	}

	private fail(message: string): false {
		this.state.error = message;
		this.changed();
		return false;
	}

	private changed(): void {
		if (!this.disposed) this.onChange();
	}
}

/** Mounts the independent local evaluation controls in the workbench. */
export function mountMlEvaluationPanel(changed: () => void = () => {}): {
	activate: () => Promise<void>;
	deactivate: () => void;
	dispose: () => void;
	currentRun: () => MlEvaluationRunRecord | undefined;
	readRun: (runId: string) => Promise<boolean>;
} {
	const refreshButton = get("ml-evaluation-refresh", "button");
	const datasetSelect = get("ml-evaluation-dataset", "select");
	const annotationSelect = get("ml-evaluation-annotation", "select");
	const fileInput = get("ml-evaluation-file", "input");
	const startButton = get("ml-evaluation-start", "button");
	const retryButton = get("ml-evaluation-retry", "button");
	const runIdInput = get("ml-evaluation-run-id", "input");
	const readButton = get("ml-evaluation-read", "button");
	const storageRetryButton = get("ml-evaluation-storage-retry", "button");
	const storageClearButton = get("ml-evaluation-storage-clear", "button");
	const status = get("ml-evaluation-status", "p");
	const error = get("ml-evaluation-error", "p");
	const storageError = get("ml-evaluation-storage-error", "p");
	const recordSection = get("ml-evaluation-record", "section");
	const recordSummary = get("ml-evaluation-record-summary", "p");
	const metrics = get("ml-evaluation-metrics", "dl");
	const perClass = get("ml-evaluation-per-class", "div");
	const confusion = get("ml-evaluation-confusion", "div");
	const resultsSummary = get("ml-evaluation-results-summary", "summary");
	const results = get("ml-evaluation-results", "div");
	const storage: MlEvaluationStorage = {
		getItem: (key) => globalThis.sessionStorage.getItem(key),
		setItem: (key, value) => globalThis.sessionStorage.setItem(key, value),
		removeItem: (key) => globalThis.sessionStorage.removeItem(key),
	};
	let controller: MlEvaluationClientController;
	controller = new MlEvaluationClientController(() => renderPanel(), storage);
	const listeners: { node: HTMLElement; type: string; listener: EventListener }[] = [];
	const listen = (node: HTMLElement, type: string, listener: EventListener): void => {
		node.addEventListener(type, listener);
		listeners.push({ node, type, listener });
	};
	function renderPanel(): void {
		const state = controller.state;
		const busy = state.operation.kind !== "idle";
		status.textContent =
			state.operation.kind === "refreshing"
				? "正在读取本地数据集和恢复的评测…"
				: state.operation.kind === "reading_file"
					? "正在验证预测文件…"
					: state.operation.kind === "posting"
						? "正在本地计算评测…"
						: state.operation.kind === "reading_run"
							? "正在只读读取本地评测结果…"
							: state.status;
		refreshButton.disabled = busy;
		datasetSelect.disabled = busy;
		annotationSelect.disabled = busy || !state.selectedDatasetId;
		fileInput.disabled = busy;
		renderDatasetOptions(datasetSelect, state.sources, state.selectedDatasetId);
		renderAnnotationOptions(
			annotationSelect,
			state.sources.find((entry) => entry.dataset.id === state.selectedDatasetId)?.annotationVersions ?? [],
			state.selectedAnnotationVersionId,
		);
		if (document.activeElement !== runIdInput) runIdInput.value = state.runIdInput;
		runIdInput.disabled = busy;
		readButton.disabled = busy;
		startButton.disabled = busy || !controller.canStartNew || !fileInput.files?.length;
		retryButton.hidden = state.pendingRun === undefined;
		retryButton.disabled = busy || !controller.canRetry || !fileInput.files?.length;
		storageRetryButton.hidden = state.storageProblem !== "read_failed";
		storageRetryButton.disabled = busy;
		storageClearButton.hidden = state.storageProblem !== "invalid_record";
		storageClearButton.disabled = busy;
		status.setAttribute("aria-busy", String(busy));
		error.textContent = state.error;
		error.hidden = !state.error;
		storageError.textContent = state.storageError;
		storageError.hidden = !state.storageError;
		recordSection.hidden = state.record === undefined;
		if (state.record)
			renderRunRecord(recordSummary, metrics, perClass, confusion, resultsSummary, results, state.record);
		changed();
	}
	listen(refreshButton, "click", () => void controller.refresh());
	listen(datasetSelect, "change", () => controller.selectDataset(datasetSelect.value));
	listen(annotationSelect, "change", () => controller.selectAnnotationVersion(annotationSelect.value));
	listen(fileInput, "change", renderPanel);
	listen(startButton, "click", () => {
		const pendingRun = controller.state.pendingRun;
		if (
			pendingRun &&
			controller.state.record?.runId !== pendingRun.runId &&
			!globalThis.confirm(
				`当前尚未确认的本地评测运行 ID：${pendingRun.runId}。开始新评测只会替换浏览器恢复指针；本地记录不会删除。取消会保留此运行 ID。确认开始新评测？`,
			)
		)
			return;
		void controller.startNew(fileInput.files?.[0]);
	});
	listen(retryButton, "click", () => void controller.retry(fileInput.files?.[0]));
	listen(runIdInput, "input", () => controller.setRunIdInput(runIdInput.value));
	listen(readButton, "click", () => void controller.readRun(runIdInput.value));
	listen(storageRetryButton, "click", () => controller.recoverStorage());
	listen(storageClearButton, "click", () => controller.clearStoredRun());
	renderPanel();
	return {
		activate: () => controller.open(),
		deactivate: () => controller.close(),
		dispose: () => {
			for (const entry of listeners) entry.node.removeEventListener(entry.type, entry.listener);
			controller.dispose();
		},
		currentRun: () => controller.state.record,
		readRun: (runId) => controller.readRun(runId),
	};
}

function renderDatasetOptions(
	select: HTMLSelectElement,
	sources: MlEvaluationSource[],
	selectedId: string | undefined,
): void {
	select.replaceChildren(option("", "选择本地数据集"));
	for (const source of sources)
		select.append(
			option(
				source.dataset.id,
				`${source.dataset.name} · ${source.dataset.classes.length} 类 · 测试 ${source.dataset.splitCounts.test} 条`,
			),
		);
	select.value = selectedId ?? "";
}

function renderAnnotationOptions(
	select: HTMLSelectElement,
	versions: MlEvaluationSource["annotationVersions"],
	selectedId: string | undefined,
): void {
	select.replaceChildren(option("", versions.length ? "选择固定标注版本" : "此数据集没有标注版本"));
	for (const version of versions)
		select.append(
			option(
				version.id,
				`${version.createdAt} · 已标 ${version.labeledCount} · 未标 ${version.unlabeledCount} · 冲突 ${version.conflictCount}`,
			),
		);
	select.value = selectedId ?? "";
}

function renderRunRecord(
	summary: HTMLElement,
	metrics: HTMLDListElement,
	perClass: HTMLElement,
	confusion: HTMLElement,
	resultsSummary: HTMLElement,
	results: HTMLElement,
	record: MlEvaluationRunRecord,
): void {
	const result = record.result;
	summary.textContent = [
		`运行 ID：${record.runId}`,
		`创建时间：${record.createdAt}`,
		`数据集：${result.datasetId}`,
		`固定标注版本：${result.annotationVersionId}`,
		`来源：${result.provenance.kind === "unknown" ? "未确认；不能据此证明标注由人工完成" : "调用方声明合成来源；未认证该声明"}`,
	].join("\n");
	metrics.replaceChildren();
	const metricRows: [string, string][] = [
		["准确率", formatPercent(result.accuracy)],
		["macro-F1", formatPercent(result.macroF1)],
		["测试样本", String(result.testCount)],
		["预测覆盖率", formatPercent(result.predictionCoverage)],
		["标注覆盖率", formatPercent(result.goldCoverage)],
	];
	for (const [label, value] of metricRows) metrics.append(element("dt", "", label), element("dd", "", value));
	perClass.replaceChildren();
	for (const entry of result.perClassF1) {
		const row = element("p", "ml-evaluation-class-f1");
		row.append(element("strong", "", entry.label), element("span", "", formatPercent(entry.f1)));
		perClass.append(row);
	}
	confusion.replaceChildren(renderConfusionMatrix(result));
	resultsSummary.textContent = `样本结果（${result.rows.length}）`;
	results.replaceChildren();
	for (const row of result.rows) {
		const item = element("article", `ml-sample ml-evaluation-row${row.correct ? " correct" : " incorrect"}`);
		item.append(
			element("strong", "", row.sample_id),
			element("span", "", `真实标签：${row.gold_label}`),
			element("span", "", `预测标签：${row.predicted_label}`),
			element("small", "", row.correct ? "正确" : "不匹配"),
		);
		results.append(item);
	}
}

function renderConfusionMatrix(result: MlEvaluationResult): HTMLElement {
	const table = element("table", "ml-evaluation-confusion-table");
	table.append(element("caption", "", "混淆矩阵：行是真实标签，列是预测标签"));
	const head = element("thead");
	const headerRow = element("tr");
	const corner = element("th", "", "真实标签 / 预测标签");
	corner.scope = "col";
	headerRow.append(corner);
	for (const label of result.classes) {
		const column = element("th", "", label);
		column.scope = "col";
		headerRow.append(column);
	}
	head.append(headerRow);
	table.append(head);
	const body = element("tbody");
	for (let rowIndex = 0; rowIndex < result.classes.length; rowIndex++) {
		const row = element("tr");
		const rowLabel = element("th", "", result.classes[rowIndex] ?? "");
		rowLabel.scope = "row";
		row.append(rowLabel);
		for (const count of result.confusionMatrix[rowIndex] ?? []) row.append(element("td", "", String(count)));
		body.append(row);
	}
	table.append(body);
	return table;
}

async function readPredictionFile(
	file: File,
	dataset: MlEvaluationSource["dataset"],
	annotationVersionId: string,
): Promise<ReadPredictionFileResult> {
	if (!file.name.toLowerCase().endsWith(".json")) throw new MlEvaluationClientError("请选择 JSON 格式的预测文件。");
	if (file.size > maxPredictionBytes) throw new MlEvaluationClientError("预测文件不能超过 1 MiB。");
	let bytes: ArrayBuffer;
	try {
		bytes = await file.arrayBuffer();
	} catch {
		throw new MlEvaluationClientError("无法读取预测 JSON 文件。");
	}
	if (bytes.byteLength > maxPredictionBytes) throw new MlEvaluationClientError("预测文件不能超过 1 MiB。");
	let json: string;
	try {
		json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		throw new MlEvaluationClientError("预测文件不是有效的 UTF-8 文本。");
	}
	parsePredictionDocument(json, dataset, annotationVersionId);
	let digest: ArrayBuffer;
	try {
		digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
	} catch {
		throw new MlEvaluationClientError("浏览器无法核对预测文件字节；未发送评测。");
	}
	return {
		json,
		sha256: [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join(""),
	};
}

interface ReadPredictionFileResult {
	json: string;
	sha256: string;
}

function parsePredictionDocument(
	json: string,
	dataset: MlEvaluationSource["dataset"],
	annotationVersionId: string,
): void {
	let value: unknown;
	try {
		value = JSON.parse(json);
	} catch {
		throw new MlEvaluationClientError("预测文件不是有效的 JSON。");
	}
	if (
		!isRecord(value) ||
		!hasExactKeys(value, ["schemaVersion", "datasetId", "annotationVersionId", "predictions"]) ||
		value.schemaVersion !== 1 ||
		value.datasetId !== dataset.id ||
		value.annotationVersionId !== annotationVersionId ||
		!Array.isArray(value.predictions) ||
		value.predictions.length === 0 ||
		value.predictions.length > maxPredictions ||
		value.predictions.length !== dataset.splitCounts.test
	)
		throw new MlEvaluationClientError("预测文件必须对应当前选择的数据集、固定标注版本和完整测试集。");

	const predictionEntries: unknown[] = value.predictions;
	const seenIds = new Set<string>();
	for (const entry of predictionEntries) {
		if (!isRecord(entry) || !hasExactKeys(entry, ["sample_id", "split", "predicted_label"]))
			throw new MlEvaluationClientError("预测文件包含无效样本记录。");
		if (typeof entry.sample_id !== "string" || entry.split !== "test" || typeof entry.predicted_label !== "string")
			throw new MlEvaluationClientError("预测记录必须包含样本 ID、test 划分和预测标签。");
		const sampleIdScalars = unicodeScalarCount(entry.sample_id);
		const labelScalars = unicodeScalarCount(entry.predicted_label);
		if (
			entry.sample_id.length === 0 ||
			sampleIdScalars === null ||
			entry.predicted_label.length === 0 ||
			labelScalars === null ||
			labelScalars > maxLabelScalars ||
			!dataset.classes.includes(entry.predicted_label) ||
			seenIds.has(entry.sample_id)
		)
			throw new MlEvaluationClientError("预测文件包含重复样本 ID 或未定义类别。");
		seenIds.add(entry.sample_id);
	}
}

function parseSourceList(value: unknown): MlEvaluationSource[] {
	if (!Array.isArray(value)) throw invalidResponse();
	return value.map((entry: unknown) => {
		const record = recordValue(entry);
		const dataset = parseDatasetSummary(record.dataset);
		const annotationVersions = parseAnnotationVersions(record.annotationVersions, dataset.id);
		return { dataset, annotationVersions };
	});
}

function parseDatasetSummary(value: unknown): MlDatasetView["dataset"] {
	const record = recordValue(value);
	if (record.schemaVersion !== 1) throw invalidResponse();
	const source = recordValue(record.source);
	if (source.format !== "csv" && source.format !== "json") throw invalidResponse();
	const format: MlDatasetFormat = source.format;
	const splitCounts = recordValue(record.splitCounts);
	const classes = parseStringArray(record.classes);
	const dataset = {
		schemaVersion: 1 as const,
		id: hashField(record, "id"),
		name: nonEmptyStringField(record, "name"),
		source: {
			format,
			sha256: hashField(source, "sha256"),
			bytes: countField(source, "bytes"),
		},
		createdAt: nonEmptyStringField(record, "createdAt"),
		sampleCount: countField(record, "sampleCount"),
		classes,
		splitCounts: {
			train: countField(splitCounts, "train"),
			validation: countField(splitCounts, "validation"),
			test: countField(splitCounts, "test"),
			unassigned: countField(splitCounts, "unassigned"),
		},
	};
	if (
		dataset.splitCounts.train +
			dataset.splitCounts.validation +
			dataset.splitCounts.test +
			dataset.splitCounts.unassigned !==
			dataset.sampleCount ||
		classes.some((label) => {
			const scalarCount = unicodeScalarCount(label);
			return !label || label !== label.trim() || scalarCount === null || scalarCount > maxLabelScalars;
		}) ||
		new Set(classes).size !== classes.length
	)
		throw invalidResponse();
	return dataset;
}

function parseAnnotationVersions(value: unknown, datasetId: string): MlDatasetView["annotationVersions"] {
	if (!Array.isArray(value)) throw invalidResponse();
	return value.map((entry: unknown) => {
		const record = recordValue(entry);
		const version = {
			id: hashField(record, "id"),
			datasetId: hashField(record, "datasetId"),
			projectId: countField(record, "projectId"),
			createdAt: nonEmptyStringField(record, "createdAt"),
			labeledCount: countField(record, "labeledCount"),
			unlabeledCount: countField(record, "unlabeledCount"),
			conflictCount: countField(record, "conflictCount"),
		};
		if (version.datasetId !== datasetId) throw invalidResponse();
		return version;
	});
}

function parseRunRecord(value: unknown, requestedRunId: string): MlEvaluationRunRecord {
	const record = recordValue(value);
	if (
		!hasExactKeys(record, ["schemaVersion", "runId", "createdAt", "predictionFileSha256", "result", "contentHash"]) ||
		record.schemaVersion !== 1 ||
		!isUuidV4(record.runId) ||
		record.runId !== requestedRunId ||
		!isIsoTimestamp(record.createdAt) ||
		!isHash(record.predictionFileSha256) ||
		!isHash(record.contentHash)
	)
		throw invalidResponse();
	return {
		schemaVersion: 1,
		runId: record.runId,
		createdAt: record.createdAt,
		predictionFileSha256: record.predictionFileSha256,
		result: parseEvaluationResult(record.result),
		contentHash: record.contentHash,
	};
}

function parseEvaluationResult(value: unknown): MlEvaluationResult {
	const record = recordValue(value);
	if (
		!hasExactKeys(record, [
			"metricVersion",
			"datasetId",
			"annotationVersionId",
			"predictionSha256",
			"classOrderSha256",
			"classes",
			"testCount",
			"predictionCoverage",
			"goldCoverage",
			"confusionMatrix",
			"accuracy",
			"perClassF1",
			"macroF1",
			"rows",
			"provenance",
		]) ||
		record.metricVersion !== 1 ||
		!isHash(record.datasetId) ||
		!isHash(record.annotationVersionId) ||
		!isHash(record.predictionSha256) ||
		!isHash(record.classOrderSha256) ||
		!isCount(record.testCount) ||
		record.testCount < 1 ||
		record.testCount > maxPredictions ||
		record.predictionCoverage !== 1 ||
		record.goldCoverage !== 1 ||
		!isMetric(record.accuracy) ||
		!isMetric(record.macroF1)
	)
		throw invalidResponse();
	const classes = parseStringArray(record.classes);
	if (
		classes.length < 1 ||
		classes.length > 100 ||
		classes.some((label) => {
			const scalarCount = unicodeScalarCount(label);
			return !label || label !== label.trim() || scalarCount === null || scalarCount > maxLabelScalars;
		}) ||
		new Set(classes).size !== classes.length
	)
		throw invalidResponse();
	const classIndexes = new Set(classes);
	if (!Array.isArray(record.confusionMatrix) || record.confusionMatrix.length !== classes.length)
		throw invalidResponse();
	const confusionMatrix = record.confusionMatrix.map((entry: unknown) => {
		if (!Array.isArray(entry) || entry.length !== classes.length) throw invalidResponse();
		return entry.map((count: unknown) => {
			if (!isCount(count)) throw invalidResponse();
			return count;
		});
	});
	if (!Array.isArray(record.perClassF1) || record.perClassF1.length !== classes.length) throw invalidResponse();
	const perClassF1 = record.perClassF1.map((entry: unknown, index: number) => {
		const row = recordValue(entry);
		const label = classes[index];
		if (!label || !hasExactKeys(row, ["label", "f1"]) || row.label !== label || !isMetric(row.f1))
			throw invalidResponse();
		return { label, f1: row.f1 };
	});
	if (!Array.isArray(record.rows) || record.rows.length !== record.testCount) throw invalidResponse();
	const seenSampleIds = new Set<string>();
	const rows = record.rows.map((entry: unknown) => {
		const row = recordValue(entry);
		if (
			!hasExactKeys(row, ["sample_id", "gold_label", "predicted_label", "correct"]) ||
			typeof row.sample_id !== "string" ||
			row.sample_id.length === 0 ||
			unicodeScalarCount(row.sample_id) === null ||
			typeof row.gold_label !== "string" ||
			!classIndexes.has(row.gold_label) ||
			typeof row.predicted_label !== "string" ||
			!classIndexes.has(row.predicted_label) ||
			typeof row.correct !== "boolean" ||
			row.correct !== (row.gold_label === row.predicted_label) ||
			seenSampleIds.has(row.sample_id)
		)
			throw invalidResponse();
		seenSampleIds.add(row.sample_id);
		return {
			sample_id: row.sample_id,
			gold_label: row.gold_label,
			predicted_label: row.predicted_label,
			correct: row.correct,
		};
	});
	const provenance = recordValue(record.provenance);
	if (!hasExactKeys(provenance, ["kind"])) throw invalidResponse();
	let parsedProvenance: MlEvaluationResult["provenance"];
	switch (provenance.kind) {
		case "unknown":
			parsedProvenance = { kind: "unknown" };
			break;
		case "synthetic":
			parsedProvenance = { kind: "synthetic" };
			break;
		default:
			throw invalidResponse();
	}
	return {
		metricVersion: 1,
		datasetId: record.datasetId,
		annotationVersionId: record.annotationVersionId,
		predictionSha256: record.predictionSha256,
		classOrderSha256: record.classOrderSha256,
		classes,
		testCount: record.testCount,
		predictionCoverage: 1,
		goldCoverage: 1,
		confusionMatrix,
		accuracy: record.accuracy,
		perClassF1,
		macroF1: record.macroF1,
		rows,
		provenance: parsedProvenance,
	};
}

function parsePendingRun(value: unknown): MlEvaluationPendingRun {
	const record = recordValue(value);
	if (
		!hasExactKeys(record, [
			"schemaVersion",
			"kind",
			"runId",
			"datasetId",
			"annotationVersionId",
			"predictionFileSha256",
		]) ||
		record.schemaVersion !== 1 ||
		record.kind !== "retryable" ||
		!isUuidV4(record.runId) ||
		!isHash(record.datasetId) ||
		!isHash(record.annotationVersionId) ||
		!isHash(record.predictionFileSha256)
	)
		throw invalidResponse();
	return {
		schemaVersion: 1,
		kind: "retryable",
		runId: record.runId,
		datasetId: record.datasetId,
		annotationVersionId: record.annotationVersionId,
		predictionFileSha256: record.predictionFileSha256,
	};
}

function option(value: string, label: string): HTMLOptionElement {
	const node = element("option", "", label);
	node.value = value;
	return node;
}

function formatPercent(value: number): string {
	return `${(value * 100).toFixed(2)}%`;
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

function recordValue(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) throw invalidResponse();
	return value;
}

function parseStringArray(value: unknown): string[] {
	if (!Array.isArray(value)) throw invalidResponse();
	return value.map((entry: unknown) => {
		if (typeof entry !== "string") throw invalidResponse();
		return entry;
	});
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
	const keys = Object.keys(value);
	return keys.length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function countField(record: Record<string, unknown>, key: string): number {
	const value = record[key];
	if (!isCount(value)) throw invalidResponse();
	return value;
}

function nonEmptyStringField(record: Record<string, unknown>, key: string): string {
	const value = record[key];
	if (typeof value !== "string" || !value) throw invalidResponse();
	return value;
}

function hashField(record: Record<string, unknown>, key: string): string {
	const value = record[key];
	if (!isHash(value)) throw invalidResponse();
	return value;
}

function isHash(value: unknown): value is string {
	return typeof value === "string" && sha256Pattern.test(value);
}

function isUuidV4(value: unknown): value is string {
	return typeof value === "string" && uuidV4Pattern.test(value);
}

function isMetric(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function isIsoTimestamp(value: unknown): value is string {
	if (typeof value !== "string") return false;
	const timestamp = new Date(value);
	return Number.isFinite(timestamp.valueOf()) && timestamp.toISOString() === value;
}

function unicodeScalarCount(value: string): number | null {
	let count = 0;
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = value.charCodeAt(index + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return null;
			index++;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			return null;
		}
		count++;
	}
	return count;
}

function serverErrorMessage(value: unknown): string | undefined {
	if (!isRecord(value) || typeof value.error !== "string" || !value.error) return undefined;
	return value.error;
}

function safeError(error: unknown): string {
	return error instanceof MlEvaluationClientError ? error.message : "本地 ML 评测请求失败。";
}

function runReadError(error: unknown, requestedRunId: string, pendingRun: MlEvaluationPendingRun | undefined): string {
	if (!(error instanceof MlEvaluationClientError) || error.status !== 404) return safeError(error);
	if (pendingRun?.runId === requestedRunId)
		return `未找到本地评测运行 ${requestedRunId}；恢复指针仍保留此 ID，可重选原文件后显式重试此运行。`;
	if (pendingRun)
		return `未找到手工读取的运行 ${requestedRunId}；浏览器中保存的恢复 ID ${pendingRun.runId} 未改变。若显示同文件重试按钮，它只会使用 ${pendingRun.runId}，不会重试 ${requestedRunId}。`;
	return `未找到本地评测运行 ${requestedRunId}；浏览器没有为此 ID 保存预测文件身份，不能重试此评测。请核对运行 ID 后重新读取。`;
}

function invalidResponse(): MlEvaluationClientError {
	return new MlEvaluationClientError("本地 ML 评测服务返回了无效数据。");
}

class MlEvaluationClientError extends Error {
	readonly status: number | undefined;

	constructor(message: string, status?: number) {
		super(message);
		this.name = "MlEvaluationClientError";
		this.status = status;
	}
}
