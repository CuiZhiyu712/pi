import assert from "node:assert/strict";
import { test } from "node:test";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	ExtensionToolContext,
	SessionStartEvent,
	Theme,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import brand, { renderBrandHeader } from "../src/brand.ts";

// Test boundary: these stand-ins implement only the extension hooks this module uses.
const theme = { fg: (_color: string, value: string) => value } as Theme;

test("only an explicit TUI decision approves a single command", async () => {
	let start: ExtensionHandler<SessionStartEvent> | undefined;
	let shell: ToolDefinition | undefined;
	const statuses: string[] = [];
	brand({
		registerCommand() {},
		registerTool(tool: ToolDefinition) {
			if (tool.name === "bash") shell = tool;
		},
		appendEntry(_type: string, entry: { status: string }) {
			statuses.push(entry.status);
		},
		on(event: string, handler: ExtensionHandler<SessionStartEvent>) {
			if (event === "session_start") start = handler;
		},
	} as unknown as ExtensionAPI);
	assert.ok(start);
	assert.ok(shell);
	const tool = shell;
	const execute = () =>
		tool.execute("one", { command: "printf ok" }, undefined, undefined, {} as ExtensionToolContext);
	await assert.rejects(execute(), /Approval denied/);
	const decisions = ["仅允许本次", "拒绝"];
	for (const mode of ["print", "rpc", "json", "tui"]) {
		const context = {
			mode,
			hasUI: true,
			ui: {
				setHeader() {},
				select: async (title: string, choices: string[], options: { timeout: number }) => {
					assert.equal(mode, "tui");
					assert.ok(title.includes(process.cwd()));
					assert.match(title, /非沙箱.*\nprintf ok/);
					assert.deepEqual(choices, ["拒绝", "仅允许本次"]);
					assert.equal(options.timeout, 120000);
					return decisions.shift();
				},
			},
		} as unknown as ExtensionContext;
		await start({ type: "session_start", reason: "startup" }, context);
		if (mode === "tui") {
			assert.deepEqual((await execute()).content, [{ type: "text", text: "ok" }]);
			await assert.rejects(execute(), /Approval denied/);
		}
		await assert.rejects(execute(), /Approval denied/);
	}
	assert.deepEqual(statuses, ["denied", "denied", "denied", "denied", "passed", "denied", "denied"]);
});

test("header identifies the wrapper and offers model setup while respecting terminal width", () => {
	const lines = renderBrandHeader(100, theme, undefined);
	assert.match(lines[0], /Personal Agent.*powered by Pi/);
	assert.match(lines[1], /\/login.*\/model/);
	assert.equal(renderBrandHeader(100, theme, "test-model").length, 1);
	for (const width of [0, 1, 2, 5, 12]) {
		for (const line of renderBrandHeader(width, theme, undefined)) assert.ok(visibleWidth(line) <= width);
	}
});

test("session hook customizes only the TUI header, leaving title lifecycle and footer to Pi", async () => {
	let start: ExtensionHandler<SessionStartEvent> | undefined;
	const api = {
		registerCommand() {},
		registerTool() {},
		on: (event: string, handler: ExtensionHandler<SessionStartEvent>) => {
			if (event === "session_start") start = handler;
		},
	} as unknown as ExtensionAPI;
	brand(api);
	assert.ok(start);
	await start({ type: "session_start", reason: "startup" }, { mode: "rpc" } as ExtensionContext);
	let title = "";
	let headerInstalled = false;
	const context = {
		mode: "tui",
		ui: {
			setTitle: (value: string) => {
				title = value;
			},
			setHeader: () => {
				headerInstalled = true;
			},
		},
	} as unknown as ExtensionContext;
	await start({ type: "session_start", reason: "startup" }, context);
	assert.equal(title, "");
	assert.equal(headerInstalled, true);
});
