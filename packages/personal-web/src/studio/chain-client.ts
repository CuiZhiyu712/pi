/// <reference lib="dom" />
// Ordered, version-pinned agent steps and their persisted run checkpoints.
import {
	chainBaselines,
	chainMetrics,
	compareChainRows,
	compatibleChainData,
	reviewableChainRun,
} from "./chain-comparison.ts";
import { mountDeerflow } from "./deerflow-client.ts";
import type {
	AgentDraft,
	ChainAction,
	ChainRun,
	ChainStep,
	DatasetVersion,
	StudioPage,
	StudioRequest,
} from "./types.ts";

const statuses: Record<ChainRun["status"], string> = {
	running: "结果待核对",
	waiting: "等待人工确认",
	paused: "已暂停",
	retry: "等待重试",
	failed: "失败",
	cancelled: "已取消",
	succeeded: "已完成",
};

export function checkpoint(status: ChainRun["status"]) {
	switch (status) {
		case "waiting":
			return { resume: "批准并继续", cancel: true };
		case "paused":
			return { resume: "继续执行", cancel: true };
		case "retry":
			return { resume: "重试失败步骤", cancel: true };
		case "running":
			return { resume: "", cancel: true };
		default:
			return { resume: "", cancel: false };
	}
}

function config(page: StudioPage, step: ChainStep) {
	return page.agents.find((a) => a.id === step.agentId)?.versions.find((v) => v.version === step.version)?.config;
}

export function checkSteps(page: StudioPage, steps: ChainStep[]) {
	const used = new Set<string>();
	let dataset = "";
	for (const [index, step] of steps.entries()) {
		const agent = config(page, step);
		if (!agent || !agent.datasetId || (dataset && dataset !== agent.datasetId))
			return "所有步骤必须使用同一数据版本。";
		dataset = agent.datasetId;
		if (step.previousAlias) {
			if (!index || !agent.mapping.some((m) => m.alias === step.previousAlias))
				return `第 ${index + 1} 步的输入键无效。`;
			const granted = new Set(agent.mapping.map((m) => m.field));
			for (const field of used)
				if (!granted.has(field)) return `第 ${index + 1} 步未授权上游字段「${field}」，不能读取上一输出。`;
		} else used.clear();
		for (const m of agent.mapping) if (m.alias !== step.previousAlias) used.add(m.field);
	}
	return steps.length ? "" : "请先发布一个智能体版本。";
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, id = "", text = "") {
	const node = document.createElement(tag);
	if (id) node.id = `studio-chain-${id}`;
	if (text) node.textContent = text;
	return node;
}

function label(text: string, control: HTMLElement) {
	const title = el("label", "", text);
	title.append(control);
	return title;
}

function button(id: string, text: string) {
	const node = el("button", id, text);
	node.className = "secondary-button";
	return node;
}

function options(select: HTMLSelectElement, entries: HTMLOptionElement[], value = select.value) {
	select.replaceChildren(...entries);
	if (entries.some((o) => o.value === value)) select.value = value;
}

function identity(agentId: string, version: number): ChainStep {
	return { agentId, version, previousAlias: "", confirmAfter: false, onFailure: "pause" };
}

function title(agent: AgentDraft, version: number) {
	return `${agent.name} · v${version} · ${agent.model ? `${agent.model.provider}/${agent.model.id}` : "本地模拟"}`;
}

