/// <reference lib="dom" />
// Real local Pi snapshots drive the workbench; drafts and reading position stay in the browser.
import {
	connectTabPanel,
	conversationOrder,
	filterTrace,
	formatDuration,
	formatTokens,
	projectionChange,
	runPresentation,
	type SnapshotSource,
	type Submission,
	selectSnapshot,
	setRovingTabState,
	settleDraft,
	shouldDismissSidebar,
	shouldSubmit,
	syncComposerHeight,
	wireRovingTabNavigation,
} from "./client-helpers.ts";
import { mountDeliveryPanel } from "./delivery-client.ts";
import { mountEvaluationPanel } from "./evaluation-client.ts";
import { renderMarkdown } from "./markdown.ts";
import { mountMlPanel, renderButtonListPreservingFocus } from "./ml-client.ts";
import { mountMlEvaluationPanel } from "./ml-evaluation-client.ts";
import { mountMlflowPanel } from "./mlflow-client.ts";
import { mountPlatformPanel } from "./platform-client.ts";
import { mountProjectPanel } from "./project-client.ts";
import { mountResourcePanel } from "./resource-client.ts";
import type { ChatMessage, TraceRecord, WorkbenchSnapshot } from "./shared.ts";
import { mountStudio } from "./studio/client.ts";
import { mountWorkbenchLayout } from "./workbench-layout.ts";
import { isWorkspacePage, WorkspaceNavigation, workspacePages } from "./workspace-navigation.ts";
import { mountWorkspaceSwitcher } from "./workspace-switcher.ts";

type DetailTab = "overview" | "input" | "output" | "timing";
const statusLabels: Record<TraceRecord["status"], string> = {
	running: "运行中",
	succeeded: "已完成",
	failed: "失败",
	cancelled: "已取消",
	interrupted: "已中断",
};
let snapshot: WorkbenchSnapshot | undefined;
let pending = false;
let abortPending = false;
let runSubmission: Submission | undefined;
let submissionSequence = 0;
let followingChat = true;
let followingTrace = true;
let selectedRecordId: string | undefined;
let detailTab: DetailTab = "overview";
let localError = "";
let connected = false;
let activeView: "conversation" | "trajectory" = "conversation";
const messageViews = new Map<string, { node: HTMLElement; body: HTMLElement; text: string; thinking: string }>();
const toolViews = new Map<string, { node: HTMLDetailsElement; summary: HTMLElement; output: HTMLElement }>();

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	node.className = className;
	node.textContent = text;
	return node;
}

function get<K extends keyof HTMLElementTagNameMap>(id: string, tag: K): HTMLElementTagNameMap[K] {
	const node = document.getElementById(id);
	if (!node || node.localName !== tag) throw new Error(`Missing ${tag}#${id}`);
	// Static HTML owns the element tag; the check above verifies that boundary.
	return node as HTMLElementTagNameMap[K];
}

const prompt = get("prompt", "textarea");
const transcript = get("transcript", "div");
const welcomeTemplate = transcript.firstElementChild?.cloneNode(true);
const traceScroll = get("trace-scroll", "div");
const modelSelect = get("model-select", "select");
const sessionSearch = get("session-search", "input");
const traceSearch = get("trace-search", "input");
const traceKind = get("trace-kind", "select");
const branchSelect = get("branch-select", "select");
const platformPanel = mountPlatformPanel(() => ({ snapshot, connected, pending }));
const mlPanel = mountMlPanel();
let mlflowPanel: { update: () => void; activate: () => void; deactivate: () => void; dispose: () => void } | undefined;
const mlEvaluationPanel = mountMlEvaluationPanel(() => mlflowPanel?.update());
mlflowPanel = mountMlflowPanel({
	currentRun: () => mlEvaluationPanel.currentRun(),
	readRun: (runId) => mlEvaluationPanel.readRun(runId),
});
const evaluationPanel = mountEvaluationPanel();
const projectPanel = mountProjectPanel();
const resourcePanel = mountResourcePanel(get("project-form", "form"));
const deliveryPanel = mountDeliveryPanel();
const studio = mountStudio((page) => workspaceNavigation.navigate(page));
const updateLayout = mountWorkbenchLayout();
const allowToolRequests = get("allow-tool-requests", "button");
const accessDialog = get("access-dialog", "dialog");
const accessModes = ["read", "ask", "full"] as const;
type AccessMode = (typeof accessModes)[number];
let access: AccessMode = "read";

