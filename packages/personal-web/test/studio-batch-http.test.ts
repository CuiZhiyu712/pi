// Run a complete batch and interrupt its replay against a loopback model.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startServer } from "../src/server.ts";
import { WorkbenchService } from "../src/service.ts";
import type { AgentDraft, StudioPage } from "../src/studio/types.ts";

test(
	"batches isolate rows, require consent, persist cancellation and replay only selected failures",
	{ timeout: 30000 },
	async (t) => {
		const root = await mkdtemp(join(tmpdir(), "studio-batch-http-"));
		const cwd = join(root, "work");
		const agentDir = join(root, "profile");
		await Promise.all([mkdir(cwd), mkdir(agentDir)]);
		await writeFile(join(cwd, "AGENTS.md"), "PROJECT_PRIVATE");
		const calls: string[] = [];
		const blocked = Promise.withResolvers<void>();
		const provider = createServer(async (req, res) => {
			let body = "";
			for await (const chunk of req) body += chunk;
			calls.push(body);
			// Hold the second row on replay until the browser disconnects.
			if (calls.length === 5) {
				blocked.resolve();
				return;
			}
			const content = calls.length === 3 ? "x".repeat(200) : "LABEL_PRIVATE";
			const chunk = {
				id: "local",
				choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }],
			};
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
		});
		await new Promise<void>((done) => provider.listen(0, "127.0.0.1", done));
		const address = provider.address();
		assert.ok(address && typeof address !== "string");
		await writeFile(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					fixture: {
						baseUrl: `http://127.0.0.1:${address.port}/v1`,
						api: "openai-completions",
						apiKey: "local-only",
						models: [{ id: "batch" }],
					},
				},
			}),
		);
		const service = await WorkbenchService.create({ cwd, agentDir });
		const host = await startServer({ service, port: 0 });
		t.after(async () => {
			await host.close();
			provider.closeAllConnections();
			await new Promise<void>((done) => provider.close(() => done()));
			await rm(root, { recursive: true, force: true });
		});
		const url = `${host.url}/api/studio`;
		async function read(): Promise<StudioPage> {
			const response = await fetch(url);
			assert.equal(response.status, 200);
			return response.json();
		}
		let page = await read();
		async function post(action: Record<string, unknown>, status = 200, signal?: AbortSignal) {
			const response = await fetch(url, {
				method: "POST",
				headers: { "content-type": "application/json", origin: host.url, "sec-fetch-site": "same-origin" },
				body: JSON.stringify({ revision: page.revision, ...action }),
				signal,
			});
			const data = await response.json();
			assert.equal(response.status, status, data.error);
			if (status === 200) page = data;
		}
		const dataset = {
			name: "tickets",
			fields: [
				{ name: "title", role: "input" },
				{ name: "notes", role: "preference" },
				{ name: "answer", role: "answer" },
			],
			rows: [
				{ title: "ticket_A", notes: "NOTE_PRIVATE", answer: "LABEL_PRIVATE" },
				{ title: "ticket_B", notes: "NOTE_PRIVATE", answer: "SECOND_PRIVATE" },
				{ title: "ticket_C", notes: "NOTE_PRIVATE", answer: "THIRD_PRIVATE" },
			],
		};
		await post({ kind: "import", dataset });
		const draft: AgentDraft = {
			name: "triage",
			instructions: "classify-v1",
			model: { provider: "fixture", id: "batch" },
			tool: "none",
			inputFormat: "json",
			outputFormat: "text",
			maxOutputChars: 64,
			timeoutSeconds: 15,
			datasetId: page.datasets[0].id,
			mapping: [{ field: "title", alias: "issue" }],
		};
		await post({ kind: "save", agentId: null, draft });
		const agentId = page.agents[0].id;
		await post({ kind: "publish", agentId });
		await post({
			kind: "import",
			dataset: { ...dataset, rows: [{ title: "NEW_PRIVATE", notes: "", answer: "NEW_PRIVATE" }] },
		});
		await post({
			kind: "save",
			agentId,
			draft: { ...draft, instructions: "DRAFT_PRIVATE", datasetId: page.datasets[0].id },
		});
		await post({ kind: "publish", agentId });
		const rule = { kind: "classification", answer: "answer", key: "" };
		const evaluate = { kind: "evaluate", agentId, version: 1, rule, confirmModel: true };
		await post({ ...evaluate, confirmModel: false }, 400);
		await post({ ...evaluate, version: null }, 400);
		await post({ ...evaluate, revision: "stale" }, 409);
		await post({ ...evaluate, rule: { ...rule, answer: "title" } }, 400);
		await post({ ...evaluate, rows: [0] }, 400);
		assert.equal(calls.length, 0);
		await post(evaluate);
		assert.equal(calls.length, 3);
		for (const [index, body] of calls.entries()) {
			assert.match(body, /classify-v1/);
			assert.match(body, /issue/);
			assert.deepEqual(body.match(/ticket_[ABC]/g), [dataset.rows[index].title]);
			assert.doesNotMatch(body, /PRIVATE/);
		}
		const report = page.reports?.[0];
		assert.ok(report);
		assert.equal(report.version, 1);
		assert.deepEqual(report.rule, rule);
		assert.equal(report.summary.correct, 1);
		assert.equal(report.summary.failed, 1);
		assert.equal(report.summary.total, 3);
		assert.equal(report.items[0].score.kind, "correct");
		assert.equal(report.items[1].score.kind, "wrong");
		assert.equal(report.items[2].status, "failed");
		const controller = new AbortController();
		const pending = post(evaluate, 200, controller.signal);
		try {
			await Promise.race([blocked.promise, pending]);
			assert.equal(calls.length, 5);
			const busy = await read();
			assert.notEqual(busy.revision, page.revision);
			await post({ ...evaluate, revision: busy.revision }, 409);
			await post({ kind: "run", agentId, version: 1, row: 0, confirmModel: true, revision: busy.revision }, 409);
		} finally {
			controller.abort();
			await assert.rejects(pending, { name: "AbortError" });
		}
		const deadline = Date.now() + 5000;
		do {
			await delay(25);
			page = await read();
		} while (page.reports?.[0]?.id === report.id && Date.now() < deadline);
		const cancelled = page.reports?.[0];
		assert.ok(cancelled);
		assert.notEqual(cancelled.id, report.id);
		assert.equal(cancelled.summary.cancelled, 2);
		assert.deepEqual(
			cancelled.items.map((item) => item.status),
			["succeeded", "cancelled", "cancelled"],
		);
		assert.deepEqual(page.reports?.[1], report);
		const regression = { kind: "regression", reportId: report.id, name: "regression", rows: [1, 2] };
		await post({ ...regression, rows: [0] }, 400);
		await post({ ...regression, reportId: cancelled.id, rows: [1] }, 400);
		await post({ ...regression, rows: [1, 1] }, 400);
		await post({ ...regression, rows: [3] }, 400);
		await post(regression);
		page = await read();
		assert.equal(page.datasets.length, 3);
		assert.equal(page.datasets[0].name, "regression");
		assert.deepEqual(page.datasets[0].fields, dataset.fields);
		assert.deepEqual(page.datasets[0].rows, dataset.rows.slice(1));
		assert.deepEqual(page.datasets[2].rows, dataset.rows);
		assert.deepEqual(page.reports, [cancelled, report]);
		assert.deepEqual(page.trials, []);
		assert.deepEqual(service.snapshot().messages, []);
		assert.equal(calls.length, 5);
	},
);
