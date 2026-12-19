// Real Pi requests to a disposable loopback provider. No external keys or sessions.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { runTrial } from "../src/studio/runner.ts";
import type { AgentDraft } from "../src/studio/types.ts";

const draft: AgentDraft = {
	name: "demo",
	instructions: "give severity",
	model: { provider: "fixture", id: "local" },
	tool: "none",
	inputFormat: "json",
	outputFormat: "text",
	maxOutputChars: 128,
	timeoutSeconds: 5,
	datasetId: "data",
	mapping: [{ field: "private_column_name", alias: "issue" }],
};
const sample = { issue: "app crash", answer: "private_answer outage" };
type Response =
	| { kind: "text"; text: string; unpriced?: boolean }
	| { kind: "tool"; field: string; name?: string }
	| { kind: "hang" }
	| { kind: "error" };

async function fixture(t: TestContext, ...responses: Response[]) {
	const directory = await mkdtemp(join(tmpdir(), "pi-trial-"));
	const requests: string[] = [];
	const pending = Promise.withResolvers<void>();
	const provider = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		requests.push(body);
		const response = responses.shift();
		if (!response || response.kind === "error") {
			res.writeHead(503).end("private provider detail");
			return;
		}
		if (response.kind === "hang") {
			pending.resolve();
			return;
		}
		const delta =
			response.kind === "text"
				? { content: response.text }
				: {
						tool_calls: [
							{
								index: 0,
								id: "call",
								type: "function",
								function: {
									name: response.name ?? "lookup",
									arguments: JSON.stringify({ field: response.field }),
								},
							},
						],
					};
		res.writeHead(200, { "content-type": "text/event-stream" });
		const data = {
			id: "test",
			usage:
				response.kind === "text" && response.unpriced
					? undefined
					: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
			choices: [
				{
					index: 0,
					delta: { role: "assistant", ...delta },
					finish_reason: response.kind === "tool" ? "tool_calls" : "stop",
				},
			],
		};
		res.end(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`);
	});
	await new Promise<void>((done) => provider.listen(0, "127.0.0.1", done));
	t.after(async () => {
		provider.closeAllConnections();
		await new Promise<void>((done) => provider.close(() => done()));
		await rm(directory, { recursive: true, force: true });
	});
	const address = provider.address();
	assert.ok(address && typeof address !== "string");
	const modelsPath = join(directory, "models.json");
	await writeFile(
		modelsPath,
		JSON.stringify({
			providers: {
				fixture: {
					baseUrl: `http://127.0.0.1:${address.port}/v1`,
					api: "openai-completions",
					apiKey: "fake-only",
					models: [{ id: "local", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }],
				},
			},
		}),
	);
	const runtime = await ModelRuntime.create({
		authPath: join(directory, "auth.json"),
		modelsPath,
		modelsStorePath: join(directory, "models-store.json"),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	await runtime.refresh({ allowNetwork: false });
	const run = (change: Partial<AgentDraft> = {}, signal = new AbortController().signal) =>
		runTrial({ ...draft, ...change }, sample, runtime, signal);
	return { requests, run, pending };
}

test("simulation uses only mapped values; unavailable model never falls back", async (t) => {
	const { run, requests } = await fixture(t);
	const simulated = await run({ model: null });
	assert.equal(simulated.output, "P1");
	assert.equal(simulated.costUsd, 0);
	assert.deepEqual(simulated.lookups, []);
	assert.equal((await run({ model: null, outputFormat: "json" })).output, '{"severity":"P1"}');
	assert.equal((await run({ model: { provider: "fixture", id: "not-found" } })).status, "failed");
	assert.equal((await run({ maxOutputChars: 9000 })).status, "failed");
	assert.equal((await run({}, AbortSignal.abort())).status, "cancelled");
	assert.equal(requests.length, 0);
});

test("lookup is one local read of an authorized alias with a fresh transcript", async (t) => {
	const { run, requests } = await fixture(
		t,
		{ kind: "tool", field: "issue" },
		{ kind: "text", text: "result-marker" },
		{ kind: "text", text: "OK", unpriced: true },
	);
	const result = await run({ tool: "lookup" });
	assert.equal(result.output, "result-marker");
	assert.deepEqual(result.lookups, ["issue"]);
	assert.ok(result.costUsd !== undefined && Math.abs(result.costUsd - 0.00004) < Number.EPSILON);
	assert.equal(requests.length, 2);
	assert.match(requests[0], /lookup/);
	assert.match(requests[1], /"role":"tool"/);
	const unpriced = await run({ inputFormat: "text" });
	assert.equal(unpriced.output, "OK");
	assert.equal(unpriced.costUsd, undefined);
	assert.match(requests[2], /issue: app crash/);
	assert.doesNotMatch(requests[2], /lookup|result-marker/);
	for (const request of requests) assert.doesNotMatch(request, /private_column_name|private_answer|AGENTS\.md/);
});

test("denied aliases, unknown tools, disabled or repeated calls cannot trigger another request", async (t) => {
	const call = { kind: "tool", field: "issue" } as const;
	const { run, requests } = await fixture(
		t,
		{ ...call, field: "answer" },
		{ ...call, name: "read" },
		call,
		call,
		call,
	);
	for (const tool of ["lookup", "lookup", "none", "lookup"] as const) {
		const result = await run({ tool });
		assert.equal(result.status, "failed");
		assert.deepEqual(result.lookups, requests.length === 5 ? ["issue"] : []);
	}
	assert.equal(requests.length, 5);
});

test(
	"invalid JSON, excessive output, provider errors, timeout and cancellation have bounded failure results",
	{ timeout: 15000 },
	async (t) => {
		const { run, requests, pending } = await fixture(
			t,
			{ kind: "text", text: "bad" },
			{ kind: "text", text: "X".repeat(150) },
			{ kind: "error" },
			{ kind: "hang" },
			{ kind: "hang" },
		);
		assert.match((await run({ outputFormat: "json" })).error ?? "", /JSON/);
		assert.match((await run()).error ?? "", /预算/);
		assert.doesNotMatch((await run()).error ?? "", /private/);
		const controller = new AbortController();
		const trial = run({}, controller.signal);
		await pending.promise;
		controller.abort();
		const cancelled = await trial;
		assert.equal(cancelled.status, "cancelled");
		assert.equal(cancelled.costUsd, undefined);
		assert.match((await run({ timeoutSeconds: 1 })).error ?? "", /超时/);
		assert.equal(requests.length, 5);
	},
);
