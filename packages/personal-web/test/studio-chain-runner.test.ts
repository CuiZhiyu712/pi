import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { executeStep, validateChain } from "../src/studio/chain-runner.ts";
import { StudioError } from "../src/studio/store.ts";
import type { AgentDraft, Chain, ChainRun, ChainStep, StudioPage } from "../src/studio/types.ts";

const draft: AgentDraft = {
	name: "draft",
	instructions: "rank",
	model: null,
	tool: "none",
	inputFormat: "json",
	outputFormat: "text",
	maxOutputChars: 128,
	timeoutSeconds: 5,
	datasetId: "tickets",
	mapping: [{ field: "title", alias: "issue" }],
};
function step(version: number, previousAlias = ""): ChainStep {
	return { agentId: "agent", version, previousAlias, confirmAfter: false, onFailure: "stop" };
}
const chain: Chain = {
	id: "flow",
	version: 1,
	name: "triage",
	steps: [step(1), step(2, "classification")],
	rule: { kind: "classification", answer: "answer", key: "severity" },
};
const page: StudioPage = {
	revision: "1",
	trials: [],
	datasets: [
		{
			id: "tickets",
			name: "tickets",
			version: 1,
			fields: [
				{ name: "title", role: "input" },
				{ name: "notes", role: "knowledge" },
				{ name: "answer", role: "answer" },
			],
			rows: [{ title: "crash", notes: "outage", answer: "data loss" }],
		},
	],
	agents: [
		{
			id: "agent",
			draft,
			activeVersion: 3,
			versions: [
				{ version: 1, config: draft },
				{
					version: 2,
					config: { ...draft, outputFormat: "json", mapping: [{ field: "title", alias: "classification" }] },
				},
				{ version: 3, config: { ...draft, mapping: [...draft.mapping, { field: "notes", alias: "details" }] } },
				{ version: 4, config: { ...draft, mapping: [{ field: "notes", alias: "issue" }] } },
				{ version: 5, config: { ...draft, datasetId: "another" } },
				{ version: 6, config: { ...draft, mapping: [{ field: "answer", alias: "issue" }] } },
			],
		},
	],
};
test("validation binds published versions, dataset, aliases and final scoring rule", () => {
	assert.equal(validateChain(page, chain), page.datasets[0]);
	for (const steps of [
		[],
		Array.from({ length: 11 }, () => step(1)),
		[step(8)],
		[step(1), step(5)],
		[step(6)],
		[step(1, "issue")],
		[step(1), step(2, "issue")],
	]) {
		assert.throws(() => validateChain(page, { ...chain, steps, rule: null }), StudioError);
	}
	for (const rule of [
		{ kind: "classification", answer: "answer", key: " " },
		{ kind: "classification", answer: "notes", key: "severity" },
		{ kind: "engineering", answer: "answer", key: "severity" },
	] as const)
		assert.throws(() => validateChain(page, { ...chain, rule }), StudioError);
	assert.throws(() => validateChain(page, { ...chain, steps: [step(1)] }), StudioError);
});

test("a step can forward only the original fields authorized by the next step", () => {
	const check = (...steps: ChainStep[]) => validateChain(page, { ...chain, steps, rule: null });
	assert.throws(() => check(step(1), step(4, "issue")), StudioError);
	assert.throws(() => check(step(3), step(3, "details"), step(1, "issue")), StudioError);
	// The notes field was replaced before reading, so it does not taint the downstream output.
	assert.equal(check(step(1), step(3, "details"), step(1, "issue")), page.datasets[0]);
	assert.equal(check(step(3), step(1), step(2, "classification")), page.datasets[0]);
});

test("a reserved step reads the last successful output, without changing the source or replaying an earlier step", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "studio-chain-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const runtime = await ModelRuntime.create({
		authPath: join(directory, "auth.json"),
		modelsPath: join(directory, "models.json"),
		modelsStorePath: join(directory, "store.json"),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const run: ChainRun = {
		id: "run",
		chainId: chain.id,
		row: 0,
		next: 0,
		startedAt: Date.now(),
		status: "running",
		attempts: [],
		approvals: [],
	};
	const execute = (change: Partial<ChainRun>, signal = new AbortController().signal) =>
		executeStep(page, chain, { ...run, ...change }, runtime, signal);
	const first = await execute({});
	assert.equal(first.step, 0);
	assert.equal(first.output, "P1");
	assert.ok(first.startedAt >= run.startedAt);
	const second = await execute({
		next: 1,
		attempts: [{ ...first, output: "outage" }, first, { ...first, status: "failed", output: "crash" }],
	});
	assert.equal(second.step, 1);
	assert.equal(second.output, '{"severity":"P2"}');
	assert.equal(page.datasets[0].rows[0].title, "crash");
	assert.deepEqual(run.attempts, []);
	assert.equal((await execute({}, AbortSignal.abort())).status, "cancelled");
	for (const change of [{ row: 5 }, { next: 1 }, { next: 2 }, { chainId: "other" }, { status: "waiting" }] as const)
		await assert.rejects(execute(change), StudioError);
});
