/// <reference lib="dom" />
// Edits project defaults separately from the active chat and its streaming state.
import { runPresentation } from "./client-helpers.ts";
import { postDeliveryRequest } from "./delivery-client.ts";
import { type ProjectConfig, parseProjectConfig } from "./project-config.ts";
import type { ModelOption, WorkbenchSnapshot } from "./shared.ts";

interface ProjectDraft {
	model: ProjectConfig["model"];
	conventions: string;
	checks: string;
}

/** Keeps the loaded revision and unsaved edits together until a successful explicit reload or save. */
export class ProjectPanelController {
	config: ProjectConfig | undefined;
	draft: ProjectDraft | undefined;
	busy = false;
	runBusy = false;
	conflict = false;
	status = "";
	error = "";
	private readonly transport: typeof fetch;
	private readonly changed: () => void;
	private workspace: string | undefined;
	private generation = 0;

	constructor(changed: () => void, transport: typeof fetch = globalThis.fetch.bind(globalThis)) {
		this.changed = changed;
		this.transport = transport;
	}

	activate(): void {
		if (!this.draft) void this.reload();
	}

	/** A restarted host may serve a different project at the same URL. */
	updateWorkspace(path: string): void {
		const previous = this.workspace;
		this.workspace = path;
		if (previous === undefined || previous === path) return;
		this.generation++;
		this.busy = false;
		this.conflict = true;
		this.error = "工作目录已变化。请先复制需要保留的内容，再重新读取新项目配置。";
		this.status = this.draft ? "草稿已保留" : "";
		this.changed();
	}

	edit(draft: ProjectDraft): void {
		if (this.busy || !this.config) return;
		this.draft = draft;
		this.status = "有未保存的修改";
		if (!this.conflict) this.error = "";
		this.changed();
	}

	async save(): Promise<void> {
		if (!this.config || !this.draft || this.busy || this.conflict) return;
		const checks = this.draft.checks
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean);
		if (checks.length > 20 || checks.some((line) => line.length > 500) || this.draft.conventions.length > 8000) {
			this.error = "编码约定最多 8000 个字符，检查命令最多 20 条，每条最多 500 个字符。";
			this.changed();
			return;
		}
		await this.request({ ...this.config, ...this.draft, checks });
	}

	async reload(): Promise<void> {
		if (!this.busy) await this.request();
	}

	get canRunChecks(): boolean {
		return Boolean(this.config?.checks.length && !this.draft && !this.conflict && !this.busy && !this.runBusy);
	}

	async runChecks(): Promise<void> {
		if (!this.canRunChecks || !this.config) return;
		const generation = this.generation;
		this.busy = true;
		this.error = "";
		this.status = "正在请求检查…";
		this.changed();
		try {
			const error = await postDeliveryRequest(this.transport, {
				path: "/api/project/checks",
				body: { revision: this.config.revision },
			});
			if (generation !== this.generation) return;
			this.error = error;
			this.status = error ? "" : "检查已提交，结果见「交付报告」";
		} catch {
			if (generation !== this.generation) return;
			this.error = "无法确认检查是否启动，请检查连接和运行状态。";
			this.status = "";
		} finally {
			if (generation === this.generation) {
				this.busy = false;
				this.changed();
			}
		}
	}

	private async request(input?: ProjectConfig): Promise<void> {
		const generation = this.generation;
		this.busy = true;
		this.error = "";
		this.status = input ? "正在保存…" : "正在读取…";
		this.changed();
		try {
			const result = await this.transport(
				"/api/project",
				input
					? {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify(input),
						}
					: { method: "GET", cache: "no-store" },
			);
			if (generation !== this.generation) return;
			if (result.status === 409) {
				this.conflict = true;
				this.error = "项目配置已更改，草稿已保留。请先复制需要保留的内容，再重新读取。";
				return;
			}
			const value: unknown = await result.json();
			if (generation !== this.generation) return;
			if (!result.ok) {
				if (
					!value ||
					typeof value !== "object" ||
					!("error" in value) ||
					typeof value.error !== "string" ||
					!value.error
				)
					throw new Error();
				this.error = value.error;
				return;
			}
			const config = parseProjectConfig(value);
			if (!config || (input && config.workspace !== input.workspace)) throw new Error();
			this.config = config;
			this.draft = undefined;
			this.conflict = false;
			this.status = input ? "已保存项目配置" : "已读取项目配置";
		} catch {
			if (generation !== this.generation) return;
			this.error = input ? "无法确认保存结果，请检查连接后重新读取。" : "无法读取项目配置，请检查连接后重试。";
		} finally {
			if (generation === this.generation) {
				this.busy = false;
				if (this.error) this.status = this.draft ? "草稿已保留" : "";
				this.changed();
			}
		}
	}
}

