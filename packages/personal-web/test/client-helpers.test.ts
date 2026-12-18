import assert from "node:assert/strict";
import { test } from "node:test";
import {
	connectTabPanel,
	conversationOrder,
	filterTrace,
	formatDuration,
	formatTokens,
	projectionChange,
	runPresentation,
	type Submission,
	selectSnapshot,
	setRovingTabState,
	setSidebarOpen,
	settleDraft,
	shouldDismissSidebar,
	shouldSubmit,
	syncComposerHeight,
	tabNavigationIndex,
	wireRovingTabNavigation,
} from "../src/client-helpers.ts";
import type { TraceRecord, WorkbenchSnapshot } from "../src/shared.ts";

const records: TraceRecord[] = [
	{ id: "a", turn: 1, step: 1, kind: "user", name: "用户输入", status: "succeeded", input: "查看目录", output: "" },
	{
		id: "b",
		turn: 1,
		step: 2,
		kind: "tool",
		name: "read",
		status: "failed",
		input: "README.md",
		output: "",
		error: "Permission denied",
	},
];

test("trace search finds tool errors and combines with kind without changing source order", () => {
	assert.deepEqual(filterTrace(records, "PERMISSION", "tool"), [records[1]]);
	assert.deepEqual(filterTrace(records, "README", "user"), []);
	assert.deepEqual(filterTrace(records, "  ", "all"), records);
});

test("missing recorded metrics stay unknown while recorded zero remains visible", () => {
	assert.equal(formatDuration(undefined), "—");
	assert.equal(formatDuration(0), "0 ms");
	assert.equal(formatDuration(1520), "1.52 s");
	assert.equal(formatTokens(undefined), "—");
	assert.equal(formatTokens(0), "0");
});

test("Enter submits only outside IME composition and Shift multiline input", () => {
	assert.equal(shouldSubmit({ key: "Enter", shiftKey: false, isComposing: false, keyCode: 13 }), true);
	assert.equal(shouldSubmit({ key: "Enter", shiftKey: false, isComposing: true, keyCode: 13 }), false);
	assert.equal(shouldSubmit({ key: "Enter", shiftKey: false, isComposing: false, keyCode: 229 }), false);
	assert.equal(shouldSubmit({ key: "Enter", shiftKey: true, isComposing: false, keyCode: 13 }), false);
});

test("view and detail tabs support roving arrow, Home, and End navigation", () => {
	assert.equal(tabNavigationIndex("ArrowRight", 0, 4), 1);
	assert.equal(tabNavigationIndex("ArrowLeft", 0, 4), 3);
	assert.equal(tabNavigationIndex("Home", 2, 4), 0);
	assert.equal(tabNavigationIndex("End", 1, 4), 3);
	assert.equal(tabNavigationIndex("Enter", 1, 4), undefined);

	const first = {
		tabIndex: -1,
		attributes: new Map<string, string>(),
		setAttribute(name: string, value: string) {
			this.attributes.set(name, value);
		},
	};
	const second = {
		tabIndex: 0,
		attributes: new Map<string, string>(),
		setAttribute(name: string, value: string) {
			this.attributes.set(name, value);
		},
	};
	const tabs = [first, second] as unknown as HTMLButtonElement[];
	setRovingTabState(tabs, tabs[0]!);
	assert.equal(first.tabIndex, 0);
	assert.equal(first.attributes.get("aria-selected"), "true");
	assert.equal(second.tabIndex, -1);
	assert.equal(second.attributes.get("aria-selected"), "false");
});

test("selected tabs and their panels keep the ARIA relationship in sync", () => {
	const tab = {
		id: "trajectory-tab",
		attributes: new Map<string, string>(),
		setAttribute(name: string, value: string) {
			this.attributes.set(name, value);
		},
	};
	const panel = {
		id: "trajectory-panel",
		tabIndex: -1,
		attributes: new Map<string, string>(),
		setAttribute(name: string, value: string) {
			this.attributes.set(name, value);
		},
	};
	connectTabPanel(tab as unknown as HTMLButtonElement, panel as unknown as HTMLElement);
	assert.equal(tab.attributes.get("aria-controls"), "trajectory-panel");
	assert.equal(panel.attributes.get("role"), "tabpanel");
	assert.equal(panel.attributes.get("aria-labelledby"), "trajectory-tab");
	assert.equal(panel.tabIndex, 0);
});

