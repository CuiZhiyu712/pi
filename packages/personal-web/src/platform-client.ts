/// <reference lib="dom" />
// Opik status and explicit, server-owned preview consent remain separate from chat state.
import { runPresentation } from "./client-helpers.ts";
import type { WorkbenchSnapshot } from "./shared.ts";

export interface PlatformContext {
	snapshot: WorkbenchSnapshot | undefined;
	connected: boolean;
	pending: boolean;
}

interface PlatformStatus {
	kind: "ready" | "unavailable" | "disabled";
	url?: string;
	workspace?: string;
	projectName?: string;
	datasetName?: string;
	error?: string;
}

interface ExportPreview {
	previewId: string;
	target: { url: string; workspace: string; projectName: string; datasetName: string };
	payload: unknown;
}

interface ExportResult {
	kind: "confirmed";
	exportId: string;
	traceId: string;
	datasetId: string;
	itemId: string;
	url: string;
}

interface PanelState {
	status: PlatformStatus | undefined;
	refreshing: boolean;
	operation: "idle" | "previewing" | "exporting";
	preview: ExportPreview | undefined;
	result: ExportResult | undefined;
	error: string;
}

/** Controls explicit export consent without mutating or submitting chat state. */
export class PlatformPanelController {
	readonly state: PanelState = {
		status: undefined,
		refreshing: false,
		operation: "idle",
		preview: undefined,
		result: undefined,
		error: "",
	};
	private readonly context: () => PlatformContext;
	private readonly changed: () => void;
	private readonly fetch: typeof fetch;
	private source: WorkbenchSnapshot | undefined;
	private generation = 0;

	constructor(context: () => PlatformContext, changed: () => void, transport: typeof fetch = fetch) {
		this.context = context;
		this.changed = changed;
		this.fetch = transport;
	}

	get canPreview(): boolean {
		const { snapshot, connected, pending } = this.context();
		return (
			!!snapshot &&
			connected &&
			!pending &&
			!snapshot.isStreaming &&
			!runPresentation(snapshot).busy &&
			!!snapshot.branch.leafId &&
			this.state.status?.kind === "ready" &&
			!this.state.refreshing &&
			this.state.operation === "idle"
		);
	}

	get canExport(): boolean {
		return this.canPreview && !!this.state.preview;
	}

	/** Retires consent whenever the source snapshot or chat availability changes. */
	update(): void {
		const { snapshot, connected, pending } = this.context();
		if (
			this.source &&
			(!snapshot ||
				!connected ||
				pending ||
				snapshot.isStreaming ||
				runPresentation(snapshot).busy ||
				this.source.epoch !== snapshot.epoch ||
				this.source.revision !== snapshot.revision)
		) {
			this.clearPreview();
		}
		this.changed();
	}

	/** Refreshes actual platform connectivity independently of the chat run. */
	async refresh(): Promise<void> {
		if (this.state.refreshing) return;
		this.clearPreview();
		this.state.refreshing = true;
		this.state.error = "";
		this.changed();
		try {
			this.state.status = await this.request<PlatformStatus>("/api/platforms/opik");
		} catch (error) {
			this.state.status = { kind: "unavailable", error: error instanceof Error ? error.message : String(error) };
		} finally {
			this.state.refreshing = false;
			this.changed();
		}
	}

	/** Requests the exact redacted payload, without uploading it to Opik. */
	async preview(): Promise<void> {
		if (!this.canPreview) return;
		this.clearPreview();
		const generation = this.generation;
		this.source = this.context().snapshot;
		this.state.operation = "previewing";
		this.state.error = "";
		this.changed();
		try {
			const preview = await this.request<ExportPreview>("/api/platforms/opik/preview", {});
			this.update();
			if (generation === this.generation) this.state.preview = preview;
		} catch (error) {
			if (generation === this.generation) this.state.error = error instanceof Error ? error.message : String(error);
		} finally {
			this.state.operation = "idle";
			this.changed();
		}
	}

	/** Confirms only the server preview ID and permits an explicit retry after failure. */
	async export(): Promise<void> {
		this.update();
		if (!this.canExport || !this.state.preview) return;
		const previewId = this.state.preview.previewId;
		this.state.operation = "exporting";
		this.state.error = "";
		this.changed();
		try {
			const result = await this.request<ExportResult>("/api/platforms/opik/export", { previewId });
			this.clearPreview();
			this.state.result = result;
		} catch (error) {
			this.state.error = error instanceof Error ? error.message : String(error);
		} finally {
			this.state.operation = "idle";
			this.changed();
		}
	}