export function mountChain(
	editor: HTMLFieldSetElement,
	send: (body: StudioRequest) => Promise<void>,
	preview: (data: DatasetVersion, mapping: AgentDraft["mapping"], row: number) => Record<string, string>,
) {
	const jump = button("jump", "任务链");
	editor.querySelector(".studio-toolbar")?.append(jump);
	const section = el("section", "panel");
	section.tabIndex = -1;
	jump.onclick = () => {
		section.scrollIntoView();
		section.focus({ preventScroll: true });
	};
	const name = el("input", "name"),
		data = el("select", "data"),
		steps = el("div", "steps"),
		add = button("add", "添加步骤"),
		publish = button("publish", "发布任务链"),
		hint = el("p", "hint");
	name.maxLength = 100;
	name.value = "工单处理";
	const rule = el("select", "rule"),
		answer = el("select", "answer"),
		key = el("input", "key");
	rule.add(new Option("仅保存结果", ""));
	rule.add(new Option("分类 · 精确匹配", "classification"));
	rule.add(new Option("工程 · 核验证据", "engineering"));
	key.value = "severity";
	key.maxLength = 64;
	const answerLabel = label("评分答案列", answer),
		keyLabel = label("JSON 输出键", key);
	const fields = el("div"),
		scoring = el("div");
	fields.className = scoring.className = "studio-batch-fields";
	fields.append(label("任务链名称", name), label("固定数据版本", data));
	scoring.append(label("末步评分", rule), answerLabel, keyLabel);
	section.append(
		el("h3", "", "任务链"),
		el(
			"p",
			"",
			"按顺序执行已发布的智能体。可用上一步的完整输出替换一个输入键。末步完成确认后保存结果，同名发布将新增版本。",
		),
		fields,
		steps,
		add,
		scoring,
		hint,
		publish,
	);
	const controls = el("div", "controls"),
		version = el("select", "version"),
		row = el("select", "row"),
		single = el("input", "single"),
		start = button("start", "运行任务链"),
		copy = button("copy", "复制到编辑区"),
		spec = el("pre", "spec");
	single.type = "checkbox";
	start.className = publish.className = "send-button";
	const bar = el("div"),
		history = el("div"),
		runs = el("select", "run"),
		resume = button("resume", "继续"),
		cancel = button("cancel", "取消运行"),
		report = el("div", "report");
	bar.className = "studio-toolbar";
	bar.append(row, label("每次只执行一步", single), start);
	row.setAttribute("aria-label", "任务链样本");
	history.append(label("运行记录", runs), report, resume, cancel);
	controls.append(el("h3", "", "执行与恢复"), label("任务链版本", version), copy, spec, bar, history);
	const batch = el("div", "batch"),
		retest = el("select", "retest-data"),
		rebind = button("rebind", "发布复测版本"),
		batches = el("select", "batches"),
		baseline = el("select", "baseline"),
		baselineLabel = label("对比基线 · 同一数据版本与评分规则", baseline),
		batchReport = el("div", "batch-report");
	const batchStart = button("batch-start", "评测全部样本"),
		batchResume = button("batch-resume", "继续评测"),
		batchCancel = button("batch-cancel", "取消批次");
	const regression = el("div", "regression-panel"),
		regressionName = el("input", "regression-name"),
		saveRegression = button("regression", "保存回归集");
	regressionName.maxLength = 100;
	regression.append(
		el(
			"p",
			"",
			"展开错例、无法评分或执行失败的行，复核后勾选。保存原始行的全部字段和答案，不含任务链输出。同名保存会生成新版本。",
		),
		label("回归集名称", regressionName),
		saveRegression,
	);
	batch.append(
		el("h3", "", "任务链批量评测"),
		batchStart,
		label("评测记录", batches),
		baselineLabel,
		batchReport,
		batchResume,
		batchCancel,
		regression,
		label("换用回归集或其他同字段数据", retest),
		rebind,
	);
	controls.append(batch);
	section.append(controls);
	const deerflow = mountDeerflow(section);
	editor.append(section);

	let page: StudioPage = { agents: [], datasets: [], trials: [], revision: "" };
	let draft: ChainStep[] = [];
	const dataset = () => page.datasets.find((d) => d.id === data.value);
	const chain = () => page.chains?.find((c) => c.id === version.value);
	const run = () => page.chainRuns?.find((r) => r.id === runs.value);
	const available = () =>
		page.agents.flatMap((agent) =>
			agent.versions.filter((v) => v.config.datasetId === data.value).map((v) => ({ agentId: agent.id, ...v })),
		);
	const action = (body: ChainAction) => void send({ ...body, revision: page.revision });

	function validate() {
		const last = draft.at(-1);
		answerLabel.hidden = !rule.value;
		keyLabel.hidden = rule.value !== "classification" || !last || config(page, last)?.outputFormat !== "json";
		const error =
			checkSteps(page, draft) ||
			(!name.value.trim()
				? "请填写任务链名称。"
				: rule.value && !answer.value
					? "当前数据没有评分答案列。"
					: !keyLabel.hidden && !key.value.trim()
						? "请填写 JSON 输出键。"
						: "");
		hint.textContent = error;
		publish.disabled = !!error;
	}

	function edit() {
		steps.replaceChildren();
		const choices = available();
		if (!draft.length && choices[0]) draft.push(identity(choices[0].agentId, choices[0].version));
		add.disabled = draft.length >= 10 || !choices.length;
		for (const [i, step] of draft.entries()) {
			const agent = config(page, step);
			if (!agent) continue;
			const box = el("div"),
				choice = el("select", `step-${i}`),
				alias = el("select", `alias-${i}`),
				confirmStep = el("input", `confirm-${i}`),
				failure = el("select", `failure-${i}`),
				remove = button("", "删除步骤");
			box.className = "studio-batch-fields";
			for (const [n, v] of choices.entries()) choice.add(new Option(title(v.config, v.version), String(n)));
			choice.selectedIndex = choices.findIndex((c) => c.agentId === step.agentId && c.version === step.version);
			choice.onchange = () => {
				const v = choices[choice.selectedIndex];
				step.agentId = v.agentId;
				step.version = v.version;
				step.previousAlias = "";
				edit();
			};
			box.append(label(`第 ${i + 1} 步`, choice));
			if (i) {
				alias.add(new Option("仅使用本行数据", ""));
				for (const m of agent.mapping) alias.add(new Option(`替换 ${m.alias}`, m.alias));
				alias.value = step.previousAlias;
				alias.onchange = () => {
					step.previousAlias = alias.value;
					validate();
				};
				box.append(label("上一输出", alias));
			}
			confirmStep.type = "checkbox";
			confirmStep.checked = step.confirmAfter;
			confirmStep.onchange = () => {
				step.confirmAfter = confirmStep.checked;
			};
			failure.add(new Option("暂停，手动重试", "pause"));
			failure.add(new Option("结束运行", "stop"));
			failure.value = step.onFailure;
			failure.onchange = () => {
				step.onFailure = failure.value === "stop" ? "stop" : "pause";
			};
			remove.disabled = draft.length === 1;
			remove.onclick = () => {
				draft.splice(i, 1);
				if (draft[i]) draft[i].previousAlias = "";
				edit();
			};
			box.append(label("失败处理", failure), label("完成后人工确认", confirmStep), remove);
			steps.append(box);
		}
		options(
			answer,
			(dataset()?.fields ?? []).filter((f) => f.role === "answer").map((f) => new Option(f.name, f.name)),
		);
		validate();
	}

	function showRun() {
		const r = run(),
			c = chain();
		report.replaceChildren();
		history.hidden = !r;
		if (!r || !c) return;
		const buttons = checkpoint(r.status);
		resume.textContent = buttons.resume;
		resume.hidden = !buttons.resume;
		cancel.hidden = !buttons.cancel;
		report.append(el("p", "", `${statuses[r.status]} · 第 ${r.row + 1} 行 · ${r.id}`));
		if (r.externalRunId) report.append(el("p", "", `DeerFlow Java · ${r.externalRunId}`));
		if (r.status === "running") report.append(el("p", "", "请重新读取并核对模型调用状态，确认未在执行后才可取消。"));
		for (const [i, a] of r.attempts.entries()) {
			const step = c.steps[a.step],
				agent = config(page, step);
			const source = page.datasets.find((d) => d.id === agent?.datasetId);
			const input = source && agent ? preview(source, agent.mapping, r.row) : undefined;
			if (input && step.previousAlias) {
				const previous = r.attempts.find(
					(attempt) => attempt.step === a.step - 1 && attempt.status === "succeeded",
				);
				if (previous) input[step.previousAlias] = previous.output;
			}
			const detail = el("details");
			detail.open = i === r.attempts.length - 1;
			detail.append(
				el(
					"summary",
					"",
					`第 ${a.step + 1} 步 · ${agent?.name} v${step.version} · ${{ succeeded: "成功", failed: "失败", cancelled: "取消" }[a.status]} · ${a.durationMs} ms${a.status === "succeeded" && r.approvals.includes(a.step) ? " · 已确认" : ""}`,
				),
				el(
					"pre",
					"",
					JSON.stringify(
						{
							开始时间: new Date(a.startedAt).toLocaleString(),
							授权输入: input,
							输出: a.output,
							错误: a.error,
							查询: a.lookups,
							费用美元: a.costUsd,
						},
						null,
						2,
					),
				),
			);
			report.append(detail);
		}
		if (r.result !== undefined) report.append(el("strong", "", "已保存结果"), el("pre", "", r.result));
		if (r.score)
			report.append(
				el(
					"p",
					"",
					`评分 · ${{ correct: "正确", wrong: "错误", invalid: "无法评分" }[r.score.kind]} · 预期 ${r.score.expected} · 实际 ${r.score.actual}`,
				),
			);
	}

	const reviewed = new Set<number>();
	let reviewedBatch = "";
	function updateRegression() {
		saveRegression.disabled = !reviewed.size || !regressionName.value.trim();
		saveRegression.textContent = `保存回归集（${reviewed.size} 行）`;
	}
	regressionName.oninput = updateRegression;
	saveRegression.onclick = () => {
		if (!saveRegression.disabled && reviewedBatch === batches.value)
			action({
				kind: "chain-regression",
				batchId: reviewedBatch,
				rows: [...reviewed],
				name: regressionName.value.trim(),
			});
	};

	function showBatch() {
		const c = chain();
		const record = page.chainBatches?.find((b) => b.id === batches.value);
		const last = record?.runs.at(-1);
		batchReport.replaceChildren();
		regression.hidden = true;
		if (reviewedBatch !== batches.value) {
			reviewed.clear();
			reviewedBatch = batches.value;
			regressionName.value = c ? `${c.name.slice(0, 90)} 回归集` : "";
		}
		updateRegression();
		batchCancel.hidden = batchResume.hidden = true;
		batches.parentElement!.hidden = !record;
		baselineLabel.hidden = !record || baseline.options.length < 2;
		if (!record || !last || !c) return;
		const base = page.chainBatches?.find((b) => b.id === baseline.value);
		const comparison = base && compareChainRows(record, base);
		const scored = record.runs.filter((r) => r.score && r.score.kind !== "invalid");
		const invalid = record.runs.filter((r) => r.score?.kind === "invalid").length;
		const failed = record.runs.filter((r) => r.status === "failed").length;
		const correct = scored.filter((r) => r.score?.kind === "correct").length;
		const between =
			(last.status === "failed" || last.status === "succeeded") && record.runs.length < row.options.length;
		const state = checkpoint(last.status);
		batchResume.hidden = !between && !state.resume;
		batchResume.textContent = between ? "继续下一行" : state.resume;
		batchCancel.hidden = !between && !state.cancel;
		const status = between
			? "已暂停"
			: last.status === "failed" || last.status === "succeeded"
				? "评测结束"
				: statuses[last.status];
		batchReport.append(
			el(
				"p",
				"",
				`${status} · 已评分 ${scored.length}/${row.options.length} · 正确 ${correct} · 无法评分 ${invalid} · 执行失败 ${failed}`,
			),
		);
		batchReport.append(el("p", "", `当前 v${c.version} · ${chainMetrics(record.runs)}`));
		if (base && comparison) {
			batchReport.append(
				el("p", "", `基线 · ${chainMetrics(base.runs)}`),
				el(
					"strong",
					"comparison",
					`共同评分 ${comparison.compared}/${row.options.length} 行 · 退步 ${comparison.regressed} 行 · 改进 ${comparison.improved} 行`,
				),
			);
		}
		for (const run of record.runs) {
			const detail = el("details");
			detail.open = run === last && !batchResume.hidden;
			const result = run.score
				? { correct: "正确", wrong: "错误", invalid: "无法评分" }[run.score.kind]
				: statuses[run.status];
			const change = comparison?.changes.get(run.row);
			const summary = el("summary", "", [`第 ${run.row + 1} 行`, change, result].filter(Boolean).join(" · "));
			if (change === "退步") summary.className = "batch-regressed";
			detail.append(summary);
			const before = base?.runs[run.row];
			if (before) {
				detail.append(
					el(
						"pre",
						"",
						`基线 · ${before.score?.actual ?? statuses[before.status]}\n${before.result ?? before.attempts.at(-1)?.error ?? ""}`,
					),
				);
			}
			for (const attempt of run.attempts) {
				detail.append(
					el(
						"pre",
						"",
						`第 ${attempt.step + 1} 步 · ${attempt.durationMs} ms · ${statuses[attempt.status]}\n${attempt.error ?? attempt.output}`,
					),
				);
			}
			if (run.score) detail.append(el("pre", "", `预期 ${run.score.expected}\n实际 ${run.score.actual}`));
			if (reviewableChainRun(run)) {
				regression.hidden = false;
				const check = el("input", `review-${run.row}`);
				check.type = "checkbox";
				check.checked = reviewed.has(run.row);
				check.onchange = () => {
					if (check.checked) reviewed.add(run.row);
					else reviewed.delete(run.row);
					updateRegression();
				};
				detail.append(label(`已复核第 ${run.row + 1} 行，加入回归集`, check));
			}
			batchReport.append(detail);
		}
	}
	batches.onchange = showBatch;
	baseline.onchange = showBatch;
	function evaluateBatch(batchId?: string) {
		const c = chain();
		if (!c?.rule) return;
		const last = page.chainBatches?.find((b) => b.id === batchId)?.runs.at(-1);
		const approve = last?.status === "waiting";
		if (approve && !confirm(`批准第 ${last.row + 1} 行第 ${last.next} 步的输出并继续评测？`)) return;
		const remaining = last && last.row + 1 === row.options.length ? c.steps.slice(last.next) : c.steps;
		const confirmModel = remaining.some((s) => config(page, s)?.model);
		if (
			confirmModel &&
			!confirm(
				`本批共 ${row.options.length} 行，每行 ${c.steps.length} 步。继续将允许剩余步骤调用真实模型并可能产生费用，直到下一次暂停。确认执行？`,
			)
		)
			return;
		if (batchId) action({ kind: "chain-batch-resume", batchId, approve, confirmModel });
		else action({ kind: "chain-batch-start", chainId: c.id, confirmModel });
	}
	batchStart.onclick = () => evaluateBatch();
	retest.onchange = () => {
		rebind.disabled = !retest.value;
	};
	rebind.onclick = () => {
		const c = chain();
		const target = page.datasets.find((item) => item.id === retest.value);
		if (!c || !target) return;
		const fields = new Set(c.steps.flatMap((step) => config(page, step)?.mapping.map((m) => m.field) ?? []));
		if (
			confirm(
				`基于「${c.name}」v${c.version} 发布新版本，使用「${target.name}」v${target.version}（${target.rows.length} 行）。\n沿用各步骤的字段授权，涉及 ${[...fields].join("、")}。\n将创建或复用智能体版本，保留草稿和当前版本。发布后需另行启动评测。确认发布？`,
			)
		)
			action({ kind: "chain-rebind", chainId: c.id, datasetId: target.id });
	};
	batchResume.onclick = () => evaluateBatch(batches.value);
	batchCancel.onclick = () => {
		if (confirm("取消当前批次并保留已完成样本？")) action({ kind: "chain-batch-cancel", batchId: batches.value });
	};

	function showChain(pick?: string, newBatch = false) {
		const c = chain();
		controls.hidden = !c;
		const first = c?.steps[0];
		const source = first ? config(page, first)?.datasetId : "";
		const d = page.datasets.find((x) => x.id === source);
		spec.textContent = c
			? `${d?.name} · v${d?.version}\n${c.steps
					.map((s, i) => {
						const agent = config(page, s);
						return agent
							? `${i + 1}. ${title(agent, s.version)} · ${agent.mapping.map((m) => `${m.alias} ← ${s.previousAlias === m.alias ? "上一输出" : m.field}`).join("，")}${s.confirmAfter ? " · 需确认" : ""} · 失败${s.onFailure === "pause" ? "暂停" : "终止"}`
							: "";
					})
					.join(
						"\n",
					)}\n${c.rule ? `评分 · ${c.rule.kind === "classification" ? "分类" : "工程"} · ${c.rule.answer} ${c.rule.key}` : "不评分"}`
			: "";
		options(
			row,
			(d?.rows ?? []).map((_, i) => new Option(`第 ${i + 1} 行`, String(i))),
		);
		batch.hidden = !c?.rule;
		const targets = d ? page.datasets.filter((item) => compatibleChainData(d, item)) : [];
		options(
			retest,
			[
				new Option(targets.length ? "请选择复测数据" : "暂无其他字段名和角色一致的数据", ""),
				...targets.map((item) => new Option(`${item.name} · v${item.version} · ${item.rows.length} 行`, item.id)),
			],
			"",
		);
		rebind.disabled = true;
		const candidates = c && d ? chainBaselines(page, c, d.id, d.rows.length) : [];
		options(baseline, [
			new Option("仅查看当前报告", ""),
			...candidates.map(
				({ batch, version }) =>
					new Option(
						`v${version} · ${new Date(batch.runs[0].startedAt).toLocaleString()} · ${batch.id.slice(0, 8)}`,
						batch.id,
					),
			),
		]);
		batchStart.textContent = `评测全部 ${row.options.length} 行`;
		options(
			batches,
			(page.chainBatches ?? [])
				.filter((b) => b.chainId === c?.id)
				.map((b) => new Option(`${new Date(b.runs[0].startedAt).toLocaleString()} · ${b.id.slice(0, 8)}`, b.id)),
			newBatch ? "" : batches.value,
		);
		showBatch();
		const records = (page.chainRuns ?? [])
			.filter((r) => r.chainId === c?.id)
			.sort((a, b) => b.startedAt - a.startedAt);
		options(
			runs,
			records.map(
				(r) =>
					new Option(
						`${new Date(r.startedAt).toLocaleString()} · 第 ${r.row + 1} 行 · ${statuses[r.status]} · ${r.id.slice(0, 8)}`,
						r.id,
					),
			),
			pick,
		);
		showRun();
	}

	data.onchange = () => {
		draft = [];
		edit();
	};
	add.onclick = () => {
		const last = draft.at(-1);
		if (last && draft.length < 10) {
			draft.push(identity(last.agentId, last.version));
			edit();
		}
	};
	rule.onchange = key.oninput = name.oninput = validate;
	publish.onclick = () =>
		action({
			kind: "chain-publish",
			spec: {
				name: name.value.trim(),
				steps: draft,
				rule: rule.value
					? {
							kind: rule.value === "engineering" ? "engineering" : "classification",
							answer: answer.value,
							key: keyLabel.hidden ? "" : key.value.trim(),
						}
					: null,
			},
		});
	version.onchange = () => showChain();
	runs.onchange = showRun;
	copy.onclick = () => {
		const c = chain();
		if (!c || !confirm("用所选版本覆盖任务链编辑区？")) return;
		draft = c.steps.map((s) => ({ ...s }));
		name.value = c.name;
		data.value = config(page, draft[0])?.datasetId ?? "";
		rule.value = c.rule?.kind ?? "";
		key.value = c.rule?.key || "severity";
		edit();
		if (c.rule) answer.value = c.rule.answer;
		name.focus();
	};
	function execute(r?: ChainRun) {
		const c = chain();
		if (!c) return;
		if (r && !checkpoint(r.status).resume) return;
		const approve = r?.status === "waiting";
		if (approve && !confirm(`已核对第 ${r.next} 步输出，确认继续？`)) return;
		if (r?.status === "retry" && !confirm(`再次执行第 ${r.next + 1} 步可能产生额外费用。确认重试？`)) return;
		const models = new Set<string>();
		for (const step of c.steps.slice(r?.next ?? 0)) {
			const m = config(page, step)?.model;
			if (m) models.add(`${m.provider}/${m.id}`);
			if (single.checked || step.confirmAfter) break;
		}
		if (
			models.size &&
			!confirm(`任务链可能将授权字段和映射的上游输出发送至 ${[...models].join("、")}，可能产生费用。确认执行？`)
		)
			return;
		const opts = { singleStep: single.checked, confirmModel: !!models.size };
		if (r) action({ kind: "chain-resume", runId: r.id, approve, ...opts });
		else action({ kind: "chain-start", chainId: c.id, row: Number(row.value), ...opts, ...deerflow.take() });
	}
	start.onclick = () => execute();
	resume.onclick = () => {
		const r = run();
		if (r) execute(r);
	};
	cancel.onclick = () => {
		const r = run();
		if (
			r &&
			confirm(
				r.status === "running" ? "确认已核对外部调用状态且执行已停止？取消后不会重试。" : "确认取消此任务链运行？",
			)
		)
			action({ kind: "chain-cancel", runId: r.id });
	};
	return (next: StudioPage | undefined, body?: StudioRequest) => {
		page = next ?? { agents: [], datasets: [], trials: [], revision: "" };
		if (body?.kind === "chain-regression") reviewed.clear();
		if (!next) {
			deerflow.reset();
			draft = [];
			name.value = "工单处理";
			single.checked = false;
			rule.value = "";
			key.value = "severity";
		}
		if (!body || body.kind === "publish" || body.kind === "chain-publish" || body.kind === "chain-rebind") {
			const bound = new Set(page.agents.flatMap((a) => a.versions.map((v) => v.config.datasetId)));
			options(
				data,
				page.datasets
					.filter((d) => bound.has(d.id))
					.map((d) => new Option(`${d.name} · v${d.version} · ${d.rows.length} 行`, d.id)),
			);
			edit();
		}
		const published =
			body?.kind === "chain-rebind"
				? page.chains?.[0]
				: body?.kind === "chain-publish"
					? page.chains?.filter((c) => c.name === body.spec.name).sort((a, b) => b.version - a.version)[0]
					: undefined;
		options(
			version,
			(page.chains ?? []).map((c) => new Option(`${c.name} · v${c.version}`, c.id)),
			published?.id,
		);
		showChain(body?.kind === "chain-start" ? "" : undefined, body?.kind === "chain-batch-start");
	};
}
