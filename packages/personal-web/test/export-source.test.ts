import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import {
	buildExportPreview,
	captureNativeEntries,
	type ExportSource,
	redactExportSource,
} from "../src/platforms/export-source.ts";

function source(): ExportSource {
	return {
		sessionId: "session-a",
		leafId: "entry-user",
		run: { kind: "succeeded", id: "run-a" },
		projectionVersion: 4,
		entries: [
			{
				id: "entry-user",
				parentId: null,
				type: "message",
				timestamp: "2026-12-01T00:00:00Z",
				message: { role: "user", text: "hello" },
			},
		],
		trace: [
			{
				id: "entry-user",
				kind: "user",
				name: "User",
				turn: 1,
				step: 1,
				status: "succeeded",
				input: "hello",
				output: "",
			},
		],
	};
}

test("configured secrets inside escaped JSON strings and generic credential key fields are redacted", () => {
	const input = source();
	const configured = 'opaque-"quoted"-credential';
	input.entries = [
		{
			...input.entries[0],
			message: { role: "user", text: JSON.stringify({ key: "unconfigured-key-value", note: configured }) },
		},
	];
	input.run = { kind: "failed", id: "run", error: `request failed ${configured}` };
	input.trace[0].output = configured;
	const preview = buildExportPreview(redactExportSource(input, [configured]));
	assert.deepEqual(JSON.parse(preview.payload.entries[0].message.text), { key: "[redacted]", note: "[redacted]" });
	assert.equal(preview.payload.trace[0].output, "[redacted]");
	assert.doesNotMatch(JSON.stringify(preview.payload.origin.run), /quoted/);
});

test("preview content addressing preserves native origins and changes with content or source", () => {
	const original = source();
	const preview = buildExportPreview(original);
	assert.equal(preview.payload.schemaVersion, 1);
	assert.deepEqual(preview.payload.origin, {
		sessionId: "session-a",
		leafId: "entry-user",
		run: original.run,
		projectionVersion: 4,
	});
	assert.equal(preview.payload.entries[0].id, "entry-user");
	assert.equal(preview.payload.trace[0].entryId, "entry-user");
	assert.equal(preview.exportId, createHash("sha256").update(JSON.stringify(preview.payload)).digest("hex"));
	assert.equal(buildExportPreview(source()).exportId, preview.exportId);
	assert.notEqual(buildExportPreview({ ...source(), sessionId: "session-b" }).exportId, preview.exportId);
	assert.notEqual(buildExportPreview({ ...source(), leafId: null }).exportId, preview.exportId);
	assert.notEqual(
		buildExportPreview({ ...source(), run: { kind: "succeeded", id: "run-b" } }).exportId,
		preview.exportId,
	);
	assert.notEqual(buildExportPreview({ ...source(), projectionVersion: 5 }).exportId, preview.exportId);
	const changed = source();
	changed.trace[0].output = "changed";
	assert.notEqual(buildExportPreview(changed).exportId, preview.exportId);
	assert.equal(preview.payload.trace[0].durationMs, undefined);
	assert.equal(preview.payload.trace[0].inputTokens, undefined);
});

test("preview redacts nested credential fields, text credentials and configured environment secrets", () => {
	process.env.PERSONAL_EXPORT_TEST_SECRET = "configured-value-to-hide";
	try {
		const input = source();
		input.trace[0].input = JSON.stringify({
			nested: { Authorization: "Basic abc", api_key: "abc", token: "def", password: "xyz" },
			safe: "kept",
		});
		input.trace[0].output =
			'sk-private-example Bearer bearer-secret configured-value-to-hide {"password":"quoted-secret"}';
		input.entries = [
			{
				...input.entries[0],
				message: { role: "user", text: 'Authorization: Basic abc\napi_key=bare-secret\n{"token":"quoted-token"}' },
			},
		];
		const preview = buildExportPreview(input);
		const encoded = JSON.stringify(preview.payload);
		for (const secret of [
			"Basic abc",
			"bare-secret",
			"quoted-token",
			"sk-private-example",
			"bearer-secret",
			"configured-value-to-hide",
			"quoted-secret",
			'"abc"',
			'"def"',
			'"xyz"',
		])
			assert.ok(!encoded.includes(secret), secret);
		assert.match(encoded, /kept/);
		assert.match(encoded, /redacted/);
		assert.match(input.trace[0].output, /sk-private-example/, "source remains unchanged");
	} finally {
		delete process.env.PERSONAL_EXPORT_TEST_SECRET;
	}
});