function setAccess(mode: AccessMode) {
	access = mode;
	renderAccess();
	for (const candidate of accessModes)
		get(`access-${candidate}`, "button").setAttribute("aria-pressed", String(mode === candidate));
	accessDialog.close();
}

function renderAccess() {
	const mode = snapshot?.workspace.activeAccess ?? access;
	allowToolRequests.dataset.mode = mode;
	allowToolRequests.textContent = `本轮权限 · ${{ read: "只读", ask: "逐项审批", full: "完全访问" }[mode]} ▾`;
}
const workspaceNavigation = new WorkspaceNavigation(
	{
		settings: {
			activate() {
				projectPanel.activate();
				resourcePanel.activate();
			},
			deactivate() {
				projectPanel.deactivate();
				resourcePanel.deactivate();
			},
		},
		studio: { activate: studio.activate },
		"agent-data": {
			activate() {
				studio.activate();
				platformPanel.activate();
			},
		},
		"ml-data": mlPanel,
		"agent-evaluation": evaluationPanel,
		"ml-evaluation": {
			activate: () => {
				void mlEvaluationPanel.activate().catch(showError);
				void mlflowPanel?.activate();
			},
			deactivate: () => {
				mlEvaluationPanel.deactivate();
				mlflowPanel?.deactivate();
			},
		},
	},
	renderWorkspacePage,
);

function showError(error: unknown): void {
	localError = error instanceof Error ? error.message : String(error);
	renderError();
}

function renderError(): void {
	const text = localError || snapshot?.error || "";
	get("error-text", "span").textContent = text;
	get("error-banner", "div").hidden = !text;
}

async function request(path: string, body?: object): Promise<WorkbenchSnapshot> {
	const response = await fetch(
		path,
		body === undefined
			? { cache: "no-store" }
			: {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(body),
				},
	);
	// This is the same-origin HTTP boundary; successful snapshots are owned by the local host.
	const data: unknown = await response.json();
	if (!response.ok) {
		const message =
			typeof data === "object" && data !== null && "error" in data && typeof data.error === "string"
				? data.error
				: `请求失败 (${response.status})`;
		throw new Error(message);
	}
	return data as WorkbenchSnapshot;
}

async function mutate(path: string, body: object): Promise<boolean> {
	if (pending || !connected || !snapshot || runPresentation(snapshot).busy) return false;
	pending = true;
	localError = "";
	renderControls();
	renderError();
	try {
		acceptSnapshot(await request(path, body));
		return true;
	} catch (error) {
		showError(error);
		return false;
	} finally {
		pending = false;
		renderControls();
	}
}

function acceptSnapshot(next: WorkbenchSnapshot, source: SnapshotSource = "http"): void {
	if (selectSnapshot(snapshot, next, source) !== next) return;
	const draft = settleDraft(runSubmission, prompt.value, {
		kind: source === "accepted" ? "accepted" : "state",
		snapshot: next,
	});
	runSubmission = draft.submission;
	if (prompt.value !== draft.draft) {
		prompt.value = draft.draft;
		syncComposerHeight(prompt);
	}
	const change = projectionChange(snapshot, next);
	if (
		change === "session" ||
		snapshot?.epoch !== next.epoch ||
		snapshot?.branch.leafId !== next.branch.leafId ||
		(next.isStreaming && !snapshot?.isStreaming)
	)
		setAccess("read");
	if (change !== "preserve") {
		if (change === "session" || !next.trace.some((record) => record.id === selectedRecordId))
			selectedRecordId = undefined;
		messageViews.clear();
		toolViews.clear();
		transcript.replaceChildren();
		if (change === "session") {
			followingChat = true;
			followingTrace = true;
		}
	}
	snapshot = next;
	renderAccess();
	get("workspace-name", "strong").textContent = next.workspace.name;
	get("workspace-path", "small").textContent = next.workspace.path;
	get("workspace-path", "small").title = next.workspace.path;
	get("settings-workspace", "p").textContent = next.workspace.path;
	projectPanel.update(next);
	deliveryPanel.update(next);
	get("session-rename", "button").textContent =
		next.sessions.find((session) => session.id === next.activeSessionId)?.title || "新会话";
	get("trace-count", "span").textContent = String(next.trace.length);
	get("run-status", "span").textContent = runPresentation(next).label;
	get("recovery-warning", "div").textContent = next.recoveryWarning;
	get("recovery-warning", "div").hidden = !next.recoveryWarning;
	renderBranches();
	renderSessions();
	renderModels();
	renderMessages();
	renderTrace();
	renderRoadmap();
	renderControls();
	renderError();
}

