// Local chain editing validates the same bindings as published steps.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkpoint, checkSteps } from "../src/studio/chain-client.ts";
import { chainBaselines, chainMetrics, compareChainRows, reviewableChainRun } from "../src/studio/chain-comparison.ts";
import { ticketTemplate } from "../src/studio/client.ts";
import type { Chain, ChainRun, ChainStep, Score, StudioPage } from "../src/studio/types.ts";

const page: StudioPage = {
	revision: "r",
	datasets: [],
	trials: [],
	agents: [
		{
			id: "agent",
			activeVersion: 1,
			draft: ticketTemplate(),
			versions: [["a"], ["a", "b"], ["b"], ["a", "b", "c"]].map((fields, index) => ({
				version: index + 1,
				config: {
					...ticketTemplate(),
					datasetId: index === 3 ? "other" : "fixed",
					mapping: fields.map((field) => ({ field, alias: field })),
				},
			})),
		},
	],
};

function step(version: number, previousAlias = ""): ChainStep {
	return { agentId: "agent", version, previousAlias, confirmAfter: false, onFailure: "pause" };
}

test("reject draft agents, mixed datasets and unknown aliases before publishing", () => {
	assert.match(checkSteps(page, []), /先发布/);
	assert.match(checkSteps(page, [step(99)]), /同一数据版本/);
	assert.match(checkSteps(page, [step(1), step(4)]), /同一数据版本/);
	assert.match(checkSteps(page, [step(1, "a")]), /输入键/);
	assert.match(checkSteps(page, [step(1), step(1, "b")]), /输入键/);
});

test("track upstream fields through replacements and discard them when a step starts from the row", () => {
	assert.equal(checkSteps(page, [step(1), step(2, "b"), step(1, "a")]), "");
	assert.match(checkSteps(page, [step(1), step(2, "a"), step(3, "b")]), /未授权上游字段「a」/);
	assert.equal(checkSteps(page, [step(1), step(3), step(3, "b")]), "");
});

test("unknown results cannot resume, terminal states expose no actions and retry is explicit", () => {
	assert.deepEqual(checkpoint("running"), { resume: "", cancel: true });
	for (const status of ["failed", "cancelled", "succeeded"] as const)
		assert.deepEqual(checkpoint(status), { resume: "", cancel: false });
	assert.match(checkpoint("retry").resume, /重试/);
	assert.match(checkpoint("waiting").resume, /批准/);
	assert.match(checkpoint("paused").resume, /继续/);
});

function sample(row: number, kind: Score["kind"]): ChainRun {
	return {
		id: String(row),
		row,
		chainId: "base",
		startedAt: 1,
		status: "succeeded",
		next: 1,
		approvals: [],
		attempts: [{ step: 0, startedAt: 1, status: "succeeded", durationMs: 12, output: "x", costUsd: 0.01 }],
		score: { kind, expected: "P0", actual: "x" },
	};
}

test("regression sets include terminal failures and non-passing scores only", () => {
	assert.equal(reviewableChainRun(sample(0, "correct")), false);
	assert.equal(reviewableChainRun(sample(0, "wrong")), true);
	assert.equal(reviewableChainRun(sample(0, "invalid")), true);
	const unscored = { ...sample(0, "wrong"), score: undefined };
	assert.equal(reviewableChainRun({ ...unscored, status: "failed" }), true);
	for (const status of ["paused", "retry", "running", "waiting", "cancelled", "succeeded"] as const)
		assert.equal(reviewableChainRun({ ...unscored, status }), false);
});

test("baseline selection excludes other chains, rules, sources, partial and cancelled batches", () => {
	const rule = { kind: "classification" as const, answer: "answer", key: "severity" };
	const target: Chain = { id: "target", name: "tickets", version: 2, steps: [step(1)], rule };
	const chains = [
		target,
		{ ...target, id: "base", version: 1 },
		{ ...target, id: "other", name: "other", version: 1 },
		{ ...target, id: "source", version: 3, steps: [step(4)] },
		{ ...target, id: "key", version: 4, rule: { ...rule, key: "label" } },
	];
	const runs = [sample(0, "correct"), sample(1, "wrong")];
	const chainBatches = chains.map((c) => ({ id: c.id, chainId: c.id, runs }));
	const input = {
		...page,
		chains,
		chainBatches: [
			...chainBatches,
			{ id: "partial", chainId: "base", runs: runs.slice(0, 1) },
			{
				id: "cancel",
				chainId: "base",
				runs: [runs[0], { ...runs[1], status: "cancelled" as const, score: undefined }],
			},
		],
	};
	assert.deepEqual(
		chainBaselines(input, target, "fixed", 2).map((b) => b.batch.id),
		["base"],
	);
});

test("only jointly scored rows count toward changes, including partial reports", () => {
	const base = {
		id: "b",
		chainId: "base",
		runs: [sample(0, "correct"), sample(1, "wrong"), sample(2, "invalid"), sample(3, "correct"), sample(4, "wrong")],
	};
	const current = {
		id: "c",
		chainId: "target",
		runs: [
			sample(0, "wrong"),
			sample(1, "correct"),
			sample(2, "correct"),
			{ ...sample(3, "wrong"), status: "waiting" as const, score: undefined },
		],
	};
	const result = compareChainRows(current, base);
	assert.deepEqual([result.compared, result.regressed, result.improved], [2, 1, 1]);
	assert.deepEqual([...result.changes.values()], ["退步", "改进", "无法比较", "无法比较"]);
});

test("attempt metrics include retries, exclude invalid labels and never invent a missing price", () => {
	const row = sample(0, "correct");
	row.attempts.unshift({ ...row.attempts[0], status: "failed" });
	const other = sample(1, "invalid");
	assert.match(chainMetrics([row, other]), /100.0%（1\/1）.*3 次.*36 ms.*\$0.030000/);
	delete row.attempts[0].costUsd;
	assert.match(chainMetrics([row]), /费用未知/);
});