test("JSON credential fields redact arbitrary JSON values rather than only quoted strings", () => {
	const input = source();
	input.trace[0].input = JSON.stringify({
		Authorization: { Basic: "object-secret" },
		token: 12345678,
		api_key: ["array-secret"],
		password: null,
		safe: { value: "retained" },
	});
	const redacted = JSON.parse(buildExportPreview(input).payload.trace[0].input) as Record<string, unknown>;
	for (const field of ["Authorization", "token", "api_key", "password"]) assert.equal(redacted[field], "[redacted]");
	assert.deepEqual(redacted.safe, { value: "retained" });
});

test("native capture maps tools to stable owners and recorded results without SDK metadata", () => {
	const usage = {
		input: 4,
		output: 5,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 9,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const messages: SessionMessageEntry["message"][] = [
		{ role: "user", content: "question", timestamp: 1 },
		Object.assign(
			{
				role: "assistant" as const,
				api: "openai-completions" as const,
				provider: "faux",
				model: "faux",
				timestamp: 2,
				stopReason: "toolUse" as const,
				usage,
				content: [
					{
						type: "toolCall" as const,
						id: "call",
						name: "read",
						arguments: { path: "README.md", api_key: "hidden-tool-key" },
					},
				],
			},
			{ headers: { Authorization: "hidden-model-header" }, providerConfig: "hidden-sdk-config" },
		),
		{
			role: "toolResult",
			toolCallId: "call",
			toolName: "read",
			content: [{ type: "text", text: "file contents" }],
			isError: false,
			timestamp: 3,
			durationMs: 12,
			usage,
		},
	];
	const native: SessionMessageEntry[] = messages.map((message, index) => ({
		type: "message",
		id: `entry-${index}`,
		parentId: index === 0 ? null : `entry-${index - 1}`,
		timestamp: `2026-12-01T00:00:0${index}Z`,
		message,
	}));
	const captured = captureNativeEntries(native);
	const preview = buildExportPreview({ ...source(), ...captured });
	assert.equal(preview.payload.entries[2].message.text, "file contents");
	const tool = preview.payload.trace.find((record) => record.kind === "tool");
	assert.ok(tool);
	assert.equal(tool.id, "entry-1:tool:call");
	assert.equal(tool.entryId, "entry-1");
	assert.equal(tool.toolCallId, "call");
	assert.equal(tool.resultEntryId, "entry-2");
	assert.equal(tool.durationMs, 12);
	assert.equal(tool.inputTokens, 4);
	assert.equal(tool.outputTokens, 5);
	assert.equal(tool.status, "succeeded");
	assert.equal(tool.output, "file contents");
	assert.doesNotMatch(
		JSON.stringify(preview.payload),
		/hidden-tool-key|hidden-model-header|hidden-sdk-config|message:0/,
	);
});

test("reused tool call IDs belong to their nearest assistant and orphan results preserve content only", () => {
	const message: Extract<SessionMessageEntry["message"], { role: "assistant" }> = {
		role: "assistant",
		api: "openai-completions",
		provider: "faux",
		model: "faux",
		timestamp: 1,
		stopReason: "toolUse",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		content: [{ type: "toolCall", id: "reused", name: "read", arguments: {} }],
	};
	const result: Extract<SessionMessageEntry["message"], { role: "toolResult" }> = {
		role: "toolResult",
		toolCallId: "reused",
		toolName: "read",
		content: [{ type: "text", text: "first" }],
		timestamp: 2,
		isError: false,
	};
	const messages: SessionMessageEntry["message"][] = [
		message,
		result,
		message,
		{ ...result, content: [{ type: "text", text: "second" }], isError: true },
		message,
		{ ...message, content: [] },
		{ ...result, content: [{ type: "text", text: "orphan" }], durationMs: 17, usage: message.usage },
	];
	const native: SessionMessageEntry[] = messages.map((entry, index) => ({
		type: "message",
		id: `native-${index}`,
		parentId: index === 0 ? null : `native-${index - 1}`,
		timestamp: "2026-12-01T00:00:00Z",
		message: entry,
	}));
	const preview = buildExportPreview({ ...source(), ...captureNativeEntries(native) });
	const tools = preview.payload.trace.filter((record) => record.kind === "tool");
	assert.deepEqual(
		tools.map((record) => [record.entryId, record.resultEntryId, record.output, record.status]),
		[
			["native-0", "native-1", "first", "succeeded"],
			["native-2", "native-3", "second", "failed"],
			["native-4", undefined, "", "interrupted"],
		],
	);
	assert.equal(preview.payload.entries.at(-1)?.message.text, "orphan");
	assert.equal(preview.payload.entries.at(-1)?.durationMs, 17);
	assert.equal(preview.payload.entries.at(-1)?.inputTokens, 1);
	assert.ok(
		tools.every(
			(record) =>
				record.durationMs === undefined && record.inputTokens === undefined && record.outputTokens === undefined,
		),
	);
});