function renderControls(): void {
	platformPanel.update();
	const run = snapshot && runPresentation(snapshot);
	const busy = pending || !!run?.busy;
	resourcePanel.update(connected ? snapshot?.epoch : undefined, busy);
	studio.update(connected ? snapshot : undefined);
	allowToolRequests.disabled = busy || !connected;
	get("new-session", "button").disabled = busy || !snapshot || !connected;
	get("session-rename", "button").disabled = busy || !snapshot || !connected;
	modelSelect.disabled = busy || !connected || !snapshot?.models.length;
	get("send-button", "button").hidden = !!run?.active;
	get("send-button", "button").disabled = busy || !connected || !snapshot?.selectedModel || !prompt.value.trim();
	get("send-button", "button").textContent = pending ? "处理中" : "发送";
	get("abort-button", "button").hidden = !run?.active;
	get("abort-button", "button").disabled = !connected || abortPending || !run?.cancellable;
	get("abort-button", "button").textContent =
		abortPending || snapshot?.run.kind === "cancelling" ? "正在停止" : "停止执行";
	get("branch-open", "button").disabled = busy || !snapshot || !connected;
	branchSelect.disabled = busy || !connected || !snapshot?.branch.entries.length;
	get("branch-apply", "button").disabled = busy || !connected || !branchSelect.value;
	get("fork-apply", "button").disabled = busy || !connected || !branchSelect.value;
	get("compact-open", "button").disabled = busy || !connected || !snapshot?.selectedModel || !snapshot.messages.length;
	get("compact-confirm", "button").disabled = busy || !connected || !snapshot?.selectedModel;
	for (const button of get("sessions", "nav").querySelectorAll("button")) button.disabled = busy || !connected;
	get("model-guidance", "div").hidden = !snapshot || snapshot.models.length > 0;
}

function renderBranches(): void {
	if (!snapshot) return;
	const selected = branchSelect.value;
	const entries = snapshot.branch.entries;
	const options = [...branchSelect.options];
	if (
		options.length !== entries.length ||
		options.some(
			(option, index) => option.value !== entries[index]?.id || option.textContent !== entries[index]?.label,
		)
	) {
		branchSelect.replaceChildren();
		for (const entry of entries) {
			const option = element("option", "", entry.label);
			option.value = entry.id;
			branchSelect.append(option);
		}
	}
	branchSelect.value = entries.some((entry) => entry.id === selected) ? selected : (snapshot.branch.leafId ?? "");
	get("branch-current", "p").textContent = snapshot.branch.leafId
		? `当前分支末端：${snapshot.branch.leafId}`
		: "当前会话尚无已保存条目。";
}

function renderSessions(): void {
	if (!snapshot) return;
	const query = sessionSearch.value.trim().toLocaleLowerCase();
	const list = get("sessions", "nav");
	list.replaceChildren();
	get("session-count", "span").textContent = String(snapshot.sessions.length);
	for (const session of snapshot.sessions) {
		if (!session.title.toLocaleLowerCase().includes(query)) continue;
		const button = element(
			"button",
			`session-item${session.id === snapshot.activeSessionId ? " active" : ""}`,
			session.title,
		);
		button.title = session.title;
		button.setAttribute("aria-current", session.id === snapshot.activeSessionId ? "true" : "false");
		button.append(element("small", "", `${session.messageCount} 条消息`));
		button.addEventListener("click", async () => {
			if (await mutate("/api/sessions/select", { id: session.id })) returnToConversation();
		});
		list.append(button);
	}
	if (!list.childElementCount) list.append(element("p", "sidebar-empty", query ? "没有匹配的会话" : "暂无已保存会话"));
}

function renderModels(): void {
	if (!snapshot) return;
	const desired = snapshot.models.map((model) => ({
		value: `${model.provider}/${model.id}`,
		label: model.name,
		model,
	}));
	// Keep the select in place during SSE updates so keyboard focus and an open model menu remain stable.
	const options = [...modelSelect.options];
	const placeholder = snapshot.selectedModel ? "" : desired.length ? "请选择模型" : "尚未配置模型";
	const offset = placeholder ? 1 : 0;
	if (
		options.length !== desired.length + offset ||
		(placeholder && options[0]?.textContent !== placeholder) ||
		desired.some((entry, index) => options[index + offset]?.value !== entry.value)
	) {
		modelSelect.replaceChildren();
		if (placeholder) modelSelect.append(new Option(placeholder, ""));
		for (const entry of desired) {
			const option = element("option", "", entry.label);
			option.value = entry.value;
			option.dataset.provider = entry.model.provider;
			option.dataset.model = entry.model.id;
			modelSelect.append(option);
		}
	}
	modelSelect.value = snapshot.selectedModel ? `${snapshot.selectedModel.provider}/${snapshot.selectedModel.id}` : "";
}

