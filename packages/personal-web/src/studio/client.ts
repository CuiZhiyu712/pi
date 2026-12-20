/// <reference lib="dom" />
// One in-memory editor shares immutable dataset versions with the Agent data page.
import type { ModelOption, WorkbenchSnapshot } from "../shared.ts";
import { mountBatch } from "./batch-client.ts";
import { mountChain } from "./chain-client.ts";
import type { AgentDraft, DatasetVersion, FieldRole, StudioPage, StudioRequest } from "./types.ts";

const roles: Record<FieldRole, string> = {
	input: "任务输入",
	knowledge: "知识资料",
	preference: "长期偏好",
	answer: "评分答案",
};

export function parseRows(text: string): Record<string, string>[] {
	const rows: unknown = JSON.parse(text);
	if (!Array.isArray(rows) || !rows.length || rows.length > 100) throw new Error("请导入 1 至 100 行。");
	let keys: string[] | undefined;
	for (const row of rows as unknown[]) {
		if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("每行必须是 JSON 对象。");
		keys ??= Object.keys(row);
		if (
			!keys.length ||
			keys.length > 20 ||
			Object.keys(row).length !== keys.length ||
			keys.some((key) => !Object.hasOwn(row, key))
		)
			throw new Error("每行需要相同的 1 至 20 个字段。");
		if (Object.values(row).some((value: unknown) => typeof value !== "string" || value.length > 2000))
			throw new Error("字段值需为不超过 2000 字符的字符串。");
	}
	return rows;
}

export function preview(data: DatasetVersion, mapping: AgentDraft["mapping"], index: number) {
	const allowed = new Set(data.fields.filter((f) => f.role !== "answer").map((f) => f.name));
	return Object.fromEntries(
		mapping.filter((m) => allowed.has(m.field)).map((m) => [m.alias, data.rows[index]?.[m.field]]),
	);
}

export function ticketTemplate(): AgentDraft {
	return {
		name: "工单分类",
		instructions:
			"根据工单内容判断缺陷优先级。数据丢失或全站宕机为 P0，崩溃或无法登录为 P1，其他为 P2。只输出 severity 字段。",
		model: null,
		tool: "none",
		inputFormat: "json",
		outputFormat: "json",
		maxOutputChars: 512,
		timeoutSeconds: 30,
		datasetId: "",
		mapping: [],
	};
}

function get<K extends keyof HTMLElementTagNameMap>(id: string, tag: K): HTMLElementTagNameMap[K] {
	const el = document.getElementById(`studio-${id}`);
	if (!el || el.localName !== tag) throw new Error(`Missing studio control ${id}`);
	// Static markup checked above.
	return el as HTMLElementTagNameMap[K];
}

function label(text: string, control: HTMLElement) {
	const el = document.createElement("label");
	el.append(text, control);
	return el;
}

function describe(dataset: DatasetVersion) {
	return `${dataset.name} · v${dataset.version} · ${dataset.rows.length} 行`;
}