test("roving tab keys focus and activate the destination tab", () => {
	class TestTab extends EventTarget {
		tabIndex = -1;
		focused = false;
		clickCount = 0;
		focus(): void {
			this.focused = true;
		}
		click(): void {
			this.clickCount++;
			this.dispatchEvent(new Event("click"));
		}
	}
	const first = new TestTab();
	const second = new TestTab();
	const tabs = [first, second] as unknown as HTMLButtonElement[];
	const event = Object.assign(new Event("keydown", { cancelable: true }), { key: "ArrowRight" }) as KeyboardEvent;
	wireRovingTabNavigation(tabs);
	first.dispatchEvent(event);
	assert.equal(event.defaultPrevented, true);
	assert.equal(second.focused, true);
	assert.equal(second.clickCount, 1);
});

test("sidebar Escape dismissal is limited to an open narrow-screen drawer outside native dialogs", () => {
	assert.equal(shouldDismissSidebar("Escape", true, true, false), true);
	assert.equal(shouldDismissSidebar("Enter", true, true, false), false);
	assert.equal(shouldDismissSidebar("Escape", false, true, false), false);
	assert.equal(shouldDismissSidebar("Escape", true, false, false), false);
	assert.equal(shouldDismissSidebar("Escape", true, true, true), false);
});

test("sidebar disclosure, drawer class, and scrim stay synchronized", () => {
	const classes = new Set<string>();
	const sidebar = {
		classList: {
			toggle(name: string, force: boolean) {
				if (force) classes.add(name);
				else classes.delete(name);
			},
		},
	};
	const scrim = { hidden: true };
	const toggle = {
		attributes: new Map<string, string>(),
		setAttribute(name: string, value: string) {
			this.attributes.set(name, value);
		},
	};
	setSidebarOpen(
		sidebar as unknown as HTMLElement,
		scrim as unknown as HTMLButtonElement,
		toggle as unknown as HTMLButtonElement,
		true,
	);
	assert.equal(classes.has("open"), true);
	assert.equal(scrim.hidden, false);
	assert.equal(toggle.attributes.get("aria-expanded"), "true");
	setSidebarOpen(
		sidebar as unknown as HTMLElement,
		scrim as unknown as HTMLButtonElement,
		toggle as unknown as HTMLButtonElement,
		false,
	);
	assert.equal(classes.has("open"), false);
	assert.equal(scrim.hidden, true);
	assert.equal(toggle.attributes.get("aria-expanded"), "false");
});

test("composer height follows content and scrolls internally above 200 pixels", () => {
	const textarea = { style: { height: "", overflowY: "" }, scrollHeight: 136 };
	syncComposerHeight(textarea as unknown as HTMLTextAreaElement);
	assert.equal(textarea.style.height, "136px");
	assert.equal(textarea.style.overflowY, "hidden");
	textarea.scrollHeight = 44;
	syncComposerHeight(textarea as unknown as HTMLTextAreaElement);
	assert.equal(textarea.style.height, "44px");
	textarea.scrollHeight = 412;
	syncComposerHeight(textarea as unknown as HTMLTextAreaElement);
	assert.equal(textarea.style.height, "200px");
	assert.equal(textarea.style.overflowY, "auto");
});

test("conversation keeps old messages and inserts tools after their actual assistant step", () => {
	const messages = [
		{ id: "old", role: "user" as const, text: "old" },
		{ id: "reply", role: "assistant" as const, text: "reading" },
		{ id: "final", role: "assistant" as const, text: "done" },
	];
	const trace: TraceRecord[] = [
		{ ...records[0], id: "reply", kind: "assistant" },
		{ ...records[1], id: "tool" },
		{ ...records[0], id: "final", kind: "assistant" },
	];
	assert.deepEqual(conversationOrder(messages, trace), ["old", "reply", "tool", "final"]);
});

