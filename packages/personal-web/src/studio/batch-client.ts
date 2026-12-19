/// <reference lib="dom" />
// Batch runs use the active studio editor's request lock and project revision.
import type {
	AgentDesign,
	AgentDraft,
	BatchItem,
	BatchReport,
	DatasetVersion,
	StudioPage,
	StudioRequest,
} from "./types.ts";

export function compatible(agent: AgentDesign, target: BatchReport, base: BatchReport) {
	const dataset = agent.versions.find((v) => v.version === target.version)?.config.datasetId;
	return (
		agent.id === target.agentId &&
		agent.id === base.agentId &&
		base.version !== target.version &&
		!!dataset &&
		agent.versions.find((v) => v.version === base.version)?.config.datasetId === dataset &&
		target.rule.kind === base.rule.kind &&
		target.rule.answer === base.rule.answer &&
		target.rule.key === base.rule.key
	);
}

export function reviewable(item: BatchItem) {
	return item.status !== "cancelled" && (item.status === "failed" || item.score.kind !== "correct");
}

export function compareRows(target: BatchReport, base?: BatchReport) {
	const byRow = new Map(base?.items.map((item) => [item.row, item]));
	return target.items.map((item) => {
		const before = byRow.get(item.row);
		let change = "";
		if (base) {
			if (!before || before.status === "cancelled" || item.status === "cancelled") change = "无法比较";
			else if (before.score.kind === "correct" && reviewable(item)) change = "退步";
			else if (reviewable(before) && item.score.kind === "correct") change = "改进";
			else change = "通过情况不变";
		}
		return { item, before, change };
	});
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", id = "") {
	const e = document.createElement(tag);
	if (text) e.textContent = text;
	if (id) e.id = `studio-${id}`;
	return e;
}

function labeled(text: string, control: HTMLElement) {
	const label = element("label", text);
	label.append(control);
	return label;
}

function cost(usd?: number) {
	return usd === undefined ? "费用未知" : `$${usd.toFixed(6)}`;
}

function describe(r: BatchReport) {
	return `v${r.version} · ${new Date(r.startedAt).toLocaleString()} · ${r.rule.kind === "classification" ? "分类" : "工程"} · ${r.rule.answer}${r.rule.key ? ` / ${r.rule.key}` : ""} · ${r.id.slice(0, 8)}`;
}

function metrics(r: BatchReport) {
	const s = r.summary;
	const accuracy = s.scored ? `${((100 * s.correct) / s.scored).toFixed(1)}%` : "无可评分样本";
	const invalid = r.items.filter((item) => item.status === "succeeded" && item.score.kind === "invalid").length;
	return `v${r.version} · 正确率 ${accuracy}（${s.correct}/${s.scored}） · 总计 ${s.total} · 无法评分 ${invalid} · 失败 ${s.failed} · 取消 ${s.cancelled} · ${s.durationMs} ms · ${cost(s.costUsd)}`;
}

function outcome(item: BatchItem) {
	if (item.status === "cancelled") return "已取消";
	if (item.status === "failed") return "运行失败";
	return { correct: "正确", wrong: "错误", invalid: "无法评分" }[item.score.kind];
}

function trace(item: BatchItem, version: number, input: Record<string, string>) {
	const box = element("div");
	box.append(
		element("strong", `v${version} · ${outcome(item)} · ${item.durationMs} ms · ${cost(item.costUsd)}`),
		element(
			"pre",
			JSON.stringify(
				{
					授权输入: input,
					预期: item.score.expected,
					实际: item.score.actual,
					输出: item.output,
					错误: item.error,
					工具读取: item.lookups,
				},
				null,
				2,
			),
		),
	);
	return box;
}

