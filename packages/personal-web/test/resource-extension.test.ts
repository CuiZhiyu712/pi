// Use isolated CommonJS modules to exercise the same registration boundary as the Web host.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { connectExtension } from "../src/resource-extension.ts";

async function fixture(t: TestContext, registration: string) {
	const cwd = await mkdtemp(join(tmpdir(), "pi-extension-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const path = join(cwd, "sample.cjs");
	const body = `
		const fs = require("node:fs");
		const mark = s => fs.appendFileSync(__dirname + "/events", s);
		module.exports = pi => {
			pi.on("session_shutdown", (event, ctx) => mark(event.type + "-" + event.reason));
			const tool = {
				name: "example",
				description: "fixture",
				parameters: { type: "object", properties: { n: {type: "integer"} }, required: ["n"] },
				async execute(id, args, signal, update, ctx) {
					mark("call");
					return { content: [{ type: "text", text: ctx.cwd }, { type: "text", text: String(args.n) }] };
				},
			};
			${registration}
		};
	`;
	await writeFile(path, body);
	return { path, cwd, events: () => readFile(join(cwd, "events"), "utf8") };
}

test("strict schema, cancellation, cleanup, unloading and re-enabling", async (t) => {
	const { path, cwd, events } = await fixture(t, "pi.registerTool(tool)");
	const connection = await connectExtension(path, cwd);
	const { signal } = new AbortController();
	assert.equal(connection.tools[0].name, "example");
	await assert.rejects(connection.call("missing", {}, signal), /不可用/);
	await assert.rejects(connection.call("example", { n: "1" }, signal), /参数/);
	await assert.rejects(connection.call("example", { n: 1 }, AbortSignal.abort()), /abort/i);
	assert.equal(await connection.call("example", { n: 1 }, signal), `${cwd}\n1`);
	await Promise.all([connection.close(), connection.close()]);
	assert.equal(await events(), "callsession_shutdown-reload");
	await assert.rejects(connection.call("example", { n: 1 }, signal), /不可用/);
	await writeFile(path, "module.exports = () => {}");
	await assert.rejects(connectExtension(path, cwd), /未注册/);
});

test("nested calls cannot reach host tools or session state", async (t) => {
	const { path, cwd } = await fixture(
		t,
		`
		if (pi.exec || pi.getTools) throw Error("unexpected host access");
		pi.registerTool({...tool, execute(id, args, signal, update, ctx) {
			if (ctx.tools.length || ctx.sessionManager) throw Error("session access");
			return ctx.executeTool("bash", {});
		}});
	`,
	);
	const connection = await connectExtension(path, cwd);
	try {
		await assert.rejects(connection.call("example", { n: 1 }, new AbortController().signal), /嵌套/);
	} finally {
		await connection.close();
	}
});

test("failed registration releases resources, including when a shutdown hook fails", async (t) => {
	const { path, cwd, events } = await fixture(
		t,
		`
		pi.on("session_shutdown", async () => { throw Error("failed cleanup") });
		pi.registerTool(tool);
		pi.registerTool(tool);
	`,
	);
	await assert.rejects(connectExtension(path, cwd), /清理失败/);
	assert.equal(await events(), "session_shutdown-reload");
});

test("close cancels active tools", async (t) => {
	const { path, cwd } = await fixture(
		t,
		`
		pi.registerTool({...tool, execute(id, args, signal) {
			return new Promise(resolve => signal.addEventListener("abort", () => resolve({content:[{type:"text",text:"late"}]})));
		}});
	`,
	);
	const connection = await connectExtension(path, cwd);
	const pending = assert.rejects(connection.call("example", { n: 1 }, new AbortController().signal), /abort/i);
	await connection.close();
	await pending;
});