test("a retained tool at the trace history boundary follows its older assistant message", () => {
	const messages = [
		{ id: "old", role: "user" as const, text: "old" },
		{ id: "reply", role: "assistant" as const, text: "reading" },
		{ id: "final", role: "assistant" as const, text: "done" },
	];
	assert.deepEqual(
		conversationOrder(messages, [
			{ ...records[1], id: "tool" },
			{ ...records[0], id: "final", kind: "assistant" },
		]),
		["old", "reply", "tool", "final"],
	);
});

const submission: Submission = { id: 1, kind: "waiting", sessionId: "one", text: "原始任务", messageCount: 0 };
const state: WorkbenchSnapshot = {
	epoch: "host-one",
	revision: 0,
	workspace: { path: "/workspace", name: "workspace", readOnly: true },
	activeSessionId: "one",
	sessions: [],
	models: [],
	selectedModel: null,
	isStreaming: false,
	run: { kind: "idle" },
	isMutating: false,
	recoveryWarning: null,
	projectionVersion: 0,
	branch: { leafId: null, entries: [] },
	messages: [],
	trace: [],
	error: null,
	roadmap: [],
};
const success: WorkbenchSnapshot = {
	...state,
	run: { kind: "succeeded", id: "run" },
	messages: [
		{ id: "user", role: "user", text: "原始任务" },
		{ id: "answer", role: "assistant", text: "完成" },
	],
	trace: [{ ...records[0], id: "answer", kind: "assistant", status: "succeeded" }],
};

test("accepted prompt remains editable and asynchronous model failure preserves the original draft", () => {
	const accepted = settleDraft(submission, submission.text, {
		kind: "accepted",
		snapshot: { ...state, isStreaming: true, run: { kind: "running", id: "run" } },
	});
	assert.equal(accepted.draft, submission.text);
	assert.equal(accepted.submission?.kind, "running");
	const failing = settleDraft(accepted.submission, accepted.draft, {
		kind: "state",
		snapshot: { ...state, isStreaming: true, run: { kind: "running", id: "run" }, error: "provider failed" },
	});
	assert.equal(failing.submission?.kind, "running");
	const settled = settleDraft(failing.submission, failing.draft, {
		kind: "state",
		snapshot: { ...state, error: "provider failed" },
	});
	assert.equal(settled.draft, submission.text);
	assert.equal(settled.submission, undefined);
});

test("successful settlement clears only the unchanged draft from this submission", () => {
	const running: Submission = { ...submission, kind: "running" };
	assert.equal(settleDraft(running, submission.text, { kind: "state", snapshot: success }).draft, "");
	assert.equal(settleDraft(running, "新写的任务", { kind: "state", snapshot: success }).draft, "新写的任务");
	// The browser retires submission tracking on any input, including editing back to the original text.
	assert.equal(settleDraft(undefined, submission.text, { kind: "state", snapshot: success }).draft, submission.text);
});

test("switching sessions retires the submission without clearing the draft", () => {
	const result = settleDraft(submission, submission.text, {
		kind: "state",
		snapshot: { ...success, activeSessionId: "two" },
	});
	assert.equal(result.draft, submission.text);
	assert.equal(result.submission, undefined);
});

test("fast completion before HTTP acceptance clears once and ignores the late acceptance", () => {
	const done = settleDraft(submission, submission.text, { kind: "state", snapshot: success });
	assert.equal(done.draft, "");
	assert.equal(done.submission, undefined);
	assert.equal(settleDraft(done.submission, "后续草稿", { kind: "accepted", snapshot: success }).draft, "后续草稿");
	assert.equal(settleDraft(submission, submission.text, { kind: "accepted", snapshot: success }).draft, "");
	const failed = settleDraft(submission, submission.text, {
		kind: "accepted",
		snapshot: { ...state, error: "fast failure" },
	});
	assert.equal(failed.draft, submission.text);
	assert.equal(failed.submission, undefined);
});