/** Keep edits intact while streaming model choices and run availability. */
export function mountProjectPanel() {
	const form = get("project-form", "form");
	const fields = get("project-fields", "fieldset");
	const startupPath = get("settings-workspace", "p");
	const workspace = get("project-workspace", "p");
	const model = get("project-model", "select");
	const conventions = get("project-conventions", "textarea");
	const checks = get("project-checks", "textarea");
	const save = get("project-save", "button");
	const runChecks = get("project-run-checks", "button");
	const reload = get("project-reload", "button");
	const error = get("project-error", "p");
	const status = get("project-status", "span");
	const controller = new ProjectPanelController(render);
	let displayed: ProjectConfig | undefined;
	let available: ModelOption[] = [];
	let choices: ProjectConfig["model"][] = [];
	let active = false;

	function renderModels(): void {
		const selected = controller.draft ? controller.draft.model : displayed?.model;
		choices = [null, ...available.map(({ provider, id }) => ({ provider, id }))];
		model.replaceChildren(new Option("使用工作台默认模型", ""));
		for (const item of available)
			model.add(new Option(`${item.name} · ${item.provider}`, `${item.provider}/${item.id}`));
		if (!selected) return;
		const index = choices.findIndex((choice) => choice?.provider === selected.provider && choice.id === selected.id);
		if (index < 0) {
			choices.push(selected);
			const label = `${selected.provider}/${selected.id}`;
			model.add(new Option(`${label}（当前不可用）`, label));
		}
		model.selectedIndex = index < 0 ? choices.length - 1 : index;
	}

	function render(): void {
		if (controller.config && displayed !== controller.config) {
			displayed = controller.config;
			workspace.textContent = displayed.workspace;
			workspace.hidden = false;
			startupPath.hidden = true;
			conventions.value = displayed.conventions;
			checks.value = displayed.checks.join("\n");
			renderModels();
		}
		fields.disabled = controller.busy || !displayed;
		save.disabled = controller.busy || !controller.draft || controller.conflict;
		runChecks.disabled = !controller.canRunChecks;
		reload.disabled = controller.busy;
		reload.textContent = controller.draft ? "放弃草稿并重读" : "重新读取";
		error.textContent = controller.error;
		error.hidden = !controller.error;
		status.textContent = controller.status;
	}

	form.addEventListener("input", () =>
		controller.edit({
			model: choices[model.selectedIndex] ?? null,
			conventions: conventions.value,
			checks: checks.value,
		}),
	);
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		void controller.save();
	});
	reload.addEventListener("click", () => void controller.reload());
	runChecks.addEventListener("click", () => void controller.runChecks());
	return {
		activate() {
			active = true;
			renderModels();
			controller.activate();
		},
		deactivate() {
			active = false;
		},
		update(snapshot: WorkbenchSnapshot) {
			controller.updateWorkspace(snapshot.workspace.path);
			controller.runBusy = runPresentation(snapshot).busy;
			runChecks.disabled = !controller.canRunChecks;
			const models = snapshot.models;
			if (
				available.length === models.length &&
				available.every(
					(item, i) =>
						item.id === models[i].id && item.provider === models[i].provider && item.name === models[i].name,
				)
			)
				return;
			available = models;
			if (active) renderModels();
		},
	};
}

function get<K extends keyof HTMLElementTagNameMap>(id: string, tag: K): HTMLElementTagNameMap[K] {
	const node = document.getElementById(id);
	if (!node || node.localName !== tag) throw new Error(`Missing ${tag}#${id}`);
	return node as HTMLElementTagNameMap[K];
}