export function mountBatch(
	editor: HTMLFieldSetElement,
	send: (body: StudioRequest) => Promise<void>,
	preview: (data: DatasetVersion, mapping: AgentDraft["mapping"], row: number) => Record<string, string>,
) {
	const section = element("section", "", "batch");
	const version = element("select", "", "batch-version"),
		kind = element("select", "", "batch-kind"),
		answer = element("select", "", "batch-answer"),
		key = element("input", "", "batch-key");
	kind.add(new Option("分类 · 精确匹配", "classification"));
	kind.add(new Option("工程 · 核验证据", "engineering"));
	key.value = "severity";
	key.maxLength = 64;
	const keyLabel = labeled("JSON 输出键", key);
	const intro = element("p"),
		hint = element("p"),
		form = element("div");
	form.className = "studio-batch-fields";
	form.append(labeled("已发布版本", version), labeled("评分规则", kind), labeled("答案或证据列", answer), keyLabel);
	const run = element("button", "开始批量评测", "evaluate");
	run.className = "send-button";
	const history = element("div"),
		report = element("select", "", "report"),
		baseline = element("select", "", "baseline"),
		selection = element("div");
	selection.className = "studio-batch-fields";
	selection.append(labeled("待分析报告", report), labeled("对比基线 · 同一数据版本与评分规则", baseline));
	const summary = element("div", "", "batch-summary"),
		list = element("div", "", "batch-items");
	const name = element("input", "", "regression-name"),
		save = element("button", "保存回归集", "regression");
	name.maxLength = 100;
	save.className = "secondary-button";
	history.append(
		element("h3", "评测报告"),
		selection,
		summary,
		list,
		element("p", "展开失败或答错的样本，复核后勾选。回归集沿用原始数据和答案。同名保存会生成新版本。"),
		labeled("回归集名称", name),
		save,
	);
	section.append(element("h3", "批量评测"), intro, form, hint, run, history);
	editor.append(section);

	let page: StudioPage | undefined, agent: AgentDesign | undefined;
	let reports: BatchReport[] = [];
	const chosen = new Set<number>();
	const config = (n: number) => agent?.versions.find((v) => v.version === n)?.config;
	const dataFor = (n: number) => page?.datasets.find((d) => d.id === config(n)?.datasetId);
	const selected = () => reports.find((r) => r.id === report.value);

	function rule() {
		const engineering = kind.value === "engineering";
		const json = !engineering && config(Number(version.value))?.outputFormat === "json";
		keyLabel.hidden = !json;
		hint.textContent = !answer.value
			? "需在数据中指定评分答案列并发布绑定该数据的新版本。"
			: engineering
				? "证据列应按输出的 SHA-256 摘要索引测试、范围和证据检查结果。仅核对已有记录。"
				: json
					? "提取指定 JSON 字段，与答案列比较。"
					: "使用完整文本与答案列比较。";
		run.disabled = !answer.value || (json && !key.value.trim());
	}

	function setup() {
		const v = Number(version.value),
			draft = config(v),
			data = dataFor(v);
		const previous = answer.value;
		answer.replaceChildren(
			...(data?.fields ?? []).filter((f) => f.role === "answer").map((f) => new Option(f.name, f.name)),
		);
		if ([...answer.options].some((o) => o.value === previous)) answer.value = previous;
		intro.textContent =
			data && draft
				? `${data.name} · v${data.version} · 全部 ${data.rows.length} 行 · ${draft.model ? `${draft.model.provider}/${draft.model.id}` : "本地模拟分级"} · 授权字段 ${draft.mapping.map((m) => m.field).join("、")}`
				: "先发布一个版本，即可使用绑定的数据进行评测。";
		form.hidden = hint.hidden = run.hidden = !data;
		rule();
	}

	function updateSave() {
		save.disabled = !chosen.size || !name.value.trim();
		save.textContent = `保存回归集（${chosen.size} 行）`;
	}

	function renderRow(
		data: DatasetVersion,
		target: BatchReport,
		base: BatchReport | undefined,
		row: ReturnType<typeof compareRows>[number],
	) {
		const { item, before, change } = row;
		const details = element("details");
		const title = element(
			"summary",
			[`第 ${item.row + 1} 行`, change, before ? `${outcome(before)} → ${outcome(item)}` : outcome(item)]
				.filter(Boolean)
				.join(" · "),
		);
		if (change === "退步") title.className = "batch-regressed";
		const traces = element("div");
		traces.className = "studio-batch-fields";
		const input = (version: number) => preview(data, config(version)?.mapping ?? [], item.row);
		if (before && base) traces.append(trace(before, base.version, input(base.version)));
		traces.append(trace(item, target.version, input(target.version)));
		details.append(title, traces);
		if (reviewable(item)) {
			const check = element("input");
			check.type = "checkbox";
			check.checked = chosen.has(item.row);
			check.onchange = () => {
				if (check.checked) chosen.add(item.row);
				else chosen.delete(item.row);
				updateSave();
			};
			details.append(labeled(`已复核第 ${item.row + 1} 行，加入回归集`, check));
		}
		list.append(details);
	}

	function compare() {
		const target = selected(),
			base = reports.find((r) => r.id === baseline.value);
		summary.replaceChildren();
		list.replaceChildren();
		if (!target) return;
		const data = dataFor(target.version);
		if (!data) return;
		const rows = compareRows(target, base);
		summary.append(element("p", `${data.name} · v${data.version}`));
		if (base)
			summary.append(
				element(
					"p",
					`退步 ${rows.filter((r) => r.change === "退步").length} 行 · 改进 ${rows.filter((r) => r.change === "改进").length} 行`,
				),
			);
		for (const r of base ? [base, target] : [target]) {
			const detail = element("details");
			detail.append(
				element("summary", `v${r.version} · 查看配置与评分规则`),
				element("pre", JSON.stringify({ id: r.id, rule: r.rule, config: config(r.version) }, null, 2)),
			);
			summary.append(element("strong", metrics(r)));
			if (r.summary.classes.length)
				summary.append(
					element("p", r.summary.classes.map((c) => `${c.label} ${c.correct}/${c.total}`).join(" · ")),
				);
			summary.append(detail);
		}
		for (const row of rows) renderRow(data, target, base, row);
	}

	function selectReport() {
		chosen.clear();
		const target = selected();
		history.hidden = !target;
		baseline.replaceChildren(new Option("仅查看当前报告", ""));
		if (target && agent) {
			for (const item of reports)
				if (compatible(agent, target, item)) baseline.add(new Option(describe(item), item.id));
			name.value = `${config(target.version)?.name.slice(0, 90)} 回归集`;
		}
		updateSave();
		compare();
	}

	version.onchange = setup;
	kind.onchange = key.oninput = rule;
	report.onchange = selectReport;
	baseline.onchange = compare;
	name.oninput = updateSave;
	run.onclick = () => {
		const v = Number(version.value),
			draft = config(v),
			data = dataFor(v);
		if (!page || !agent || !draft || !data || run.disabled) return;
		if (
			draft.model &&
			!confirm(
				`将 ${data.rows.length} 行的授权字段发送至 ${draft.model.provider}/${draft.model.id}，可能产生多次调用费用。确认评测 v${v}？`,
			)
		)
			return;
		void send({
			kind: "evaluate",
			revision: page.revision,
			agentId: agent.id,
			version: v,
			confirmModel: !!draft.model,
			rule: {
				kind: kind.value === "engineering" ? "engineering" : "classification",
				answer: answer.value,
				key: keyLabel.hidden ? "" : key.value.trim(),
			},
		});
	};
	save.onclick = () => {
		if (page && chosen.size && name.value.trim())
			void send({
				kind: "regression",
				revision: page.revision,
				reportId: report.value,
				rows: [...chosen].sort((a, b) => a - b),
				name: name.value.trim(),
			});
	};

	return (next: StudioPage | undefined, item: AgentDesign | undefined, action?: StudioRequest["kind"]) => {
		const changed = agent?.id !== item?.id || !next || !page;
		page = next;
		agent = item;
		if (!changed && (action === "run" || action === "import")) return;
		const prev = version.value;
		version.replaceChildren(
			...(agent?.versions ?? []).map(
				(v) => new Option(`v${v.version}${agent?.activeVersion === v.version ? " · 当前" : ""}`, String(v.version)),
			),
		);
		version.value =
			!changed && prev && action !== "publish" && action !== "activate" ? prev : String(agent?.activeVersion ?? "");
		if (changed) {
			key.value = "severity";
			kind.value = "classification";
			answer.replaceChildren();
		}
		setup();
		reports = (page?.reports ?? []).filter((r) => r.agentId === agent?.id).sort((a, b) => b.startedAt - a.startedAt);
		const old = report.value;
		report.replaceChildren(...reports.map((r) => new Option(describe(r), r.id)));
		if (!changed && action !== "evaluate" && reports.some((r) => r.id === old)) report.value = old;
		selectReport();
	};
}
