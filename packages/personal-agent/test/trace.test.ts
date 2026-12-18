// Exercise the registered slash command against real in-memory Pi branches.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	type RegisteredCommand,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { registerTrace } from "../src/trace.ts";

function fixture() {
	const sessionManager = SessionManager.inMemory();
	let output = "";
	const ctx = {
		sessionManager,
		ui: {
			notify(text: string) {
				output = text;
			},
		},
	} as unknown as ExtensionCommandContext;
	let handler: RegisteredCommand["handler"] | undefined;
	registerTrace({
		registerCommand(name: string, command: Pick<RegisteredCommand, "handler">) {
			assert.equal(name, "trace");
			handler = command.handler;
		},
	} as unknown as ExtensionAPI);
	return {
		sessionManager,
		async show(args = "") {
			assert.ok(handler);
			output = "";
			await handler(args, ctx);
			return output;
		},
	};
}

test("trace paginates only the selected branch and never echoes command text", async () => {
	const { sessionManager, show } = fixture();
	assert.match(await show(), /暂无/);
	const first = sessionManager.appendCustomEntry("personal-agent:approval", {
		status: "failed",
		decision: "approved",
		toolCallId: "first",
		target: "secret command",
	});
	for (let i = 0; i < 8; i++) {
		sessionManager.appendCustomEntry("personal-agent:approval", { status: "denied", toolCallId: `later-${i}` });
	}
	const recent = await show();
	assert.match(recent, /第 1\/2 页.*\n审批 #later-7.*决定 未知.*执行 denied/);
	assert.doesNotMatch(recent, /first/);
	assert.match(recent, /\/trace 2/);
	const older = await show("2");
	assert.match(older, /#first.*决定 approved.*执行 failed/);
	assert.doesNotMatch(older, /secret/);
	assert.match(await show("0"), /正整数/);
	assert.match(await show("3"), /共 2 页/);
	sessionManager.branch(first);
	assert.doesNotMatch(await show(), /later/);
	assert.equal(sessionManager.getLeafId(), first);
});

test("trace distinguishes model and tool usage, pending calls and missing metrics", async () => {
	const { sessionManager, show } = fixture();
	const usage = {
		input: 0,
		output: 3,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 3,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	sessionManager.appendMessage({
		role: "assistant",
		provider: "test",
		model: "example",
		api: "openai-completions",
		stopReason: "toolUse",
		usage,
		timestamp: 0,
		durationMs: 0,
		content: ["one", "two", "three"].map((id) => ({ type: "toolCall", name: "read", id, arguments: {} })),
	});
	sessionManager.appendMessage({
		role: "toolResult",
		toolCallId: "one",
		toolName: "read",
		content: [],
		isError: false,
		timestamp: 1,
		durationMs: 5,
		usage,
		nestedCalls: { complete: true, calls: [{ name: "ls", id: "child", status: "ok" }] },
	});
	sessionManager.appendMessage({
		role: "toolResult",
		toolCallId: "two",
		toolName: "read\x1b[1m",
		content: [],
		isError: true,
		timestamp: 2,
	});
	const report = await show();
	assert.match(report, /0 ms · 模型消息用量 输入 0 \/ 输出 3/);
	assert.match(report, /#one · 成功 · 5 ms · 工具结果用量/);
	assert.match(report, /子工具 ls #child ← #one/);
	assert.match(report, /#two · 失败 · 耗时未知 · 用量未知/);
	assert.match(report, /#three · 未记录结果/);
	assert.doesNotMatch(report, /\x1b|#one · 未记录结果/);
});