function updateMessage(message: ChatMessage): void {
	let view = messageViews.get(message.id);
	if (!view) {
		const node = element("article", `message ${message.role}`);
		const header = element("div", "message-header");
		header.append(
			element("span", `role-badge ${message.role}`, message.role.toUpperCase()),
			document.createTextNode(message.role === "user" ? "你" : "Personal Agent"),
		);
		const body = element("div", "message-body");
		node.append(header, body);
		view = { node, body, text: "", thinking: "" };
		messageViews.set(message.id, view);
		transcript.append(node);
	}
	if (message.text === view.text && (message.thinking ?? "") === view.thinking && view.body.childElementCount) return;
	// Do not destroy the user's active text selection while a streaming snapshot arrives.
	const selection = window.getSelection();
	if (selection && !selection.isCollapsed && selection.anchorNode && view.body.contains(selection.anchorNode)) return;
	const expanded = view.body.querySelector("details")?.open ?? false;
	view.body.replaceChildren();
	if (message.thinking) {
		const thinking = element("details", "thinking");
		thinking.open = expanded;
		thinking.append(element("summary", "", "思考记录"), renderMarkdown(message.thinking));
		view.body.append(thinking);
	}
	view.body.append(renderMarkdown(message.text || (snapshot?.isStreaming ? "正在生成…" : "（无文本内容）")));
	view.text = message.text;
	view.thinking = message.thinking ?? "";
}

function renderMessages(): void {
	if (!snapshot) return;
	const position = transcript.scrollTop;
	const hasContent = snapshot.messages.length || snapshot.trace.some((record) => record.kind === "tool");
	if (hasContent) transcript.querySelector(".welcome")?.remove();
	for (const message of snapshot.messages) updateMessage(message);
	for (const record of snapshot.trace) {
		if (record.kind !== "tool") continue;
		let view = toolViews.get(record.id);
		if (!view) {
			const node = element("details", "tool-card");
			const summary = element("summary");
			const output = element("pre");
			node.append(summary, output);
			view = { node, summary, output };
			toolViews.set(record.id, view);
			transcript.append(node);
		}
		view.summary.replaceChildren(
			element("span", "role-badge tool", "TOOL"),
			document.createTextNode(record.name),
			element("span", `status ${record.status}`, statusLabels[record.status]),
		);
		const output = `${record.input ? `输入\n${record.input}\n\n` : ""}${record.error || record.output || "等待工具结果"}`;
		if (view.output.textContent !== output) view.output.textContent = output;
	}
	let previous: HTMLElement | undefined;
	for (const id of conversationOrder(snapshot.messages, snapshot.trace)) {
		const node = messageViews.get(id)?.node ?? toolViews.get(id)?.node;
		if (!node) continue;
		const expected = previous ? previous.nextElementSibling : transcript.firstElementChild;
		if (expected !== node) transcript.insertBefore(node, expected);
		previous = node;
	}
	if (!hasContent && !transcript.childElementCount) {
		if (welcomeTemplate) transcript.append(welcomeTemplate.cloneNode(true));
	}
	if (followingChat && activeView === "conversation" && workspaceNavigation.currentPage === "conversation")
		transcript.scrollTop = transcript.scrollHeight;
	else if (!followingChat) transcript.scrollTop = position;
	get("conversation-latest", "button").hidden = followingChat;
}

