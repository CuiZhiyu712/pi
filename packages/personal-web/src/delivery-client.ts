/// <reference lib="dom" />
// Bind approvals to one pending operation and display the latest completed work.
import type { DeliveryCheck, DeliveryReport, PendingApproval } from "./delivery-types.ts";
import type { HistoryPage, HistoryRun, HistoryStep } from "./history-types.ts";
import type { WorkbenchSnapshot } from "./shared.ts";

type Decision = "approved" | "denied";

const operation = { write: "写入文件", edit: "编辑文件", command: "执行命令", external: "调用外部工具" };
const resultLabel: Record<DeliveryCheck["status"], string> = {
	passed: "通过",
	failed: "失败",
	not_run: "未运行",
	timeout: "执行超时",
	denied: "已拒绝",
	cancelled: "已取消",
	expired: "审批超时",
};

/** Only an explicit acknowledgement confirms a request. A lost response must never trigger an automatic retry. */
export async function postDeliveryRequest(
	transport: typeof fetch,
	request:
		| { path: "/api/approval"; body: { id: string; decision: Decision } }
		| { path: "/api/project/checks"; body: { revision: string } },
): Promise<string> {
	const response = await transport(request.path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(request.body),
	});
	const value: unknown = await response.json();
	if (value && typeof value === "object") {
		if (response.ok && "ok" in value && value.ok === true) return "";
		if ("error" in value && typeof value.error === "string" && value.error) return value.error;
	}
	throw new Error("Unexpected delivery response");
}

export class ApprovalController {
	pending?: PendingApproval;
	submitted = false;
	error = "";
	private readonly transport: typeof fetch;
	private readonly changed: () => void;

	constructor(changed: () => void, transport: typeof fetch = globalThis.fetch.bind(globalThis)) {
		this.changed = changed;
		this.transport = transport;
	}

	update(next: PendingApproval | undefined): void {
		if (next?.id === this.pending?.id) return;
		this.pending = next;
		this.submitted = false;
		this.error = "";
		this.changed();
	}

	async decide(decision: Decision): Promise<void> {
		const pending = this.pending;
		if (!pending || this.submitted || Date.now() >= pending.expiresAt) return;
		this.submitted = true;
		this.changed();
		let error: string;
		try {
			error = await postDeliveryRequest(this.transport, {
				path: "/api/approval",
				body: { id: pending.id, decision },
			});
		} catch {
			error = "无法确认审批结果，请刷新查看最新状态。";
		}
		if (this.pending !== pending || !error) return;
		this.error = error;
		this.submitted = false;
		this.changed();
	}
}

