// Exercise the profile catalog, same-origin consent and one-shot external tool execution.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { ToolOutcome } from "personal-agent/dist/control-types.js";
import { Resources } from "../src/resources.ts";
import { startServer } from "../src/server.ts";
import { WorkbenchService } from "../src/service.ts";

async function workspace(t: TestContext) {
	const cwd = await mkdtemp(join(tmpdir(), "trusted-resources-"));
	const agentDir = join(cwd, "profile");
	await mkdir(agentDir);
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const save = (resources: unknown[]) =>
		writeFile(join(agentDir, "trusted-resources.json"), JSON.stringify({ resources }));
	return { cwd, agentDir, save };
}

test("invalid declarations disable the entire catalog without loading code", async (t) => {
	const { cwd, agentDir, save } = await workspace(t);
	const valid = { id: "demo", kind: "skill", path: join(cwd, "SKILL.md") };
	for (const config of [
		[valid, valid],
		[{ ...valid, path: "../other.md" }],
		[{ ...valid, enabled: true }],
		[{ id: "demo", kind: "mcp", command: "node", args: [] }],
	]) {
		await save(config);
		const page = (await Resources.load(agentDir, cwd)).page();
		assert.ok(page.warning);
		assert.deepEqual(page.resources, []);
	}
});

test("skill expansion is explicit and pinned until disabled; malformed extensions stay inactive", async (t) => {
	const { cwd, agentDir, save } = await workspace(t);
	const path = join(cwd, "SKILL.md");
	await writeFile(path, "---\nname: example\n---\nOnly this instruction.");
	await save([
		{ kind: "skill", id: "guide", path },
		{ kind: "extension", id: "missing", path: join(cwd, "missing.cjs") },
	]);
	const store = await Resources.load(agentDir, cwd);
	assert.throws(() => store.expand("/skill:guide task"));
	const enabled = await store.toggle("guide", true, store.page().revision);
	assert.equal(enabled?.resources[0].status, "active");
	await writeFile(path, "unreviewed change");
	assert.equal(store.expand("plain"), "plain");
	assert.equal(store.expand("/skill:guide task"), "技能 guide\nOnly this instruction.\n\n用户任务\ntask");
	const failed = await store.toggle("missing", true, store.page().revision);
	assert.equal(failed?.resources[1].status, "error");
	assert.deepEqual(store.toolNames, []);
	await store.toggle("guide", false, store.page().revision);
	assert.throws(() => store.expand("/skill:guide task"));
});

test("resource changes reject missing origin, browser-supplied source and stale approvals", async (t) => {
	const { cwd, agentDir, save } = await workspace(t);
	const path = join(cwd, "guide.md");
	await writeFile(path, "Example");
	await save([{ kind: "skill", id: "guide", path }]);
	const service = await WorkbenchService.create({ cwd, agentDir });
	const host = await startServer({ service, port: 0 });
	t.after(() => host.close());
	const url = `${host.url}/api/resources`;
	const read = await fetch(url);
	assert.equal(read.headers.get("cache-control"), "no-store");
	const change = { revision: service.resourcePage().revision, enabled: true, id: "guide" };
	const submit = async (input: unknown, origin: string) => {
		const response = await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json", "sec-fetch-site": "same-origin", origin },
			body: JSON.stringify(input),
		});
		await response.text();
		return response.status;
	};
	assert.equal(await submit(change, ""), 403);
	assert.equal(await submit({ ...change, path: "x" }, host.url), 400);
	assert.equal(await submit(change, host.url), 200);
	assert.equal(await submit({ ...change, enabled: false }, host.url), 409);
	assert.equal(service.resourcePage().resources[0].enabled, true);
});

test("resource discovery never dispatches; each approved call reaches the selected process exactly once", async (t) => {
	const { cwd, agentDir, save } = await workspace(t);
	const script = fileURLToPath(new URL("./fixtures/resource-mcp.mjs", import.meta.url));
	await save([{ id: "demo", kind: "mcp", command: process.execPath, args: [script] }]);
	const catalog = await Resources.load(agentDir, cwd);
	t.after(() => catalog.close());
	assert.deepEqual(catalog.toolNames, []);
	await catalog.toggle("demo", true, catalog.page().revision);
	const actions: ToolOutcome[] = [];
	const [list, call] = catalog.tools({
		approve: async (proposal) => {
			assert.equal(proposal.kind, "external");
			assert.equal(proposal.target, "demo / echo");
			assert.match(proposal.preview, /hello/);
			return actions.length ? "approved" : "denied";
		},
		record: (outcome) => actions.push(outcome),
	});
	const ctx = {} as ExtensionToolContext;
	const input = { resource: "demo", tool: "echo", args: { value: "hello" } };
	await list.execute("list", {}, undefined, undefined, ctx);
	await assert.rejects(call.execute("denied", input, undefined, undefined, ctx), /许可/);
	await call.execute("accepted", input, undefined, undefined, ctx);
	assert.deepEqual(
		actions.map((item) => item.status),
		["denied", "passed"],
	);
	assert.equal(actions[1].output, "hello");
	await catalog.toggle("demo", false, catalog.page().revision);
	await assert.rejects(call.execute("stale", input, undefined, undefined, ctx), /未启用/);
	assert.equal(await readFile(join(cwd, "events"), "utf8"), "started\ncall\nclosed\n");
});
