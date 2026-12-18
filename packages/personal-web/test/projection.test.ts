import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { Projection } from "../src/projection.ts";

type Message = AgentSession["messages"][number];
const assistant = (stopReason: "stop" | "error" | "aborted" = "stop"): Extract<Message, { role: "assistant" }> => ({
	role: "assistant",
	content: [
		{ type: "text", text: "answer" },
		{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a" } },
	],
	api: "openai-completions",
	provider: "deepseek",
	model: "deepseek-chat",
	timestamp: 2,
	usage: {
		input: 4,
		output: 5,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 9,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason,
	...(stopReason === "stop" ? {} : { errorMessage: "failure" }),
});
test("restored branch preserves failed tools, user rounds and unknown durations", () => {
	const projection = new Projection([
		{ role: "user", content: "question", timestamp: 1 },
		assistant(),
		{
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "read",
			content: [{ type: "text", text: "missing file" }],
			isError: true,
			timestamp: 3,
		},
		{ role: "user", content: "next", timestamp: 4 },
		assistant("aborted"),
	]);
	assert.equal(projection.messages.length, 4);
	assert.equal(projection.trace.find((item) => item.kind === "tool")?.status, "failed");
	assert.equal(projection.trace.filter((item) => item.kind === "assistant").at(-1)?.status, "cancelled");
	assert.equal(projection.trace.filter((item) => item.kind === "assistant").at(-1)?.turn, 2);
	assert.equal(projection.trace[1].inputTokens, 4);
	assert.equal(projection.trace[1].durationMs, undefined);
});
test("live cumulative messages replace partial output and tool IDs survive completion", () => {
	const projection = new Projection([]);
	projection.apply({ type: "message_start", message: { role: "user", content: "hi", timestamp: 1 } });
	projection.apply({ type: "message_start", message: assistant() });
	projection.apply({ type: "message_end", message: assistant() });
	const toolId = projection.trace.find((item) => item.kind === "tool")?.id;
	projection.apply({ type: "tool_execution_start", toolCallId: "call-1", toolName: "read", args: { path: "a" } });
	projection.apply({
		type: "tool_execution_end",
		toolCallId: "call-1",
		toolName: "read",
		result: { content: [{ type: "text", text: "ok" }] },
		isError: false,
		durationMs: 12,
	});
	assert.equal(projection.messages.length, 2);
	assert.equal(projection.trace.filter((item) => item.id === toolId).length, 1);
	assert.equal(projection.trace.find((item) => item.id === toolId)?.durationMs, 12);
});
test("restored tool durations are reported only when Pi recorded them", () => {
	const projection = new Projection([
		assistant(),
		{
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "read",
			content: [],
			isError: false,
			timestamp: 3,
			durationMs: 18,
		},
	]);
	assert.equal(projection.trace.find((item) => item.kind === "tool")?.durationMs, 18);
});
test("provider errors do not expose credential-shaped values", () => {
	const failed = assistant("error");
	failed.errorMessage = "Unauthorized sk-example-secret-value";
	const projection = new Projection([failed]);
	assert.equal(projection.trace[0].error, "Unauthorized [redacted]");
});
test("tool partial output remains attached to the original tool record", () => {
	const projection = new Projection([assistant()]);
	projection.apply({ type: "tool_execution_start", toolCallId: "call-1", toolName: "read", args: {} });
	projection.apply({
		type: "tool_execution_update",
		toolCallId: "call-1",
		toolName: "read",
		args: {},
		partialResult: { content: [{ type: "text", text: "partial result" }] },
	});
	assert.equal(projection.trace.find((item) => item.kind === "tool")?.output, "partial result");
	assert.equal(projection.trace.find((item) => item.kind === "tool")?.status, "running");
});

test("reconcile replaces compacted history and clears active assistant state", () => {
	const projection = new Projection([{ role: "user", content: "old branch", timestamp: 1 }]);
	projection.apply({ type: "message_start", message: assistant() });
	const final = assistant("error");
	const native: Message[] = [{ role: "user", content: "current branch", timestamp: 4 }, final];
	projection.reconcile(native);
	assert.deepEqual(projection.messages, new Projection(native).messages);
	assert.deepEqual(projection.trace, new Projection(native).trace);
	assert.equal(projection.trace[1].status, "failed");
	assert.equal(projection.trace[1].inputTokens, 4);
	projection.reconcile([]);
	assert.deepEqual(projection.messages, []);
	assert.deepEqual(projection.trace, []);
});

test("reconcile retains measured tool duration only for the same native assistant", () => {
	const native = assistant();
	const projection = new Projection([native]);
	projection.apply({ type: "tool_execution_start", toolCallId: "call-1", toolName: "read", args: {} });
	projection.apply({
		type: "tool_execution_end",
		toolCallId: "call-1",
		toolName: "read",
		result: { content: [{ type: "text", text: "live" }] },
		isError: false,
		durationMs: 12,
	});
	const result: Message = {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "read",
		content: [{ type: "text", text: "native" }],
		isError: false,
		timestamp: 3,
	};
	projection.reconcile([native, result]);
	assert.equal(projection.trace.at(-1)?.durationMs, 12);
	assert.equal(projection.trace.at(-1)?.output, "native");
	projection.reconcile([assistant()]);
	assert.equal(projection.trace.at(-1)?.durationMs, undefined);
	assert.equal(projection.trace.at(-1)?.output, "");
	assert.equal(projection.trace.at(-1)?.status, "interrupted");
});

test("reused tool IDs attach results to the nearest assistant invocation", () => {
	const projection = new Projection([
		assistant(),
		{
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "read",
			content: [{ type: "text", text: "first" }],
			isError: false,
			timestamp: 3,
		},
		assistant(),
		{
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "read",
			content: [{ type: "text", text: "second" }],
			isError: true,
			timestamp: 5,
		},
	]);
	const tools = projection.trace.filter((record) => record.kind === "tool");
	assert.equal(tools.length, 2);
	assert.equal(new Set(tools.map((record) => record.id)).size, 2);
	assert.equal(tools[0].output, "first");
	assert.equal(tools[0].status, "succeeded");
	assert.equal(tools[1].output, "second");
	assert.equal(tools[1].status, "failed");
});

test("parallel tool events remain separate and do not leak into reused IDs", () => {
	const first = assistant();
	first.content.push({ type: "toolCall", id: "call-2", name: "read", arguments: {} });
	const projection = new Projection([first]);
	for (const id of ["call-1", "call-2"])
		projection.apply({ type: "tool_execution_start", toolCallId: id, toolName: "read", args: {} });
	projection.apply({
		type: "tool_execution_update",
		toolCallId: "call-2",
		toolName: "read",
		args: {},
		partialResult: { content: [{ type: "text", text: "partial two" }] },
	});
	projection.apply({
		type: "tool_execution_end",
		toolCallId: "call-1",
		toolName: "read",
		result: { content: [{ type: "text", text: "one" }] },
		isError: false,
		durationMs: 8,
	});
	let tools = projection.trace.filter((record) => record.kind === "tool");
	assert.deepEqual(
		tools.map((record) => [record.output, record.status]),
		[
			["one", "succeeded"],
			["partial two", "running"],
		],
	);
	projection.apply({ type: "message_start", message: assistant() });
	projection.apply({ type: "message_end", message: assistant() });
	projection.apply({ type: "tool_execution_start", toolCallId: "call-1", toolName: "read", args: {} });
	projection.apply({
		type: "tool_execution_update",
		toolCallId: "call-1",
		toolName: "read",
		args: {},
		partialResult: { content: [{ type: "text", text: "next call" }] },
	});
	tools = projection.trace.filter((record) => record.kind === "tool");
	assert.equal(tools[0].output, "one");
	assert.equal(tools[0].durationMs, 8);
	assert.equal(tools[2].output, "next call");
	assert.equal(tools[2].durationMs, undefined);
});

test("settled cancellation does not claim an unrecorded tool result was cancelled", () => {
	const native = assistant();
	const projection = new Projection([native]);
	projection.apply({ type: "tool_execution_start", toolCallId: "call-1", toolName: "read", args: {} });
	projection.apply({ type: "agent_settled", aborted: true });
	assert.equal(projection.trace.at(-1)?.status, "interrupted");
	projection.reconcile([native]);
	assert.deepEqual(projection.trace, new Projection([native]).trace);
});

test("recorded tool token usage survives live reconciliation and restoration", () => {
	const native = assistant();
	const projection = new Projection([native]);
	projection.apply({
		type: "tool_execution_end",
		toolCallId: "call-1",
		toolName: "read",
		isError: false,
		result: { content: [], usage: native.usage },
	});
	assert.equal(projection.trace.at(-1)?.inputTokens, 4);
	assert.equal(projection.trace.at(-1)?.outputTokens, 5);
	const result: Message = {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "read",
		content: [],
		isError: false,
		timestamp: 3,
		usage: native.usage,
	};
	projection.reconcile([native, result]);
	assert.deepEqual(projection.trace, new Projection([native, result]).trace);
	assert.equal(projection.trace.at(-1)?.inputTokens, 4);
	projection.reconcile([assistant()]);
	assert.equal(projection.trace.at(-1)?.inputTokens, undefined);
	assert.equal(projection.trace.at(-1)?.outputTokens, undefined);
});

test("authoritative tool success clears a preceding live execution error", () => {
	const native = assistant();
	const projection = new Projection([native]);
	projection.apply({
		type: "tool_execution_end",
		toolCallId: "call-1",
		toolName: "read",
		isError: true,
		result: { content: [{ type: "text", text: "old error" }] },
	});
	assert.equal(projection.trace.at(-1)?.error, "old error");
	const result: Message = {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "read",
		content: [{ type: "text", text: "authoritative success" }],
		isError: false,
		timestamp: 3,
	};
	projection.apply({ type: "message_start", message: result });
	projection.apply({ type: "message_end", message: result });
	assert.equal(projection.trace.at(-1)?.status, "succeeded");
	assert.equal(projection.trace.at(-1)?.output, "authoritative success");
	assert.equal(projection.trace.at(-1)?.error, undefined);
	assert.equal(Object.hasOwn(projection.trace.at(-1) ?? {}, "error"), false);
	const live = projection.trace;
	projection.reconcile([native, result]);
	assert.deepEqual(projection.trace, live);
	assert.deepEqual(projection.trace, new Projection([native, result]).trace);
});