export function mountDeliveryPanel() {
	const approval = get("approval-dialog", "dialog");
	const approve = get("approval-approve", "button");
	const deny = get("approval-deny", "button");
	const controller = new ApprovalController(refreshDecision);
	const open = get("delivery-open", "button");
	const report = get("delivery-dialog", "dialog");
	const content = get("delivery-content", "div");
	let latest: DeliveryReport | undefined;
	let previous: DeliveryReport | undefined;
	let clock: number | undefined;
	let snapshot: WorkbenchSnapshot | undefined;
	let request: AbortController | undefined;
	const expanded = new Set<string>();

	report.addEventListener("close", () => request?.abort());

	function refreshDecision(): void {
		const pending = controller.pending;
		if (!pending) return;
		const seconds = Math.ceil((pending.expiresAt - Date.now()) / 1000);
		get("approval-time", "span").textContent = seconds <= 0 ? "审批已过期" : `剩余 ${seconds} 秒`;
		get("approval-error", "span").textContent = controller.error;
		approve.disabled = controller.submitted || seconds <= 0;
		deny.disabled = controller.submitted && seconds > 0;
		deny.textContent = seconds <= 0 ? "关闭" : "拒绝";
		if (seconds <= 0) window.clearInterval(clock);
	}

	function decline(): void {
		if (controller.pending && controller.pending.expiresAt <= Date.now()) approval.close();
		else void controller.decide("denied");
	}

	function showReport(): void {
		request?.abort();
		expanded.clear();
		content.replaceChildren();
		if (snapshot) {
			const history = navigationButton("当前分支执行历史", () => void showHistory([]));
			history.id = "history-open";
			history.disabled = snapshot.isStreaming || snapshot.isMutating;
			content.append(history);
			if (snapshot.historyWarning) content.append(node("p", snapshot.historyWarning, "delivery-notes"));
		}
		if (latest) appendReport(content, latest);
		else content.append(node("p", "暂无交付报告。完成一次文件操作或项目检查后，可在这里查看结果。"));
		if (previous && previous.runId !== latest?.runId) {
			const section = details(`上一次文件变更 · ${previous.files.length} 个文件`);
			appendReport(section, previous);
			content.append(section);
		}
		content.scrollTop = 0;
	}

	async function showHistory(cursors: string[]): Promise<void> {
		if (!snapshot) return;
		request?.abort();
		request = new AbortController();
		const { signal } = request;
		const params = new URLSearchParams({ sessionId: snapshot.activeSessionId, leafId: snapshot.branch.leafId ?? "" });
		const cursor = cursors.at(-1);
		if (cursor) params.set("cursor", cursor);
		const list = node("div", "正在读取执行历史…");
		list.id = "history-content";
		list.setAttribute("aria-live", "polite");
		const back = navigationButton("返回最新报告", showReport);
		content.replaceChildren(back, list);
		content.scrollTop = 0;
		back.focus();
		try {
			const response = await fetch(`/api/history?${params}`, { signal });
			if (!response.ok) throw new Error();
			const page: HistoryPage = await response.json();
			if (signal.aborted) return;
			list.replaceChildren(node("h3", `当前分支执行历史 · 第 ${cursors.length + 1} 页`));
			if (page.warning) list.append(node("p", page.warning, "delivery-notes"));
			if (!page.runs.length) list.append(node("p", "当前分支没有可用的历史记录。"));
			for (const run of page.runs) {
				const entry = historyEntry(run);
				entry.open = expanded.has(run.runId);
				entry.addEventListener("toggle", () => {
					if (signal.aborted) return;
					if (entry.open) expanded.add(run.runId);
					else expanded.delete(run.runId);
				});
				list.append(entry);
			}
			const next = page.next;
			if (cursors.length) list.append(navigationButton("上一页", () => void showHistory(cursors.slice(0, -1))));
			if (next) list.append(navigationButton("下一页", () => void showHistory([...cursors, next])));
		} catch {
			if (!signal.aborted) list.textContent = "无法读取执行历史，请返回最新报告后重试。";
		}
	}

	open.addEventListener("click", () => {
		showReport();
		report.showModal();
	});
	approve.addEventListener("click", () => void controller.decide("approved"));
	deny.addEventListener("click", decline);
	approval.addEventListener("cancel", (event) => {
		event.preventDefault();
		decline();
	});
	return {
		update(state: WorkbenchSnapshot): void {
			const changed =
				state.delivery?.runId !== latest?.runId ||
				state.previousDelivery?.runId !== previous?.runId ||
				state.activeSessionId !== snapshot?.activeSessionId ||
				state.branch.leafId !== snapshot?.branch.leafId ||
				state.isStreaming !== snapshot?.isStreaming ||
				state.isMutating !== snapshot?.isMutating ||
				state.epoch !== snapshot?.epoch ||
				state.historyWarning !== snapshot?.historyWarning;
			snapshot = state;
			latest = state.delivery;
			previous = state.previousDelivery;
			open.classList.toggle("has-report", Boolean(latest || previous));
			if (changed && report.open) showReport();
			const next = snapshot.approval;
			if (next?.id === controller.pending?.id) return;
			window.clearInterval(clock);
			controller.update(next);
			if (!next) {
				approval.close();
				return;
			}
			renderProposal(next);
			if (!approval.open) approval.showModal();
			deny.focus();
			get("approval-body", "div").scrollTop = 0;
			clock = window.setInterval(refreshDecision, 1000);
		},
	};
}

function navigationButton(label: string, action: () => void): HTMLButtonElement {
	const button = node("button", label, "secondary-button");
	button.type = "button";
	button.addEventListener("click", action);
	return button;
}

const runLabels = {
	checks: "项目检查",
	prompt: "只读对话",
	controlled: "逐项审批",
	full: "完全访问",
	compact: "上下文压缩",
};
const statuses = { succeeded: "完成", cancelled: "已取消", interrupted: "已中断", failed: "失败", running: "运行中" };
const decisions = { approved: "已批准", cancelled: "已取消", expired: "已过期", denied: "已拒绝" };

function historyEntry(run: HistoryRun): HTMLDetailsElement {
	const time = new Date(run.startedAt).toLocaleString("zh-CN");
	const entry = details(`${runLabels[run.kind]} · ${statuses[run.status]} · ${time}`);
	entry.className = "history-run";
	// Long tool output and diffs only need DOM nodes when the user reads the run.
	entry.addEventListener("toggle", () => appendHistoryDetails(entry, run), { once: true });
	return entry;
}

function appendHistoryDetails(entry: HTMLDetailsElement, run: HistoryRun): void {
	const duration = run.durationMs === undefined ? "未知" : `${run.durationMs} ms`;
	entry.append(node("p", `运行 ${run.runId} · 分支节点 ${run.leafId ?? "根节点"} · 耗时 ${duration}`));
	if (run.error) entry.append(node("p", run.error, "delivery-notes"));
	if (run.status === "interrupted") entry.append(node("p", "没有收到最终结果，请核对实际改动。系统不会自动重试。"));
	for (const step of run.steps) entry.append(historyStep(step));
	if (run.delivery) appendReport(entry, run.delivery);
}