export function mountStudio(navigate: (page: "agent-data" | "studio") => void) {
	const editor = get("editor", "fieldset"),
		importer = get("importer", "fieldset"),
		refresh = get("refresh", "button");
	const agent = get("agent", "select"),
		version = get("version", "select"),
		row = get("row", "select"),
		model = get("model", "select"),
		dataset = get("dataset", "select");
	const name = get("name", "input"),
		instructions = get("instructions", "textarea"),
		mapping = get("mapping", "div");
	const tool = get("tool", "select"),
		input = get("input", "select"),
		output = get("output", "select"),
		limit = get("limit", "input"),
		timeout = get("timeout", "input");
	const save = get("save", "button"),
		publish = get("publish", "button"),
		run = get("run", "button"),
		stop = get("stop", "button"),
		activate = get("activate", "button"),
		copy = get("copy", "button");
	const dataName = get("dataset-name", "input"),
		rows = get("rows", "textarea"),
		fields = get("roles", "div"),
		submit = get("import", "button");
	let page: StudioPage | undefined;
	let models: ModelOption[] = [];
	let epoch: string | undefined;
	let connected = false;
	let request: AbortController | undefined;
	let dirty = false;
	let agentId = "";
	const fieldControls = new Map<string, HTMLSelectElement>();
	const grants = new Map<string, { check: HTMLInputElement; alias: HTMLInputElement }>();
	const current = () => page?.agents.find((a) => a.id === agentId);
	const config = () =>
		version.value ? current()?.versions.find((v) => v.version === Number(version.value))?.config : current()?.draft;
	const selected = (id?: string) => page?.datasets.find((d) => d.id === id);
	const batch = mountBatch(editor, send, preview);
	const chain = mountChain(editor, send, preview);

	function notice(text: string, failed = false) {
		for (const id of ["status", "data-status"]) {
			const status = get(id, "p");
			status.textContent = text;
			status.classList.toggle("failed", failed);
		}
	}

	function controls() {
		editor.disabled = importer.disabled = !page || !!request || !connected;
		refresh.disabled = !connected || !!request;
		activate.disabled = !version.value || current()?.activeVersion === Number(version.value);
		copy.disabled = !version.value;
		save.disabled = !dirty;
		publish.disabled = !current() || dirty || !current()?.draft.mapping.length;
		run.disabled = !config()?.mapping.length || (!version.value && dirty) || !row.options.length;
		get("hint", "p").textContent = dirty
			? "有未保存的修改。试跑草稿和发布前请先保存。"
			: "发布会固定当前草稿及数据授权。切换当前版本不会修改草稿。";
	}

	function renderData() {
		const previous = dataset.value;
		dataset.replaceChildren(new Option("暂不绑定", ""));
		const list = get("datasets", "div");
		list.replaceChildren();
		for (const data of page?.datasets ?? []) {
			dataset.add(new Option(describe(data), data.id));
			const p = document.createElement("p");
			p.textContent = describe(data);
			list.append(p);
		}
		dataset.value = previous;
	}

	function renderGrants(values: AgentDraft["mapping"]) {
		grants.clear();
		mapping.replaceChildren();
		for (const field of selected(dataset.value)?.fields ?? []) {
			const found = values.find((v) => v.field === field.name);
			const check = document.createElement("input");
			check.type = "checkbox";
			check.checked = !!found;
			check.disabled = field.role === "answer";
			const alias = document.createElement("input");
			alias.value = found?.alias ?? field.name;
			alias.disabled = !found;
			alias.maxLength = 64;
			check.onchange = () => {
				alias.disabled = !check.checked;
			};
			const pair = document.createElement("div");
			pair.className = "studio-pair";
			const title = label(`${field.name} · ${roles[field.role]}`, check);
			pair.append(title);
			if (field.role !== "answer") {
				grants.set(field.name, { check, alias });
				pair.append(label(`${field.name} 的输入键`, alias));
			}
			mapping.append(pair);
		}
	}

	function draft(): AgentDraft {
		const selectedModel = models[Number(model.value)];
		if (model.value && !selectedModel) throw new Error("请选择可用模型。");
		return {
			name: name.value.trim(),
			instructions: instructions.value,
			model: model.value && selectedModel ? { provider: selectedModel.provider, id: selectedModel.id } : null,
			tool: tool.value === "lookup" ? "lookup" : "none",
			inputFormat: input.value === "text" ? "text" : "json",
			outputFormat: output.value === "text" ? "text" : "json",
			maxOutputChars: limit.valueAsNumber,
			timeoutSeconds: timeout.valueAsNumber,
			datasetId: dataset.value,
			mapping: [...grants].flatMap(([field, { check, alias }]) =>
				check.checked ? [{ field, alias: alias.value.trim() }] : [],
			),
		};
	}

	function populate(value: AgentDraft) {
		name.value = value.name;
		instructions.value = value.instructions;
		tool.value = value.tool;
		input.value = value.inputFormat;
		output.value = value.outputFormat;
		limit.value = String(value.maxOutputChars);
		timeout.value = String(value.timeoutSeconds);
		dataset.value = value.datasetId;
		renderGrants(value.mapping);
		model.replaceChildren(
			new Option("本地模拟 · 工单分级", ""),
			...models.map((m, i) => new Option(`${m.provider} / ${m.id}`, String(i))),
		);
		if (value.model) {
			const index = models.findIndex((m) => m.provider === value.model?.provider && m.id === value.model.id);
			if (index < 0) model.add(new Option("模型不可用，请重新选择", "-1"));
			model.value = String(index);
		}
	}

	function showPreview() {
		const active = config();
		const data = selected(active?.datasetId);
		get("preview", "pre").textContent =
			active && data && active.mapping.length
				? JSON.stringify(preview(data, active.mapping, Number(row.value)), null, 2)
				: "请选择数据版本并授权字段，保存后查看。";
		controls();
	}

	function showVersion() {
		const active = config(),
			data = selected(active?.datasetId);
		get("summary", "p").textContent = active
			? `${data ? describe(data) : "未绑定数据"} · ${active.model ? `${active.model.provider}/${active.model.id}` : "模拟仅按关键词分级，不执行指令或工具"}`
			: "保存草稿后可试跑。";
		get("config", "pre").textContent = active ? JSON.stringify(active, null, 2) : "暂无配置";
		row.replaceChildren(...(data?.rows ?? []).map((_, i) => new Option(`第 ${i + 1} 行`, String(i))));
		showPreview();
	}

	function choose(id: string, initial?: AgentDraft, selectedVersion = "", action?: StudioRequest["kind"]) {
		agentId = id;
		agent.replaceChildren(
			new Option("新智能体", ""),
			...(page?.agents ?? []).map((a) => new Option(a.draft.name, a.id)),
		);
		agent.value = id;
		const item = current();
		dirty = !!initial;
		populate(item?.draft ?? initial ?? { ...ticketTemplate(), name: "", instructions: "" });
		renderVersions(selectedVersion);
		showVersion();
		showTrials();
		batch(page, item, action);
	}

	function renderVersions(selectedVersion: string) {
		const item = current();
		version.replaceChildren(
			new Option("已保存草稿", ""),
			...(item?.versions ?? []).map(
				(v) => new Option(`v${v.version}${item?.activeVersion === v.version ? " · 当前" : ""}`, String(v.version)),
			),
		);
		version.value = selectedVersion;
	}

	function showTrials() {
		const list = get("results", "div");
		list.replaceChildren();
		for (const trial of page?.trials ?? []) {
			if (trial.agentId !== agentId) continue;
			const details = document.createElement("details"),
				summary = document.createElement("summary"),
				result = document.createElement("pre");
			summary.textContent = `${trial.version ? `v${trial.version}` : "草稿"} · 第 ${trial.row + 1} 行 · ${{ succeeded: "成功", failed: "失败", cancelled: "已取消" }[trial.status]} · ${trial.durationMs} ms`;
			result.textContent = trial.error || trial.output;
			const info = document.createElement("p");
			info.textContent = `${new Date(trial.startedAt).toLocaleString()} · ${trial.id}`;
			const more = document.createElement("details"),
				title = document.createElement("summary"),
				snapshot = document.createElement("pre");
			title.textContent = "当时的配置";
			snapshot.textContent = JSON.stringify(trial.config, null, 2);
			more.append(title, snapshot);
			details.append(summary, result, info, more);
			details.open = !list.childElementCount;
			list.append(details);
		}
		if (!list.childElementCount) list.textContent = "暂无试跑记录。";
	}

	async function send(body?: StudioRequest) {
		if (request || !connected) return;
		const pending = new AbortController();
		request = pending;
		const runningChain =
			body?.kind === "chain-start" ||
			body?.kind === "chain-resume" ||
			body?.kind === "chain-batch-start" ||
			body?.kind === "chain-batch-resume";
		stop.hidden = !runningChain && body?.kind !== "run" && body?.kind !== "evaluate";
		stop.textContent = runningChain ? "停止任务链" : body?.kind === "evaluate" ? "停止评测" : "停止试跑";
		controls();
		notice(
			runningChain
				? "正在执行任务链…"
				: body?.kind === "run"
					? "试跑中…"
					: body?.kind === "evaluate"
						? "正在逐行评测…"
						: "正在读取或保存…",
		);
		try {
			const response = await fetch("/api/studio", {
				signal: pending.signal,
				cache: "no-store",
				...(body
					? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
					: {}),
			});
			const json: unknown = await response.json();
			if (pending.signal.aborted) return;
			if (!response.ok)
				throw new Error(
					json && typeof json === "object" && "error" in json && typeof json.error === "string"
						? json.error
						: "操作失败，请重新读取。",
				);
			// The same-origin studio service owns the successful DTO.
			page = json as StudioPage;
			renderData();
			chain(page, body);
			switch (body?.kind) {
				case "chain-rebind":
					renderVersions(version.value);
					batch(page, current(), body.kind);
					notice("复测版本已发布。请核对步骤与数据，再点击评测全部样本。");
					break;
				case "chain-batch-start":
				case "chain-batch-resume":
				case "chain-batch-cancel":
				case "chain-publish":
				case "chain-start":
				case "chain-resume":
				case "chain-cancel":
					batch(page, current(), body.kind);
					notice(body.kind === "chain-publish" ? "任务链已发布。" : "任务链状态已更新，请查看运行记录。");
					break;
				case "evaluate":
				case "chain-regression":
				case "regression":
					batch(page, current(), body.kind);
					notice(body.kind === "evaluate" ? "评测已结束，请查看评测报告。" : "回归集已保存，可在数据授权中选用。");
					break;
				case "import":
					batch(page, current(), body.kind);
					notice("数据版本已保存。请在智能体草稿中选择版本。");
					break;
				case "run":
					batch(page, current(), body.kind);
					showTrials();
					notice("试跑已结束，请查看记录。");
					break;
				case "activate":
					choose(agentId, undefined, String(body.version), body.kind);
					notice("当前版本已切换。");
					break;
				case "publish":
					choose(agentId, undefined, String(current()?.activeVersion ?? ""), body.kind);
					notice("新版本已发布。");
					break;
				case "save":
					choose(body.agentId ?? page.agents[0].id);
					notice("草稿已保存。");
					break;
				default:
					choose(current()?.id ?? page.agents[0]?.id ?? "");
					notice("按工作目录隔离保存。请勿填入密钥。");
			}
		} catch (error) {
			if (request === pending)
				notice(
					pending.signal.aborted
						? "已请求中止。重新读取后核对运行状态。"
						: error instanceof Error
							? error.message
							: "请求失败，请重新读取。",
					true,
				);
		} finally {
			if (request === pending) {
				request = undefined;
				stop.hidden = true;
				controls();
			}
		}
	}

	function parseImport() {
		fields.replaceChildren();
		fieldControls.clear();
		submit.disabled = true;
		try {
			const records = parseRows(rows.value);
			for (const key of Object.keys(records[0])) {
				const select = document.createElement("select");
				for (const [value, text] of Object.entries(roles)) select.add(new Option(text, value));
				select.value = "answer";
				fieldControls.set(key, select);
				fields.append(label(key, select));
			}
			fields.className = "studio-pair";
			submit.disabled = false;
			notice("请核对每个字段的用途。");
		} catch {
			notice("请检查 JSON 格式、行数和字段。", true);
		}
	}

	rows.oninput = parseImport;
	get("example", "button").onclick = () => {
		dataName.value = "缺陷工单";
		rows.value = JSON.stringify(
			[
				{ title: "无法登录", description: "升级后无法登录", answer: "P1" },
				{ title: "数据丢失", description: "保存后记录消失", answer: "P0" },
			],
			null,
			2,
		);
		parseImport();
		for (const [key, select] of fieldControls) select.value = key === "answer" ? "answer" : "input";
	};
	submit.disabled = true;
	submit.onclick = () => {
		if (!page) return;
		const imported = [...fieldControls].map(([key, select]) => ({ name: key, role: select.value as FieldRole }));
		void send({
			kind: "import",
			revision: page.revision,
			dataset: { name: dataName.value.trim(), fields: imported, rows: parseRows(rows.value) },
		});
	};
	get("design", "button").onclick = () => navigate("studio");
	get("data", "button").onclick = () => navigate("agent-data");
	const discard = () => !dirty || confirm("放弃当前未保存的修改？");
	refresh.onclick = () => {
		if (discard()) void send();
	};
	agent.onchange = () => {
		if (discard()) choose(agent.value);
		else agent.value = agentId;
	};
	get("template", "button").onclick = () => {
		if (discard()) choose("", ticketTemplate());
	};
	get("new", "button").onclick = () => {
		if (discard()) choose("");
	};
	get("draft", "fieldset").oninput = () => {
		dirty = true;
		controls();
	};
	dataset.onchange = () => renderGrants([]);
	version.onchange = showVersion;
	row.onchange = showPreview;
	copy.onclick = () => {
		const value = config();
		if (value && discard()) {
			populate(value);
			dirty = true;
			version.value = "";
			showVersion();
		}
	};
	save.onclick = () => {
		if (page)
			try {
				void send({ kind: "save", revision: page.revision, agentId: agentId || null, draft: draft() });
			} catch (error) {
				notice(String(error), true);
			}
	};
	publish.onclick = () => {
		if (page) void send({ kind: "publish", agentId, revision: page.revision });
	};
	activate.onclick = () => {
		if (page && discard() && confirm(`将 v${version.value} 设为当前版本？`))
			void send({ kind: "activate", agentId, version: Number(version.value), revision: page.revision });
	};
	run.onclick = () => {
		const value = config();
		if (!page || !value) return;
		if (
			value.model &&
			!confirm(`将授权数据发送至 ${value.model.provider}/${value.model.id} 进行试跑，可能产生费用。继续？`)
		)
			return;
		void send({
			kind: "run",
			revision: page.revision,
			agentId,
			version: version.value ? Number(version.value) : null,
			row: Number(row.value),
			confirmModel: !!value.model,
		});
	};
	stop.onclick = () => request?.abort();
	let visited = false;
	return {
		activate() {
			visited = true;
			if (!page) void send();
		},
		update(state: WorkbenchSnapshot | undefined) {
			connected = !!state;
			if (state && state.epoch !== epoch) {
				epoch = state.epoch;
				request?.abort();
				request = undefined;
				page = undefined;
				chain(undefined);
				models = state.models;
				agentId = "";
				rows.value = "";
				dataName.value = "";
				fields.replaceChildren();
				submit.disabled = true;
				stop.hidden = true;
				renderData();
				choose("");
				if (visited) void send();
			}
			controls();
		},
	};
}
