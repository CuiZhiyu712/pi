// Exercise published input isolation through the loopback workbench and a recording provider.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startServer } from "../src/server.ts";
import { WorkbenchService } from "../src/service.ts";
import type { AgentDraft, StudioPage } from "../src/studio/types.ts";

test(
	"published trials pin input, require consent, reject overlapping calls and never send scoring answers",
	{ timeout: 30000 },
	async (t) => {
		const root = await mkdtemp(join(tmpdir(), "studio-http-"));
		const cwd = join(root, "work");
		const agentDir = join(root, "profile");
		await Promise.all([mkdir(cwd), mkdir(agentDir)]);
		const calls: string[] = [];
		const received = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const provider = createServer(async (req, res) => {
			let body = "";
			for await (const chunk of req) body += chunk;
			calls.push(body);
			received.resolve();
			await release.promise;
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(
				'data: {"id":"local","choices":[{"index":0,"delta":{"role":"assistant","content":"P1"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
			);
		});
		await new Promise<void>((done) => provider.listen(0, "127.0.0.1", done));
		const address = provider.address();
		assert.ok(address && typeof address !== "string");
		await writeFile(join(cwd, "AGENTS.md"), "PROJECT_PRIVATE");
		await writeFile(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					fixture: {
						baseUrl: `http://127.0.0.1:${address.port}/v1`,
						api: "openai-completions",
						apiKey: "local-only",
						models: [{ id: "trial" }],
					},
				},
			}),
		);
		const service = await WorkbenchService.create({ cwd, agentDir });
		const host = await startServer({ service, port: 0 });
		t.after(async () => {
			release.resolve();
			await host.close();
			provider.closeAllConnections();
			await new Promise<void>((done) => provider.close(() => done()));
			await rm(root, { recursive: true, force: true });
		});
		const url = `${host.url}/api/studio`;
		const read = await fetch(url);
		assert.equal(read.headers.get("cache-control"), "no-store");
		let page: StudioPage = await read.json();
		const post = async (action: Record<string, unknown>, status = 200, site = "same-origin") => {
			const result = await fetch(url, {
				method: "POST",
				headers: { "content-type": "application/json", origin: host.url, "sec-fetch-site": site },
				body: JSON.stringify({ revision: page.revision, ...action }),
			});
			const data = await result.json();
			assert.equal(result.status, status, data.error);
			if (status === 200) page = data;
		};
		const dataset = {
			name: "tickets",
			fields: [
				{ name: "title", role: "input" },
				{ name: "notes", role: "preference" },
				{ name: "answer", role: "answer" },
			],
			rows: [
				{ title: "crash", notes: "PREFERENCE_PRIVATE", answer: "ANSWER_PRIVATE" },
				{ title: "OTHER_ROW", notes: "", answer: "" },
			],
		};
		await post({ kind: "import", dataset }, 403, "same-site");
		await post({ kind: "import", dataset });
		const draft: AgentDraft = {
			name: "triage",
			instructions: "first-version",
			model: { provider: "fixture", id: "trial" },
			tool: "none",
			inputFormat: "json",
			outputFormat: "text",
			maxOutputChars: 128,
			timeoutSeconds: 15,
			datasetId: page.datasets[0].id,
			mapping: [{ field: "title", alias: "issue" }],
		};
		await post(
			{ kind: "save", agentId: null, draft: { ...draft, mapping: [{ field: "answer", alias: "issue" }] } },
			400,
		);
		await post({ kind: "save", agentId: null, draft });
		const agentId = page.agents[0].id;
		await post({ kind: "publish", agentId });
		await post({
			kind: "import",
			dataset: { ...dataset, rows: [{ title: "OTHER_VERSION", notes: "", answer: "" }] },
		});
		await post({
			kind: "save",
			agentId,
			draft: { ...draft, model: null, datasetId: page.datasets[0].id, instructions: "second-version" },
		});
		await post({ kind: "publish", agentId });
		const run = { kind: "run", agentId, version: 1, row: 0, confirmModel: true };
		await post({ ...run, confirmModel: false }, 400);
		await post({ ...run, revision: "stale" }, 409);
		await post({ ...run, row: 5 }, 400);
		await post({ ...run, fields: ["answer"] }, 400);
		assert.equal(calls.length, 0);
		const pending = post(run);
		try {
			await Promise.race([received.promise, pending]);
			assert.equal(calls.length, 1);
			await post(run, 409);
		} finally {
			release.resolve();
		}
		await pending;
		assert.match(calls[0], /first-version/);
		assert.match(calls[0], /issue/);
		assert.match(calls[0], /crash/);
		assert.doesNotMatch(calls[0], /PRIVATE|OTHER_ROW|OTHER_VERSION|second-version/);
		assert.equal(page.trials[0].output, "P1");
		assert.equal(page.trials[0].version, 1);
		await post({ ...run, version: 2, confirmModel: false });
		assert.equal(page.trials[0].output, "P2");
		await post({ kind: "activate", agentId, version: 1 });
		assert.equal(page.agents[0].activeVersion, 1);
		assert.equal(calls.length, 1);
		assert.deepEqual(service.snapshot().messages, []);
	},
);