function historyStep(step: HistoryStep): HTMLElement {
	const decision = step.decision ? ` · ${decisions[step.decision]}` : "";
	const entry = node("div", "");
	entry.append(node("strong", `${step.name} · ${statuses[step.status]}${decision}`));
	const duration = step.durationMs === undefined ? "未知" : `${step.durationMs} ms`;
	const source = step.usageSource === "assistant" ? "模型消息" : step.usageSource === "tool" ? "工具结果" : "未知";
	entry.append(
		node(
			"p",
			`耗时 ${duration} · 输入 ${step.inputTokens ?? "未知"} / 输出 ${step.outputTokens ?? "未知"} tokens · 用量来源 ${source}`,
		),
	);
	if (step.toolCallId) entry.append(node("p", `工具调用 ID · ${step.toolCallId}`));
	if (step.error) entry.append(node("pre", step.error, "detail-pre delivery-issue"));
	return entry;
}

function renderProposal(request: PendingApproval): void {
	const command = request.kind === "command";
	const external = request.kind === "external";
	get("approval-title", "h2").textContent = `申请${operation[request.kind]}`;
	get("approval-risk", "p").textContent = external
		? "参数将交给已启用的本机程序。它可以读写文件、访问网络和凭证。请核对来源、工具名和全部参数。"
		: command
			? "命令将在本机执行，无沙箱隔离。它可以读写工作区外的文件、访问网络和凭证。请仔细核对完整命令。"
			: "批准后会直接修改本机文件。请核对目标路径和变更内容。";
	get("approval-target-label", "h3").textContent = external ? "资源与工具" : command ? "完整命令" : "目标文件";
	get("approval-target", "pre").textContent = request.target;
	get("approval-cwd", "pre").textContent = request.cwd;
	get("approval-preview-label", "h3").textContent = external ? "来源与参数" : command ? "执行说明" : "变更预览";
	get("approval-preview", "pre").textContent = request.preview || "无预览";
	get("approval-tool", "p").textContent = `工具调用 ID · ${request.toolCallId}`;
}

function appendReport(parent: HTMLElement, report: DeliveryReport): void {
	const states = { succeeded: "运行完成", failed: "运行失败", cancelled: "运行取消" };
	const passed = report.checks.filter((check) => check.status === "passed").length;
	parent.append(
		node(
			"h3",
			`${states[report.status]} · ${report.files.length} 个文件 · ${passed}/${report.checks.length} 项检查通过`,
		),
		node("p", `运行 ID · ${report.runId}`),
	);
	if (report.notes.length) {
		parent.append(node("h3", "未完成项与说明"), node("p", report.notes.join("\n"), "delivery-notes"));
	}
	if (report.baseline.length) {
		const baseline = details(`运行前已有的变更 · ${report.baseline.length}`);
		baseline.append(node("pre", report.baseline.join("\n"), "detail-pre"));
		parent.append(baseline);
	}
	parent.append(node("h3", "本次文件变更"));
	if (!report.files.length) parent.append(node("p", "没有记录到文件变更。"));
	for (const file of report.files) {
		const entry = details(file.path);
		entry.append(
			node(
				"p",
				file.source === "tool"
					? `工具调用 ID · ${file.toolCallIds.join("、")}`
					: "来源未知，无法确认由本次工具修改。",
			),
			node("h4", "差异"),
			node("pre", file.diff || "无可用差异", "detail-pre delivery-diff"),
			node("h4", "文件预览"),
			node("pre", file.preview || "无可用预览", "detail-pre delivery-preview"),
		);
		parent.append(entry);
	}
	parent.append(node("h3", "检查结果"));
	if (!report.checks.length) parent.append(node("p", "没有记录到检查。"));
	for (const check of report.checks) {
		const exit = check.exitCode === undefined ? "" : `（退出码 ${check.exitCode}）`;
		parent.append(outcome(`${check.command}${exit}`, check));
	}
	if (report.actions.length) parent.append(node("h3", "工具调用"));
	for (const action of report.actions) {
		parent.append(outcome(`${operation[action.kind]} · ${action.target}`, action));
	}
}

function outcome(label: string, item: Omit<DeliveryCheck, "command">): HTMLDetailsElement {
	const entry = details(
		`${resultLabel[item.status]} · ${label}`,
		item.status === "passed" ? "delivery-ok" : "delivery-issue",
	);
	if (item.toolCallId) entry.append(node("p", `工具调用 ID · ${item.toolCallId}`));
	if (item.output) entry.append(node("pre", item.output, "detail-pre"));
	if (!item.output && !item.toolCallId) entry.append(node("p", "无执行记录。"));
	return entry;
}

function details(title: string, className = ""): HTMLDetailsElement {
	const entry = document.createElement("details");
	entry.append(node("summary", title, className));
	return entry;
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text: string, className = ""): HTMLElementTagNameMap[K] {
	const element = document.createElement(tag);
	element.textContent = text;
	element.className = className;
	return element;
}

function get<K extends keyof HTMLElementTagNameMap>(id: string, tag: K): HTMLElementTagNameMap[K] {
	const element = document.getElementById(id);
	if (!element || element.localName !== tag) throw new Error(`Missing ${tag}#${id}`);
	return element as HTMLElementTagNameMap[K];
}