	private clearPreview(): void {
		this.generation++;
		this.source = undefined;
		this.state.preview = undefined;
		this.state.result = undefined;
	}

	private async request<T>(path: string, body?: object): Promise<T> {
		const transport = this.fetch;
		const response = await transport(
			path,
			body === undefined
				? { cache: "no-store" }
				: {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify(body),
					},
		);
		// The same-origin HTTP response is the trust boundary; the local host owns successful DTOs.
		const data: unknown = await response.json();
		if (!response.ok) {
			throw new Error(
				typeof data === "object" && data !== null && "error" in data && typeof data.error === "string"
					? data.error
					: `请求失败 (${response.status})`,
			);
		}
		return data as T;
	}
}

/** Mounts the platform page; update performs no platform HTTP polling. */
export function mountPlatformPanel(context: () => PlatformContext): { update: () => void; activate: () => void } {
	const status = get("platform-status", "p");
	const target = get("platform-target", "p");
	const preview = get("platform-preview", "pre");
	const previewSection = get("platform-preview-section", "section");
	const result = get("platform-result", "p");
	const error = get("platform-error", "p");
	const openLink = get("platform-link", "a");
	const resultLink = get("platform-result-link", "a");
	const previewButton = get("platform-preview-button", "button");
	const exportButton = get("platform-export-button", "button");
	const refreshButton = get("platform-refresh", "button");
	let displayedPreview: ExportPreview | undefined;
	const controller = new PlatformPanelController(context, () => {
		const state = controller.state;
		status.textContent = state.refreshing
			? "正在检查 Opik 连接…"
			: state.status
				? { ready: "Opik 已连接", unavailable: "Opik 不可用", disabled: "Opik 未启用" }[state.status.kind]
				: "尚未检查 Opik 连接";
		const destination = state.preview?.target ?? state.status;
		target.textContent = destination?.url
			? `目标：${destination.url}\nOpik工作区：${destination.workspace ?? "—"}\n项目：${destination.projectName ?? "—"}\n数据集：${destination.datasetName ?? "—"}`
			: "请先按项目平台配置文档启用 Opik，再刷新连接。";
		openLink.hidden = !state.status?.url;
		if (state.status?.url) openLink.href = state.status.url;
		refreshButton.disabled = state.refreshing;
		previewButton.disabled = !controller.canPreview;
		previewButton.textContent = state.operation === "previewing" ? "正在生成预览…" : "预览当前分支";
		exportButton.disabled = !controller.canExport;
		exportButton.textContent = state.operation === "exporting" ? "正在导出…" : "确认导出到 Opik";
		previewSection.hidden = !state.preview;
		// JSON is displayed only as text; tool output and prompts never become executable markup.
		if (displayedPreview !== state.preview) {
			preview.textContent = state.preview ? JSON.stringify(state.preview.payload, null, 2) : "";
			displayedPreview = state.preview;
		}
		error.textContent = state.error || state.status?.error || "";
		error.hidden = !error.textContent;
		result.hidden = !state.result;
		result.textContent = state.result
			? `导出已确认\n导出：${state.result.exportId}\nTrace：${state.result.traceId}\n数据集：${state.result.datasetId}\n样本：${state.result.itemId}`
			: "";
		resultLink.hidden = !state.result;
		if (state.result) resultLink.href = state.result.url;
	});
	refreshButton.addEventListener("click", () => {
		void controller.refresh();
	});
	previewButton.addEventListener("click", () => {
		void controller.preview();
	});
	exportButton.addEventListener("click", () => {
		void controller.export();
	});
	return {
		update: () => controller.update(),
		activate: () => {
			void controller.refresh();
		},
	};
}

function get<K extends keyof HTMLElementTagNameMap>(id: string, tag: K): HTMLElementTagNameMap[K] {
	const node = document.getElementById(id);
	if (!node || node.localName !== tag) throw new Error(`Missing ${tag}#${id}`);
	// Static HTML owns the tag; validate the DOM boundary before assigning element-specific properties.
	return node as HTMLElementTagNameMap[K];
}
