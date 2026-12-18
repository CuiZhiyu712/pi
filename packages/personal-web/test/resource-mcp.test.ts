// Exercise the real Pi MCP handshake, dispatch and process lifecycle without a network service.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connectMcp } from "../src/resource-mcp.ts";

const script = fileURLToPath(new URL("./fixtures/resource-mcp.mjs", import.meta.url));
async function fixture(t: TestContext) {
	const cwd = await mkdtemp(join(tmpdir(), "mcp-test-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const events = () => readFile(join(cwd, "events"), "utf8");
	const start = async (...args: string[]) => {
		const connection = await connectMcp({ command: process.execPath, args: [script, ...args] }, cwd);
		t.after(() => connection.close());
		return connection;
	};
	return { start, events, cwd };
}

test("stdio dispatch uses only listed names, does not inherit secrets and closes once", async (t) => {
	const { start, events } = await fixture(t);
	const previous = process.env.PERSONAL_TEST_SECRET;
	process.env.PERSONAL_TEST_SECRET = "not forwarded";
	const connection = await start().finally(() => {
		if (previous === undefined) delete process.env.PERSONAL_TEST_SECRET;
		else process.env.PERSONAL_TEST_SECRET = previous;
	});
	const signal = new AbortController().signal;
	assert.equal(connection.connected, true);
	assert.deepEqual(connection.tools, [{ name: "echo", description: "", inputSchema: { type: "object" } }]);
	await assert.rejects(connection.call("unknown", {}, signal), /未知/);
	assert.equal(await connection.call("echo", { value: "hello" }, signal), "hello");
	await assert.rejects(connection.call("echo", { value: "fail" }, signal), /fail/);
	await Promise.all([connection.close(), connection.close()]);
	assert.equal(connection.connected, false);
	await assert.rejects(connection.call("echo", { value: "again" }, signal));
	assert.equal(await events(), "started\ncall\ncall\nclosed\n");
});

test("failed discovery cleans up and relative commands never launch", async (t) => {
	const { start, cwd, events } = await fixture(t);
	await assert.rejects(connectMcp({ command: "node", args: [script] }, cwd), /绝对路径/);
	await assert.rejects(start("empty"), /列表为空/);
	assert.equal(await events(), "started\nclosed\n");
});

test("stateless discovery cannot grant a client permission to replay a request", async (t) => {
	const { start, events } = await fixture(t);
	await assert.rejects(start("stateless"), /无状态/);
	assert.equal(await events(), "started\nclosed\n");
});

test("aborting an in-flight call closes its process without replay", { timeout: 15000 }, async (t) => {
	const { start, events } = await fixture(t);
	const connection = await start();
	const controller = new AbortController();
	const rejected = assert.rejects(connection.call("echo", { value: "wait" }, controller.signal));
	while (!(await events()).includes("call")) await delay(20);
	controller.abort();
	await rejected;
	assert.equal(connection.connected, false);
	assert.equal(await events(), "started\ncall\nclosed\n");
});

test("a disconnected server cannot be restarted by a subsequent call", async (t) => {
	const { start, events } = await fixture(t);
	const connection = await start();
	const signal = new AbortController().signal;
	await assert.rejects(connection.call("echo", { value: "exit" }, signal));
	assert.equal(connection.connected, false);
	await assert.rejects(connection.call("echo", { value: "again" }, signal));
	assert.equal(await events(), "started\ncall\n");
});
