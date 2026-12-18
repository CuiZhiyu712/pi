import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { ToolControl, ToolOutcome } from "../src/control-types.ts";
import { createControlledTools, runControlledCommand } from "../src/controlled-tools.ts";

async function fixture(t: TestContext, approve: ToolControl["approve"] = async () => "approved") {
	const parent = await mkdtemp(join(tmpdir(), "agent-tool-"));
	t.after(() => rm(parent, { recursive: true, force: true }));
	const cwd = join(parent, "workspace");
	await mkdir(cwd);
	const results: ToolOutcome[] = [];
	const control: ToolControl = { approve, record: (outcome) => results.push(outcome) };
	const tools = createControlledTools(cwd, control);
	const run = async (name: string, input: unknown, signal?: AbortSignal) => {
		const tool = tools.find((item) => item.name === name);
		assert.ok(tool);
		return tool.execute("call", input, signal, undefined, { cwd } as ExtensionToolContext);
	};
	return { cwd, parent, run, results, control };
}

test("write then edit preserves a BOM and CRLF, including in the reviewed diff and outcome", async (t) => {
	const { cwd, run, results } = await fixture(t);
	const path = "nested/a.txt";
	const content = "\ufeffone\r\ntwo\r\n";
	await run("write", { path, content });
	await run("edit", { path, edits: [{ oldText: "two", newText: "three" }] });
	assert.equal(results[0].before, undefined);
	assert.equal(results[0].proposal.target, path);
	assert.equal(results[1].before, content);
	assert.equal(results[1].after, content.replace("two", "three"));
	assert.match(results[1].proposal.preview, /- "two\\r\\n"\n\+ "three\\r\\n"/);
	assert.equal(await readFile(join(cwd, path), "utf8"), results[1].after);
	assert.match(JSON.stringify((await run("read", { path })).content), /three/);
});

test("denial, expiry and cancellation never create files or run commands", async (t) => {
	for (const status of ["denied", "expired", "cancelled"] as const) {
		const { cwd, run, results } = await fixture(t, async () => status);
		await assert.rejects(run("write", { path: "x/a", content: "data" }));
		await assert.rejects(run("bash", { command: "echo hi > b" }));
		assert.equal(existsSync(join(cwd, "x")), false);
		assert.equal(existsSync(join(cwd, "b")), false);
		assert.deepEqual(
			results.map((r) => r.status),
			[status, status],
		);
	}
});

test("approval cannot authorize an intervening edit or a swapped parent", async (t) => {
	const { parent, cwd, run, results } = await fixture(t, async (proposal) => {
		if (proposal.target === "a") await writeFile(join(cwd, "a"), "user");
		else await symlink(parent, join(cwd, "sub"), "junction");
		return "approved";
	});
	await writeFile(join(cwd, "a"), "original");
	await assert.rejects(run("write", { path: "a", content: "agent" }), /changed/);
	assert.equal(results[0].status, "expired");
	assert.equal(await readFile(join(cwd, "a"), "utf8"), "user");
	await assert.rejects(run("write", { path: "sub/new", content: "agent" }), /forbidden/);
	assert.equal(existsSync(join(parent, "new")), false);
});

test("paths outside the root, junctions and hard links are blocked before approval and reads", async (t) => {
	const { parent, cwd, run } = await fixture(t, async () => assert.fail("unexpected approval"));
	await writeFile(join(parent, "private"), "secret");
	await link(join(parent, "private"), join(cwd, "linked"));
	await symlink(parent, join(cwd, "sub"), "junction");
	for (const path of ["../private", "linked", "sub/private"]) {
		for (const name of ["read", "ls", "grep", "find", "write", "edit"])
			await assert.rejects(run(name, { path, content: "agent", pattern: "secret" }), /Unsafe|forbidden/);
	}
	await assert.rejects(run("grep", { pattern: "secret" }), /Hard link/);
	assert.equal(await readFile(join(parent, "private"), "utf8"), "secret");
});

test("commands retain raw input, exit status and bounded output", async (t) => {
	const { cwd, control, run, results } = await fixture(t);
	const raw = "printf '%15000s' X";
	await runControlledCommand(cwd, raw, "check", control, new AbortController().signal);
	assert.equal(results[0].proposal.target, raw);
	assert.equal(results[0].status, "passed");
	assert.equal(results[0].exitCode, 0);
	assert.ok(Buffer.byteLength(results[0].output) <= 12288);
	assert.match(results[0].output, /truncated/);
	await assert.rejects(run("bash", { command: "echo wrong; exit 7" }), /wrong/);
	assert.equal(results[1].exitCode, 7);
	assert.equal(results[1].status, "failed");
	await assert.rejects(run("bash", { command: "sleep 3", timeout: 0.1 }));
	assert.equal(results[2].status, "timeout");
});

test("approval cannot revive a cancelled request or approve a truncated preview", async (t) => {
	const controller = new AbortController();
	const { cwd, run, results } = await fixture(t, async () => {
		controller.abort();
		return "approved";
	});
	await assert.rejects(run("write", { path: "new", content: "x".repeat(65536) }), /Preview/);
	assert.equal(controller.signal.aborted, false);
	await assert.rejects(run("write", { path: "new", content: "x" }, controller.signal));
	assert.equal(results[1].status, "cancelled");
	assert.equal(existsSync(join(cwd, "new")), false);
});
