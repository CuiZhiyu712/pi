// Verify history against local Pi sessions, a loopback model and real controlled tools.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { HistoryStore } from "../src/history-store.ts";
import type { HistoryRun } from "../src/history-types.ts";
import { startServer } from "../src/server.ts";
import { WorkbenchService } from "../src/service.ts";

async function fixture(t: TestContext) {
	const root = await mkdtemp(join(tmpdir(), "pi-history-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await Promise.all([mkdir(agentDir), mkdir(cwd)]);
	t.after(() => rm(root, { recursive: true, force: true }));
	return { agentDir, cwd };
}

test("stable cursor, session and branch filtering, damaged files and redaction", async (t) => {
	const { agentDir, cwd } = await fixture(t);
	await writeFile(
		join(agentDir, "models.json"),
		JSON.stringify({ providers: { test: { apiKey: "hidden-credential" } } }),
	);
	const store = new HistoryStore(agentDir, cwd);
	const runs: HistoryRun[] = [];
	for (let i = 0; i < 13; i++) {
		const run: HistoryRun = {
			sessionId: "first",
			runId: randomUUID(),
			kind: "controlled",
			status: "interrupted",
			startedAt: 1700000000000 + i,
			steps: [],
			leafId: i === 12 ? "other" : "branch",
			error: "hidden-credential and Bearer secret",
		};
		runs.push(run);
		await store.save(run);
	}
	const branch = new Set(["branch"]);
	const page = await store.page("first", branch);
	assert.equal(page.runs.length, 10);
	assert.equal(page.next, runs[2].runId);
	assert.equal(page.runs[0].error, "[redacted] and Bearer [redacted]");
	assert.deepEqual(
		(await store.page("first", branch, page.next)).runs.map((run) => run.runId),
		[runs[1].runId, runs[0].runId],
	);
	assert.deepEqual((await store.page("second", branch)).runs, []);
	assert.deepEqual((await new HistoryStore(agentDir, join(cwd, "other")).page("first", branch)).runs, []);
	const history = join(agentDir, "history");
	const scope = join(history, (await readdir(history))[0]);
	await writeFile(join(scope, (await readdir(scope)).sort()[0]), '{"version":1,"run":{}}');
	const remainder = await store.page("first", branch, page.next);
	assert.ok(remainder.warning);
	assert.deepEqual(
		remainder.runs.map((run) => run.runId),
		[runs[1].runId],
	);
});

test(
	"restarting a controlled conversation restores evidence and never replays tool calls",
	{ timeout: 30000 },
	async (t) => {
		const options = await fixture(t);
		let requests = 0;
		const provider = createServer(async (request, response) => {
			for await (const _chunk of request) {
			}
			requests++;
			const write = requests === 2 || requests === 4;
			const delta = write
				? {
						tool_calls: [
							{
								index: 0,
								id: requests === 2 ? "write-call" : "full-call",
								type: "function",
								function: {
									name: "write",
									arguments: JSON.stringify({
										path: requests === 2 ? "new.txt" : "full.txt",
										content: "written",
									}),
								},
							},
						],
					}
				: { content: "done" };
			const chunk = JSON.stringify({
				id: "local",
				choices: [
					{
						index: 0,
						delta: { role: "assistant", ...delta },
						finish_reason: write ? "tool_calls" : "stop",
					},
				],
				usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
			});
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(`data: ${chunk}\n\ndata: [DONE]\n\n`);
		});
		await new Promise<void>((done) => provider.listen(0, "127.0.0.1", done));
		t.after(() => {
			provider.closeAllConnections();
			provider.close();
		});
		const address = provider.address();
		assert.ok(address && typeof address !== "string");
		await writeFile(
			join(options.agentDir, "models.json"),
			JSON.stringify({
				providers: {
					fixture: {
						baseUrl: `http://127.0.0.1:${address.port}/v1`,
						api: "openai-completions",
						apiKey: "fake-only",
						models: [{ id: "test" }],
					},
				},
			}),
		);
		await writeFile(
			join(options.agentDir, "settings.json"),
			JSON.stringify({ defaultProvider: "fixture", defaultModel: "test" }),
		);
		let service = await WorkbenchService.create(options);
		let close = () => service.dispose();
		t.after(() => close());
		function settle() {
			return new Promise<void>((resolve) => {
				const inspect = () => {
					const { approval, isStreaming } = service.snapshot();
					if (approval) service.decide(approval.id, "approved");
					if (!isStreaming) {
						unsubscribe();
						resolve();
					}
				};
				const unsubscribe = service.subscribe(inspect);
				inspect();
			});
		}
		service.prompt("first");
		await settle();
		const firstLeaf = service.snapshot().branch.leafId;
		assert.ok(firstLeaf);
		service.prompt("write", "controlled");
		await new Promise<void>((resolve) => {
			const unsubscribe = service.subscribe(() => {
				if (!service.snapshot().approval && service.snapshot().isStreaming) return;
				unsubscribe();
				resolve();
			});
		});
		const snapshot = service.snapshot();
		const interrupted = await new HistoryStore(options.agentDir, options.cwd).page(
			snapshot.activeSessionId,
			new Set(snapshot.branch.entries.map((entry) => entry.id)),
		);
		assert.equal(interrupted.runs[0].status, "interrupted");
		assert.equal(interrupted.runs[0].steps.at(-1)?.toolCallId, "write-call");
		assert.equal(interrupted.runs[0].steps.at(-1)?.decision, undefined);
		await assert.rejects(service.history(), /already running/);
		await settle();
		const project = await service.projects.save({
			...(await service.projects.read()),
			checks: ['node -e "process.exit(7)"'],
		});
		await service.runChecks(project.revision);
		await settle();
		assert.equal(requests, 3);
		await service.dispose();
		service = await WorkbenchService.create(options);
		const { runs } = await service.history();
		assert.equal(runs.length, 3);
		assert.equal(runs[0].status, "failed");
		assert.equal(runs[0].steps[0].decision, "approved");
		assert.ok(runs[0].steps[0].durationMs);
		assert.equal(runs[0].delivery?.checks[0].exitCode, 7);
		assert.equal(service.snapshot().delivery?.runId, runs[0].runId);
		assert.equal(service.snapshot().previousDelivery?.files[0].preview, "written");
		const step = runs[1].steps.find((step) => step.toolCallId === "write-call");
		assert.equal(step?.decision, "approved");
		assert.equal(step?.status, "succeeded");
		assert.notEqual(step?.durationMs, undefined);
		assert.equal(runs[2].steps[0].usageSource, "assistant");
		assert.equal(runs[2].steps[0].inputTokens, 12);
		await service.branch(firstLeaf);
		assert.equal((await service.history()).runs.length, 1);
		assert.equal(service.snapshot().delivery, undefined);
		assert.equal(service.snapshot().previousDelivery, undefined);
		await service.fork(firstLeaf);
		assert.deepEqual((await service.history()).runs, []);
		assert.equal(requests, 3);
		assert.equal(await readFile(join(options.cwd, "new.txt"), "utf8"), "written");
		const host = await startServer({ service, port: 0 });
		close = host.close;
		const current = service.snapshot();
		const grant = {
			message: "write",
			access: "full",
			epoch: current.epoch,
			sessionId: current.activeSessionId,
			leafId: current.branch.leafId,
		};
		const send = (body: object, origin: string) =>
			fetch(`${host.url}/api/prompt`, {
				method: "POST",
				headers: { "content-type": "application/json", origin, "sec-fetch-site": "same-origin" },
				body: JSON.stringify(body),
			});
		assert.equal((await send(grant, "https://example.org")).status, 403);
		assert.equal((await send({ ...grant, epoch: "stale" }, host.url)).status, 409);
		let dialogs = 0;
		const stop = service.subscribe(() => {
			if (service.snapshot().approval) dialogs++;
		});
		assert.equal((await send(grant, host.url)).status, 200);
		await settle();
		stop();
		assert.equal(dialogs, 0);
		assert.equal(await readFile(join(options.cwd, "full.txt"), "utf8"), "written");
		const full = (await service.history()).runs[0];
		assert.equal(full.kind, "full");
		assert.equal(full.delivery?.actions[0]?.status, "passed");
		assert.equal(service.snapshot().workspace.readOnly, true);
		assert.equal((await send(grant, host.url)).status, 409);
	},
);

test("junctions cannot redirect writes and missing native sessions warn after standalone checks", async (t) => {
	const options = await fixture(t);
	const service = await WorkbenchService.create(options);
	t.after(() => service.dispose());
	const project = await service.projects.save({ ...(await service.projects.read()), checks: ["node -v"] });
	await service.runChecks(project.revision);
	await service.abort();
	assert.match(service.snapshot().historyWarning ?? "", /空会话/);
	const history = join(options.agentDir, "history");
	await rm(history, { recursive: true, force: true });
	await symlink(options.cwd, history, "junction");
	await service.runChecks(project.revision);
	await service.abort();
	assert.match(service.snapshot().historyWarning ?? "", /未能完整保存/);
	assert.equal(service.snapshot().run.kind, "cancelled");
	assert.deepEqual(await readdir(options.cwd), []);
});