function renderTrace(): void {
	const currentSnapshot = snapshot;
	if (!currentSnapshot || workspaceNavigation.currentPage !== "conversation" || activeView !== "trajectory") return;
	// The select values originate from the static type filter in index.html.
	const kind = traceKind.value as TraceRecord["kind"] | "all";
	const records = filterTrace(currentSnapshot.trace, traceSearch.value, kind);
	get("trace-summary", "span").textContent = `${records.length} / ${currentSnapshot.trace.length} 条记录`;
	get("trace-follow", "button").setAttribute("aria-pressed", String(followingTrace));
	get("trace-follow", "button").textContent = followingTrace ? "跟随最新" : "浏览历史";
	const list = get("trace-list", "div");
	const position = traceScroll.scrollTop;
	renderButtonListPreservingFocus(list, (list) => {
		const buttons = new Map<string, HTMLButtonElement>();
		for (const record of records) {
			const row = element("button", `trace-row${selectedRecordId === record.id ? " selected" : ""}`);
			row.dataset.listItemId = record.id;
			row.setAttribute(
				"aria-label",
				`轮次 ${record.turn} 步骤 ${record.step} ${record.name} ${statusLabels[record.status]}`,
			);
			row.setAttribute("aria-pressed", String(selectedRecordId === record.id));
			const main = element("span", "record-main");
			const title = element("div");
			title.append(
				element("span", `role-badge ${record.kind}`, record.kind.toUpperCase()),
				element("span", "record-name", record.name),
			);
			main.append(
				title,
				element(
					"span",
					"record-preview",
					(record.error || record.input || record.output || "等待执行结果").replace(/\s+/g, " ").slice(0, 160),
				),
			);
			const meta = element("span", "record-meta");
			meta.append(
				element("span", `status ${record.status}`, statusLabels[record.status]),
				element("small", "", formatDuration(record.durationMs)),
			);
			row.append(
				element(
					"span",
					"step-label",
					`${String(record.turn).padStart(2, "0")} / ${String(record.step).padStart(2, "0")}`,
				),
				main,
				meta,
			);
			row.addEventListener("click", () => {
				selectedRecordId = record.id;
				followingTrace = false;
				renderTrace();
			});
			buttons.set(record.id, row);
			list.append(row);
		}
		if (!records.length) {
			const empty = element("div", "empty-state");
			empty.append(
				element("strong", "", currentSnapshot.trace.length ? "没有匹配的执行记录" : "执行过程将在这里展开"),
				document.createTextNode(
					currentSnapshot.trace.length
						? "尝试其他关键词或记录类型。"
						: "发送任务后，查看真实轮次、步骤与工具结果。",
				),
			);
			list.append(empty);
		}
		return buttons;
	});
	traceScroll.scrollTop = followingTrace && activeView === "trajectory" ? traceScroll.scrollHeight : position;
	renderInspector();
}

function renderInspector(): void {
	const record = snapshot?.trace.find((entry) => entry.id === selectedRecordId);
	get("inspector", "aside").hidden = !record;
	const tabs = [...document.querySelectorAll<HTMLButtonElement>("[data-detail]")];
	const content = get("inspector-content", "div");
	for (const tab of tabs) {
		tab.id = `inspector-tab-${tab.dataset.detail}`;
		tab.setAttribute("aria-controls", content.id);
	}
	connectTabPanel(get(`inspector-tab-${detailTab}`, "button"), content);
	setRovingTabState(tabs, get(`inspector-tab-${detailTab}`, "button"));
	if (!record) return;
	get("inspector-title", "strong").textContent = record.name;
	const selection = window.getSelection();
	if (selection && !selection.isCollapsed && selection.anchorNode && content.contains(selection.anchorNode)) return;
	const position = content.scrollTop;
	content.replaceChildren();
	get("copy-detail", "button").hidden = detailTab !== "input" && detailTab !== "output";
	if (detailTab === "input" || detailTab === "output") {
		content.append(
			element("pre", "detail-pre", (detailTab === "input" ? record.input : record.output) || "（未记录内容）"),
		);
		if (detailTab === "output" && record.error) content.append(element("p", "status failed", record.error));
		content.scrollTop = position;
		return;
	}
	const values =
		detailTab === "timing"
			? [
					["已记录耗时", formatDuration(record.durationMs)],
					["输入 token", formatTokens(record.inputTokens)],
					["输出 token", formatTokens(record.outputTokens)],
				]
			: [
					["记录 ID", record.id],
					["轮次 / 步骤", `${record.turn} / ${record.step}`],
					["类型", record.kind.toUpperCase()],
					["状态", statusLabels[record.status]],
					["错误", record.error || "—"],
				];
	const dl = element("dl");
	for (const [label, value] of values) dl.append(element("dt", "", label), element("dd", "", value));
	content.append(dl);
	if (detailTab === "timing")
		content.append(
			element("p", "metric-note", "仅展示会话实际记录的指标。— 表示未知；历史恢复不会推算耗时或 token。"),
		);
	content.scrollTop = position;
}

