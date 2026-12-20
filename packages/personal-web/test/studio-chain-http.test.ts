// Exercise approval, retry and finalization against one recording provider.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startServer } from "../src/server.ts";
import { WorkbenchService } from "../src/service.ts";
import { StudioStore } from "../src/studio/store.ts";
import type { AgentDraft, StudioPage } from "../src/studio/types.ts";

test(
	"chain retry and repeated approvals never replay completed steps or expose held-out fields",
	{ timeout: 30000 },
	async (t) => {
		const root = await mkdtemp(join(tmpdir(), "studio-chain-http-"));
		const cwd = join(root, "work");
		const agentDir = join(root, "profile");
		await Promise.all([mkdir(cwd), mkdir(agentDir)]);
		await writeFile(join(cwd, "AGENTS.md"), "PROJECT_PRIVATE");
		const calls: string[] = [];

		const provider = createServer(async (req, res) => {
			let body = "";
			for await (const chunk of req) body += chunk;
			calls.push(body);
			const content =
				calls.length === 2 ? "x".repeat(200) : calls.length === 1 ? "previous prediction" : "LABEL_PRIVATE";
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
		async function post(action: Record<string, unknown>, status = 200) {
			const response = await fetch(url, {
				method: "POST",
				headers: { "content-type": "application/json", origin: host.url, "sec-fetch-site": "same-origin" },
				body: JSON.stringify({ revision: page.revision, ...action }),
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

		const step = { agentId, version: 1, confirmAfter: true, previousAlias: "", onFailure: "pause" };
		const spec = {
			name: "Triage",
			steps: [step, { ...step, previousAlias: "issue" }],
			rule: { kind: "classification", answer: "answer", key: "" },
		};
		await post({ kind: "chain-publish", spec: { ...spec, steps: [{ ...step, previousAlias: "issue" }] } }, 400);
		await post({ kind: "chain-publish", spec });
		const chainId = page.chains?.[0].id;
		const start = { kind: "chain-start", chainId, row: 0, singleStep: false, confirmModel: true };
		await post({ ...start, confirmModel: false }, 400);
		await post({ ...start, row: 99 }, 400);
		await post({ ...start, fields: ["answer"] }, 400);
		assert.equal(calls.length, 0);
		await post(start);
		const current = () => page.chainRuns?.[0];
		assert.equal(current()?.status, "waiting");
		assert.equal(current()?.result, undefined);
		const resume = {
			kind: "chain-resume",
			runId: current()?.id,
			singleStep: false,
			confirmModel: true,
			approve: true,
		};
		await post({ ...resume, approve: false }, 409);
		await post({ ...resume, confirmModel: false }, 400);
		assert.equal(calls.length, 1);
		await post(resume);
		assert.equal(current()?.status, "retry");
		assert.deepEqual(current()?.approvals, [0]);
		await post(resume, 409);
		await post({ ...resume, approve: false });
		assert.equal(current()?.status, "waiting");
		assert.equal(current()?.next, 2);
		assert.equal(current()?.result, undefined);
		assert.deepEqual(
			current()?.attempts.map((a) => a.step),
			[0, 1, 1],
		);
		assert.equal(calls.length, 3);
		assert.match(calls[0], /ticket_A/);
		for (const body of calls.slice(1)) {
			assert.match(body, /previous prediction/);
			assert.doesNotMatch(body, /ticket_A/);
		}
		for (const body of calls) assert.doesNotMatch(body, /PRIVATE|ticket_B/);
		const before = page.revision;
		await post({ ...resume, confirmModel: false });
		assert.equal(current()?.result, "LABEL_PRIVATE");
		assert.equal(current()?.score?.kind, "correct");
		assert.deepEqual(current()?.approvals, [0, 1]);
		await post({ ...resume, revision: before }, 409);
		await post(resume, 409);
		await post({ kind: "chain-cancel", runId: resume.runId }, 409);
		assert.equal(calls.length, 3);

		await post({ kind: "chain-publish", spec: { ...spec, steps: [{ ...step, confirmAfter: false }, step] } });
		assert.equal(page.chains?.[0].version, 2);
		await post({ ...start, chainId: page.chains?.[0].id, singleStep: true });
		assert.equal(current()?.status, "paused");
		await post({ kind: "chain-cancel", runId: current()?.id });
		assert.equal(current()?.status, "cancelled");
		await post({ ...resume, runId: current()?.id, approve: false }, 409);
		assert.equal(calls.length, 4);
		assert.deepEqual((await read()).chainRuns, page.chainRuns);
		assert.equal(page.chainRuns?.[1].chainId, chainId);

		// A process died after reserving the model call, before its response was persisted.
		assert.ok(chainId);
		const runId = randomUUID();
		await new StudioStore(agentDir, cwd).saveChainRun(page.revision, {
			id: runId,
			chainId,
			row: 0,
			startedAt: Date.now(),
			next: 0,
			status: "running",
			attempts: [],
			approvals: [],
		});
		page = await read();
		await post({ ...resume, runId, approve: false }, 409);
		await post({ ...resume, runId }, 409);
		await post({ kind: "chain-cancel", runId });
		assert.equal(current()?.status, "cancelled");
		assert.equal(calls.length, 4);
		const java = `${url}/deerflow`;
		assert.equal((await fetch(java)).status, 403);
		const headers = { "sec-fetch-site": "same-origin" };
		assert.equal((await fetch(java, { method: "POST", headers })).status, 405);
		assert.equal((await fetch(`${java}?id=a&id=b`, { headers })).status, 400);
		assert.equal((await fetch(`${java}?id=..`, { headers })).status, 400);

		const batchStart = { kind: "chain-batch-start", chainId: page.chains?.[0].id, confirmModel: true };
		await post({ ...batchStart, confirmModel: false }, 400);
		await post(batchStart);
		const samples = () => page.chainBatches?.[0].runs;
		assert.equal(samples()?.length, 1);
		assert.equal(samples()?.[0].status, "waiting");
		assert.equal(samples()?.[0].score, undefined);
		const batchId = page.chainBatches?.[0].id;
		const review = { kind: "chain-regression", batchId, rows: [0], name: "review" };
		await post(review, 400);
		const next = { kind: "chain-batch-resume", batchId, approve: true, confirmModel: true };
		const stale = page.revision;
		await post({ ...next, approve: false }, 409);
		await post({ ...next, confirmModel: false }, 400);
		await post(next);
		await post({ ...next, revision: stale }, 409);
		assert.equal(samples()?.[0].score?.kind, "correct");
		assert.equal(samples()?.[1].status, "waiting");
		assert.equal(calls.length, 8);
		await post({ kind: "chain-batch-cancel", batchId });
		await post({ ...review, rows: [1] }, 400);
		await post(next, 409);
		assert.deepEqual(
			samples()?.map((r) => r.status),
			["succeeded", "cancelled"],
		);
		assert.equal(calls.length, 8);

		await post({ kind: "chain-publish", spec: { ...spec, steps: [{ ...step, confirmAfter: false }] } });
		await post({ ...batchStart, chainId: page.chains?.[0].id });
		assert.deepEqual(
			samples()?.map((r) => r.score?.kind),
			["correct", "wrong", "wrong"],
		);
		assert.equal(calls.length, 11);
		assert.deepEqual((await read()).chainBatches, page.chainBatches);
		const save = { ...review, batchId: page.chainBatches?.[0].id, rows: [2, 1] };
		for (const rows of [[], [0], [1, 1], [1, 3], [-1], [1.1]]) await post({ ...save, rows }, 400);
		await post({ ...save, batchId: randomUUID() }, 400);
		await post({ ...save, fields: dataset.fields }, 400);
		await post({ ...save, name: " " }, 400);
		const oldRevision = page.revision;
		await post(save);
		await post({ ...save, revision: oldRevision }, 409);
		assert.deepEqual(page.datasets[0].rows, dataset.rows.slice(1));
		assert.deepEqual(page.datasets[0].fields, dataset.fields);
		await post({ ...save, rows: [2] });
		assert.equal(page.datasets[0].version, 2);
		assert.deepEqual(page.datasets[0].rows, [dataset.rows[2]]);
		assert.deepEqual((await read()).datasets[1].rows, dataset.rows.slice(1));
		const rebind = { kind: "chain-rebind", chainId, datasetId: page.datasets[0].id };
		await post({ ...rebind, datasetId: draft.datasetId }, 400);
		await post({ ...rebind, chainId: randomUUID() }, 400);
		await post({ ...rebind, steps: [] }, 400);
		await post({
			kind: "import",
			dataset: {
				...dataset,
				fields: dataset.fields.map((field) => (field.name === "title" ? { ...field, role: "answer" } : field)),
			},
		});
		await post({ ...rebind, datasetId: page.datasets[0].id }, 400);
		const previous = page;
		await post(rebind);
		await post({ ...rebind, revision: previous.revision }, 409);
		assert.equal(page.agents[0].activeVersion, 1);
		assert.deepEqual(page.agents[0].draft, draft);
		assert.deepEqual(page.agents[0].versions[0], previous.agents[0].versions[0]);
		assert.deepEqual(page.agents[0].versions[1].config, { ...draft, datasetId: rebind.datasetId });
		assert.equal(page.agents[0].versions.length, 2);
		assert.deepEqual(
			page.chains?.[0].steps,
			spec.steps.map((item) => ({ ...item, version: 2 })),
		);
		assert.deepEqual(page.chains?.slice(1), previous.chains);
		assert.deepEqual(page.chainBatches, previous.chainBatches);
		await post(rebind);
		assert.equal(page.agents[0].versions.length, 2);
		await post({ ...batchStart, chainId: page.chains?.[0].id, confirmModel: false }, 400);
		assert.equal(calls.length, 11);
		for (const body of calls) assert.doesNotMatch(body, /PRIVATE/);
	},
);
