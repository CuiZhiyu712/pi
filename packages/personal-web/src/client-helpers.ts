// Presentation rules and small DOM updates shared by browser controls and Node tests.
import type { ChatMessage, TraceRecord, WorkbenchSnapshot } from "./shared.ts";

export interface Submission {
	id: number;
	kind: "waiting" | "running";
	sessionId: string;
	text: string;
	messageCount: number;
}

export type DraftEvent = { kind: "state" | "accepted"; snapshot: WorkbenchSnapshot } | { kind: "rejected" };

export type SnapshotSource = "http" | "accepted" | "stream";

export function projectionChange(
	current: WorkbenchSnapshot | undefined,
	next: WorkbenchSnapshot,
): "session" | "projection" | "preserve" {
	if (!current || current.epoch !== next.epoch || current.activeSessionId !== next.activeSessionId) return "session";
	return current.projectionVersion !== next.projectionVersion ? "projection" : "preserve";
}

export function runPresentation(snapshot: WorkbenchSnapshot): {
	busy: boolean;
	active: boolean;
	cancellable: boolean;
	label: string;
} {
	const kind = snapshot.run.kind;
	const active = kind === "preparing" || kind === "running" || kind === "cancelling";
	return {
		busy: snapshot.isMutating || active,
		active,
		cancellable: kind === "preparing" || kind === "running",
		label:
			snapshot.isMutating && !active
				? "正在更新会话"
				: {
						idle: "就绪",
						preparing: "准备中",
						running: "正在执行",
						cancelling: "正在停止",
						succeeded: "已完成",
						failed: "失败",
						cancelled: "已取消",
						interrupted: "已中断",
					}[kind],
	};
}

export function selectSnapshot(
	current: WorkbenchSnapshot | undefined,
	next: WorkbenchSnapshot,
	source: SnapshotSource,
): WorkbenchSnapshot {
	if (!current) return next;
	// SSE is ordered and authoritative across host restarts; delayed HTTP responses are not.
	if (current.epoch !== next.epoch) return source === "stream" ? next : current;
	return next.revision < current.revision ? current : next;
}

export function settleDraft(
	submission: Submission | undefined,
	draft: string,
	event: DraftEvent,
): { submission: Submission | undefined; draft: string } {
	if (!submission) return { submission, draft };
	if (event.kind === "rejected" || event.snapshot.activeSessionId !== submission.sessionId)
		return { submission: undefined, draft };
	const snapshot = event.snapshot;
	if (runPresentation(snapshot).active) return { submission: { ...submission, kind: "running" }, draft };
	const assistant = snapshot.messages
		.slice(submission.messageCount)
		.findLast((message) => message.role === "assistant");
	const record = assistant && snapshot.trace.find((entry) => entry.id === assistant.id);
	// An initial idle refresh is not evidence that this submitted run has settled.
	if (event.kind === "state" && submission.kind === "waiting" && !record) return { submission, draft };
	const succeeded = snapshot.run.kind === "succeeded" && !snapshot.error && record?.status === "succeeded";
	return { submission: undefined, draft: succeeded && draft === submission.text ? "" : draft };
}

export function conversationOrder(messages: ChatMessage[], trace: TraceRecord[]): string[] {
	const toolsByMessage = new Map<string, string[]>();
	// The host retains the newest 500 trace records, which can begin midway through tool calls.
	const firstMessage = trace.find((record) => record.kind !== "tool");
	const firstMessageIndex = firstMessage
		? messages.findIndex((message) => message.id === firstMessage.id)
		: messages.length;
	let owner = messages[firstMessageIndex - 1]?.id ?? "";
	for (const record of trace) {
		if (record.kind !== "tool") owner = record.id;
		else {
			const tools = toolsByMessage.get(owner) ?? [];
			tools.push(record.id);
			toolsByMessage.set(owner, tools);
		}
	}
	return [
		...(toolsByMessage.get("") ?? []),
		...messages.flatMap((message) => [message.id, ...(toolsByMessage.get(message.id) ?? [])]),
	];
}

export function filterTrace(records: TraceRecord[], query: string, kind: TraceRecord["kind"] | "all"): TraceRecord[] {
	const search = query.trim().toLocaleLowerCase();
	return records.filter(
		(record) =>
			(kind === "all" || record.kind === kind) &&
			[record.name, record.input, record.output, record.error ?? ""].some((text) =>
				text.toLocaleLowerCase().includes(search),
			),
	);
}

export function formatDuration(value: number | undefined): string {
	return value === undefined ? "—" : value < 1000 ? `${value} ms` : `${(value / 1000).toFixed(2)} s`;
}

export function formatTokens(value: number | undefined): string {
	return value === undefined ? "—" : value.toLocaleString("en-US");
}

export function shouldSubmit(event: {
	key: string;
	shiftKey: boolean;
	isComposing: boolean;
	keyCode: number;
}): boolean {
	return event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229;
}

/** Returns the roving-tab destination for a supported keyboard key. */
export function tabNavigationIndex(key: string, currentIndex: number, count: number): number | undefined {
	if (count === 0) return undefined;
	switch (key) {
		case "ArrowRight":
			return (currentIndex + 1) % count;
		case "ArrowLeft":
			return (currentIndex + count - 1) % count;
		case "Home":
			return 0;
		case "End":
			return count - 1;
		default:
			return undefined;
	}
}

/** Keeps one selected tab in the sequential keyboard focus order. */
export function setRovingTabState(tabs: readonly HTMLButtonElement[], selected: HTMLButtonElement): void {
	for (const tab of tabs) {
		const isSelected = tab === selected;
		tab.tabIndex = isSelected ? 0 : -1;
		tab.setAttribute("aria-selected", String(isSelected));
	}
}

/** Links a tab to its focusable panel and labels that panel from the active tab. */
export function connectTabPanel(tab: HTMLButtonElement, panel: HTMLElement): void {
	tab.setAttribute("aria-controls", panel.id);
	panel.setAttribute("role", "tabpanel");
	panel.setAttribute("aria-labelledby", tab.id);
	panel.tabIndex = 0;
}

/** Activates tabs with horizontal arrows and Home/End while preserving their click behavior. */
export function wireRovingTabNavigation(tabs: readonly HTMLButtonElement[]): void {
	for (const tab of tabs) {
		tab.addEventListener("keydown", (event) => {
			const destination = tabNavigationIndex(event.key, tabs.indexOf(tab), tabs.length);
			if (destination === undefined) return;
			event.preventDefault();
			const next = tabs[destination];
			if (!next) return;
			next.focus();
			next.click();
		});
	}
}

/** Reports whether Escape should close the compact navigation drawer. */
export function shouldDismissSidebar(
	key: string,
	open: boolean,
	compactViewport: boolean,
	dialogOpen: boolean,
): boolean {
	return key === "Escape" && open && compactViewport && !dialogOpen;
}

/** Synchronizes the compact drawer, scrim, and menu disclosure state. */
export function setSidebarOpen(
	sidebar: HTMLElement,
	scrim: HTMLButtonElement,
	menuToggle: HTMLButtonElement,
	open: boolean,
): void {
	sidebar.classList.toggle("open", open);
	scrim.hidden = !open;
	menuToggle.setAttribute("aria-expanded", String(open));
}

/** Resizes the prompt to its content while keeping long drafts internally scrollable. */
export function syncComposerHeight(textarea: HTMLTextAreaElement): void {
	textarea.style.height = "auto";
	const scrollHeight = textarea.scrollHeight;
	textarea.style.height = `${Math.min(scrollHeight, 200)}px`;
	textarea.style.overflowY = scrollHeight > 200 ? "auto" : "hidden";
}