function renderRoadmap(): void {
	if (!snapshot) return;
	const content = get("roadmap-content", "div");
	content.replaceChildren();
	for (const stage of snapshot.roadmap) {
		const section = element("section", "roadmap-stage");
		const title = element("h3", "", stage.title);
		title.append(
			element(
				"span",
				`stage-status ${stage.status}`,
				{ complete: "已完成", in_progress: "进行中", planned: "计划中" }[stage.status],
			),
		);
		const list = element("ul");
		for (const acceptance of stage.acceptance) list.append(element("li", "", acceptance));
		section.append(title, element("p", "", stage.description), list);
		content.append(section);
	}
	if (!snapshot.roadmap.length) content.append(element("p", "empty-state", "服务尚未提供路线图记录。"));
}

function renderWorkspacePage(page: (typeof workspacePages)[number]): void {
	updateLayout(page);
	get("main-workspace", "main").dataset.activePage = page;
	for (const candidate of workspacePages) get(`${candidate}-page`, "section").hidden = candidate !== page;
	for (const button of document.querySelectorAll<HTMLButtonElement>(".feature-nav-item[data-page]")) {
		const destination = button.dataset.page;
		if (!isWorkspacePage(destination)) {
			button.removeAttribute("aria-current");
			continue;
		}
		if (destination === page) button.setAttribute("aria-current", "page");
		else button.removeAttribute("aria-current");
	}
	if (page === "conversation") {
		if (activeView === "trajectory") renderTrace();
		else renderMessages();
	}
}

function switchView(view: "conversation" | "trajectory"): void {
	activeView = view;
	const tabs = [get("conversation-tab", "button"), get("trajectory-tab", "button")];
	setRovingTabState(tabs, get(`${view}-tab`, "button"));
	for (const name of ["conversation", "trajectory"] as const) {
		const tab = get(`${name}-tab`, "button");
		const panel = get(`${name}-panel`, "section");
		connectTabPanel(tab, panel);
		panel.hidden = name !== view;
	}
	if (view === "trajectory") renderTrace();
	else if (followingChat && workspaceNavigation.currentPage === "conversation")
		transcript.scrollTop = transcript.scrollHeight;
}

function closeSidebar(): void {
	const sidebar = get("sidebar", "aside");
	const wasOpen = sidebar.classList.contains("open");
	const menuToggle = get("menu-toggle", "button");
	sidebar.classList.remove("open");
	menuToggle.setAttribute("aria-expanded", "false");
	if (wasOpen && window.matchMedia("(max-width: 900px)").matches) menuToggle.focus();
}

function returnToConversation(): void {
	switchView("conversation");
	workspaceNavigation.navigate("conversation");
	closeSidebar();
}

function toggleTheme(): void {
	const theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
	document.documentElement.dataset.theme = theme;
	get("theme-toggle", "button").setAttribute("aria-label", theme === "dark" ? "切换浅色主题" : "切换深色主题");
	try {
		localStorage.setItem("personal-agent-theme", theme);
	} catch {
		/* Storage may be disabled by the browser. */
	}
}

function openDialog(id: string): void {
	closeSidebar();
	get(id, "dialog").showModal();
}

async function sendPrompt(): Promise<void> {
	if (pending || !snapshot || runPresentation(snapshot).busy || !snapshot.selectedModel || !connected) return;
	const draft = prompt.value;
	if (!draft.trim()) return;
	runSubmission = {
		id: ++submissionSequence,
		kind: "waiting",
		sessionId: snapshot.activeSessionId,
		text: draft,
		messageCount: snapshot.messages.length,
	};
	followingChat = true;
	pending = true;
	localError = "";
	renderControls();
	renderError();
	try {
		const grant =
			access === "full"
				? { access, epoch: snapshot.epoch, sessionId: snapshot.activeSessionId, leafId: snapshot.branch.leafId }
				: { allowRequests: access === "ask" };
		setAccess("read");
		acceptSnapshot(await request("/api/prompt", { message: draft.trim(), ...grant }), "accepted");
	} catch (error) {
		runSubmission = settleDraft(runSubmission, prompt.value, { kind: "rejected" }).submission;
		showError(error);
	} finally {
		pending = false;
		renderControls();
	}
}

