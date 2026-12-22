// Exercise real project hosts with an isolated profile and no model calls.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startWorkspaceServer } from "../src/server.ts";
import { WorkbenchService } from "../src/service.ts";

test("workspace changes isolate tabs, reject invalid targets, reuse the original session and drain all hosts", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "switch-"));
	const agentDir = join(root, "profile"),
		cwd = join(root, "a", "work"),
		next = join(root, "b", "work");
	t.after(() => rm(root, { recursive: true, force: true }));
	for (const dir of [agentDir, cwd, next]) await mkdir(dir, { recursive: true });
	const file = join(root, "not-directory");
	await writeFile(file, "");
	const service = await WorkbenchService.create({ cwd, agentDir });
	const host = await startWorkspaceServer({ agentDir, service, port: 0 });
	t.after(host.close);
	const headers = { "sec-fetch-site": "same-origin", "content-type": "application/json" };
	const open = (url: string, path: string) =>
		fetch(`${url}/api/workspaces`, {
			method: "POST",
			headers: { ...headers, origin: url },
			body: JSON.stringify({ path }),
		});
	assert.equal((await fetch(`${host.url}/api/workspaces`)).status, 403);
	assert.equal((await fetch(`${host.url}/api/workspaces`, { method: "POST", headers, body: "{}" })).status, 403);
	for (const path of ["relative", file, join(root, "missing")]) assert.equal((await open(host.url, path)).status, 400);
	const [one, two] = await Promise.all([open(host.url, next), open(host.url, next)]);
	assert.equal(one.status, 200);
	const { url } = await one.json();
	assert.notEqual(url, host.url);
	assert.equal((await two.json()).url, url);
	const state = await (await fetch(`${url}/api/state`)).json();
	assert.equal(state.workspace.path, await realpath(next));
	assert.notEqual(state.activeSessionId, service.snapshot().activeSessionId);
	const change = await fetch(`${url}/api/studio`, {
		method: "POST",
		headers: { ...headers, origin: url },
		body: JSON.stringify({
			revision: "0",
			kind: "import",
			dataset: { name: "isolated", fields: [{ name: "issue", role: "input" }], rows: [{ issue: "ok" }] },
		}),
	});
	assert.equal(change.status, 200);
	assert.equal((await change.json()).datasets.length, 1);
	assert.equal((await service.studio.read()).datasets.length, 0);
	assert.equal((await (await open(url, cwd)).json()).url, host.url);
	const paths = await (await fetch(`${url}/api/workspaces`, { headers })).json();
	assert.deepEqual(paths.paths, [await realpath(cwd), await realpath(next)]);
	await host.close();
	await assert.rejects(fetch(`${url}/api/state`));
});