test("cancelled and rejected prompts preserve drafts; an unrelated idle snapshot does not settle a waiting request", () => {
	const cancelled = { ...success, trace: [{ ...success.trace[0], status: "cancelled" as const }] };
	assert.equal(
		settleDraft(submission, submission.text, { kind: "accepted", snapshot: cancelled }).draft,
		submission.text,
	);
	assert.equal(
		settleDraft(submission, submission.text, { kind: "accepted", snapshot: cancelled }).submission,
		undefined,
	);
	assert.deepEqual(settleDraft(submission, submission.text, { kind: "rejected" }), {
		draft: submission.text,
		submission: undefined,
	});
	assert.equal(settleDraft(submission, submission.text, { kind: "state", snapshot: state }).submission, submission);
});

test("settled SSE state survives stale prompt acceptance and stale HTTP GET responses", () => {
	const final = { ...success, revision: 5, isStreaming: false };
	const stale = { ...state, revision: 2, isStreaming: true };
	assert.equal(selectSnapshot(final, stale, "accepted"), final);
	assert.equal(selectSnapshot(final, stale, "http").isStreaming, false);
	assert.equal(selectSnapshot(final, stale, "stream"), final);
	const newer = { ...state, revision: 6, isStreaming: true };
	assert.equal(selectSnapshot(final, newer, "http"), newer);
	assert.equal(selectSnapshot(final, newer, "accepted"), newer);
	const equal = { ...final };
	assert.equal(selectSnapshot(final, equal, "http"), equal);
});

test("only an authoritative stream can replace an established server epoch", () => {
	const old = { ...success, revision: 5 };
	const fresh = { ...state, epoch: "host-two", revision: 0 };
	assert.equal(selectSnapshot(undefined, old, "http"), old);
	assert.equal(selectSnapshot(old, fresh, "http"), old);
	assert.equal(selectSnapshot(old, fresh, "accepted"), old);
	const reconnected = selectSnapshot(old, fresh, "stream");
	assert.equal(reconnected, fresh);
	assert.equal(selectSnapshot(reconnected, old, "http"), fresh);
	assert.equal(selectSnapshot(reconnected, old, "accepted"), fresh);
});

test("preparation and compaction lock mutations while remaining cancellable", () => {
	for (const kind of ["preparing", "running", "cancelling"] as const) {
		const view = runPresentation({ ...state, run: { kind, id: "run" }, isMutating: true });
		assert.equal(view.busy, true);
		assert.equal(view.cancellable, kind !== "cancelling");
		assert.equal(view.active, true);
	}
	assert.deepEqual(runPresentation({ ...state, isMutating: true }), {
		busy: true,
		active: false,
		cancellable: false,
		label: "正在更新会话",
	});
});

test("terminal outcomes stay visible and unlock new operations", () => {
	for (const [kind, label] of [
		["succeeded", "已完成"],
		["failed", "失败"],
		["cancelled", "已取消"],
		["interrupted", "已中断"],
	] as const) {
		assert.deepEqual(runPresentation({ ...state, run: { kind, id: "run" } }), {
			busy: false,
			active: false,
			cancellable: false,
			label,
		});
	}
});

test("branch and compaction rebuild the same-session projection; ordinary streaming preserves views", () => {
	assert.equal(projectionChange(state, { ...state, revision: 1 }), "preserve");
	assert.equal(projectionChange(state, { ...state, projectionVersion: 1 }), "projection");
	assert.equal(projectionChange(state, { ...state, activeSessionId: "two" }), "session");
	assert.equal(projectionChange(state, { ...state, epoch: "restart" }), "session");
	const stale = { ...state, revision: -1, projectionVersion: 1 };
	assert.equal(projectionChange(state, selectSnapshot(state, stale, "http")), "preserve");
});

test("preparation tracks the submitted run before streaming and cancellation keeps the draft", () => {
	const preparing = settleDraft(submission, submission.text, {
		kind: "state",
		snapshot: { ...state, run: { kind: "preparing", id: "run" } },
	});
	assert.equal(preparing.submission?.kind, "running");
	const cancelled = settleDraft(preparing.submission, preparing.draft, {
		kind: "state",
		snapshot: { ...success, run: { kind: "cancelled", id: "run" } },
	});
	assert.equal(cancelled.draft, submission.text);
	assert.equal(cancelled.submission, undefined);
});