function wireControls(): void {
	mountWorkspaceSwitcher(() => snapshot?.workspace.path);
	setAccess("read");
	allowToolRequests.onclick = () => {
		get("access-path", "p").textContent = snapshot?.workspace.path ?? "";
		openDialog("access-dialog");
	};
	for (const mode of accessModes) get(`access-${mode}`, "button").onclick = () => setAccess(mode);
	renderWorkspacePage(workspaceNavigation.currentPage);
	syncComposerHeight(prompt);
	for (const button of document.querySelectorAll<HTMLButtonElement>(".feature-nav-item[data-page]"))
		button.addEventListener("click", () => {
			const page = button.dataset.page;
			if (!isWorkspacePage(page)) return;
			workspaceNavigation.navigate(page);
			closeSidebar();
		});
	get("branch-open", "button").addEventListener("click", () => openDialog("branch-dialog"));
	branchSelect.addEventListener("change", renderControls);
	for (const action of ["branch", "fork"] as const) {
		get(`${action}-apply`, "button").addEventListener("click", async () => {
			const id = branchSelect.value;
			if (!snapshot?.branch.entries.some((entry) => entry.id === id)) return;
			if (await mutate(`/api/${action}`, { id })) get("branch-dialog", "dialog").close();
		});
	}
	get("compact-open", "button").addEventListener("click", () => openDialog("compact-dialog"));
	get("compact-form", "form").addEventListener("submit", async (event) => {
		event.preventDefault();
		const instructions = get("compact-instructions", "textarea").value.trim();
		// Close before awaiting the model so cancellation remains reachable in the composer.
		get("compact-dialog", "dialog").close();
		await mutate("/api/compact", instructions ? { instructions } : {});
	});
	get("composer-form", "form").addEventListener("submit", (event) => {
		event.preventDefault();
		void sendPrompt();
	});
	prompt.addEventListener("input", () => {
		// Any edit starts a newer draft, even if its final text happens to match the submitted text.
		runSubmission = undefined;
		syncComposerHeight(prompt);
		renderControls();
	});
	prompt.addEventListener("keydown", (event) => {
		if (shouldSubmit(event)) {
			event.preventDefault();
			void sendPrompt();
		}
	});
	get("new-session", "button").addEventListener("click", async () => {
		if (await mutate("/api/sessions", {})) returnToConversation();
	});
	get("abort-button", "button").addEventListener("click", async () => {
		if (abortPending) return;
		abortPending = true;
		renderControls();
		try {
			acceptSnapshot(await request("/api/abort", {}));
		} catch (error) {
			showError(error);
		} finally {
			abortPending = false;
			renderControls();
		}
	});
	modelSelect.addEventListener("change", async () => {
		const option = modelSelect.selectedOptions[0];
		if (option?.dataset.provider && option.dataset.model)
			await mutate("/api/model", { provider: option.dataset.provider, modelId: option.dataset.model });
		renderModels();
	});
	sessionSearch.addEventListener("input", () => {
		renderSessions();
		renderControls();
	});
	traceSearch.addEventListener("input", renderTrace);
	traceKind.addEventListener("change", renderTrace);
	const viewTabs = [get("conversation-tab", "button"), get("trajectory-tab", "button")];
	for (const tab of viewTabs) {
		tab.addEventListener("click", () => switchView(tab.id === "conversation-tab" ? "conversation" : "trajectory"));
	}
	wireRovingTabNavigation(viewTabs);
	const detailTabs = [...document.querySelectorAll<HTMLButtonElement>("[data-detail]")];
	for (const tab of detailTabs)
		tab.addEventListener("click", () => {
			// Static detail tabs define this closed set of values.
			detailTab = tab.dataset.detail as DetailTab;
			get("copy-status", "span").textContent = "";
			renderInspector();
		});
	wireRovingTabNavigation(detailTabs);
	get("trace-follow", "button").addEventListener("click", () => {
		followingTrace = !followingTrace;
		renderTrace();
	});
	get("conversation-latest", "button").addEventListener("click", () => {
		followingChat = true;
		transcript.scrollTop = transcript.scrollHeight;
		get("conversation-latest", "button").hidden = true;
	});
	transcript.addEventListener("scroll", () => {
		followingChat = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 48;
		get("conversation-latest", "button").hidden = followingChat;
	});
	traceScroll.addEventListener("scroll", () => {
		if (traceScroll.scrollHeight - traceScroll.scrollTop - traceScroll.clientHeight > 48) {
			followingTrace = false;
			get("trace-follow", "button").setAttribute("aria-pressed", "false");
			get("trace-follow", "button").textContent = "浏览历史";
		}
	});
	get("inspector-close", "button").addEventListener("click", () => {
		selectedRecordId = undefined;
		renderTrace();
	});
	get("copy-detail", "button").addEventListener("click", async () => {
		const record = snapshot?.trace.find((entry) => entry.id === selectedRecordId);
		if (!record) return;
		try {
			await navigator.clipboard.writeText(detailTab === "input" ? record.input : record.output);
			get("copy-status", "span").textContent = "已复制";
		} catch {
			get("copy-status", "span").textContent = "无法访问剪贴板，请选择文本手动复制。";
		}
	});
	get("menu-toggle", "button").addEventListener("click", () => {
		const sidebar = get("sidebar", "aside");
		sidebar.classList.add("open");
		get("menu-toggle", "button").setAttribute("aria-expanded", "true");
		if (window.matchMedia("(max-width: 900px)").matches) get("close-sidebar", "button").focus();
	});
	get("close-sidebar", "button").addEventListener("click", closeSidebar);
	document.addEventListener("keydown", (event) => {
		if (event.key !== "Escape") return;
		const sidebarOpen = get("sidebar", "aside").classList.contains("open");
		const dialogOpen = document.querySelector("dialog[open]") !== null;
		if (!shouldDismissSidebar(event.key, sidebarOpen, window.matchMedia("(max-width: 900px)").matches, dialogOpen))
			return;
		event.preventDefault();
		closeSidebar();
	});
	window.addEventListener("resize", () => {
		const sidebar = get("sidebar", "aside");
		if (!window.matchMedia("(max-width: 900px)").matches && sidebar.classList.contains("open")) closeSidebar();
	});
	get("theme-toggle", "button").addEventListener("click", toggleTheme);
	get("settings-theme", "button").addEventListener("click", toggleTheme);
	get("setup-open", "button").addEventListener("click", () => {
		workspaceNavigation.navigate("settings");
		closeSidebar();
	});
	for (const button of document.querySelectorAll<HTMLButtonElement>("[data-close]"))
		button.addEventListener("click", () => get(button.dataset.close || "", "dialog").close());
	get("error-close", "button").addEventListener("click", () => {
		localError = "";
		get("error-banner", "div").hidden = true;
	});
	get("session-rename", "button").addEventListener("click", () => {
		const current = snapshot;
		get("session-name", "input").value =
			current?.sessions.find((session) => session.id === current.activeSessionId)?.title || "";
		openDialog("rename-dialog");
	});
	get("rename-form", "form").addEventListener("submit", async (event) => {
		event.preventDefault();
		const name = get("session-name", "input").value.trim();
		if (name && (await mutate("/api/session-name", { name }))) get("rename-dialog", "dialog").close();
	});
	transcript.addEventListener("click", (event) => {
		// A browser event target is an external DOM boundary, including text nodes.
		if (!(event.target instanceof Element)) return;
		const button = event.target.closest<HTMLButtonElement>("[data-prompt]");
		if (!button) return;
		runSubmission = undefined;
		prompt.value = button.dataset.prompt || "";
		syncComposerHeight(prompt);
		prompt.focus();
		renderControls();
	});
	renderInspector();
	switchView(activeView);
}

function setConnection(value: boolean): void {
	connected = value;
	const label = get("connection", "span");
	label.textContent = value ? "本地已连接" : "连接断开 · 重连中";
	label.classList.toggle("connected", value);
	renderControls();
}

async function start(): Promise<void> {
	try {
		document.documentElement.dataset.theme =
			localStorage.getItem("personal-agent-theme") === "dark" ? "dark" : "light";
	} catch {
		/* Keep the default light theme when storage is unavailable. */
	}
	wireControls();
	renderControls();
	try {
		acceptSnapshot(await request("/api/state"));
	} catch (error) {
		showError(error);
	}
	const events = new EventSource("/api/events");
	events.onopen = () => {
		setConnection(true);
		// A reconnect must load the server's authoritative state, including changes missed offline.
		void request("/api/state").then(acceptSnapshot).catch(showError);
	};
	events.onerror = () => setConnection(false);
	events.addEventListener("state", (event: MessageEvent<string>) => {
		try {
			// The local SSE host owns this DTO, matching the HTTP snapshot contract.
			acceptSnapshot(JSON.parse(event.data) as WorkbenchSnapshot, "stream");
		} catch (error) {
			showError(error);
		}
	});
}

void start();
