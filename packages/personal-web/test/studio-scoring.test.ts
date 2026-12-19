import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { score, summarize } from "../src/studio/scoring.ts";
import type { AgentDraft, BatchItem, DatasetVersion, ScoreRule, TrialResult } from "../src/studio/types.ts";

const dataset: DatasetVersion = {
	id: "v1",
	version: 1,
	name: "tickets",
	fields: [
		{ name: "input", role: "input" },
		{ name: "label", role: "answer" },
	],
	rows: [
		{ input: "crash", label: "P1" },
		{ input: "typo", label: "P2" },
		{ input: "unknown", label: " " },
	],
};
const config: AgentDraft = {
	name: "demo",
	instructions: "classify",
	model: null,
	tool: "none",
	inputFormat: "text",
	outputFormat: "text",
	maxOutputChars: 128,
	timeoutSeconds: 3,
	datasetId: dataset.id,
	mapping: [{ field: "input", alias: "question" }],
};
const result: TrialResult = { status: "succeeded", output: "P1", durationMs: 2, costUsd: 0.1 };
const rule: ScoreRule = { kind: "classification", answer: "label", key: "" };

test("classification compares exact text or one top-level string field", () => {
	assert.equal(score(dataset, 0, config, result, rule).kind, "correct");
	assert.equal(score(dataset, 0, config, { ...result, output: "P1 " }, rule).kind, "wrong");
	const classify = (output: string) =>
		score(dataset, 0, { ...config, outputFormat: "json" }, { ...result, output }, { ...rule, key: "severity" });
	assert.deepEqual(classify('{"severity":"P1"}'), { kind: "correct", expected: "P1", actual: "P1" });
	for (const output of ['{"nested":{"severity":"P1"}}', '{"severity":["P1"]}', '{"severity":1}', "{}", "null", "bad"])
		assert.equal(classify(output).kind, "wrong");
});

test("misbound answers, empty references and incomplete runs cannot be scored", () => {
	assert.equal(score(dataset, 0, { ...config, datasetId: "v2" }, result, rule).kind, "invalid");
	assert.equal(score(dataset, 0, config, result, { ...rule, answer: "input" }).kind, "invalid");
	for (const row of [2, 3]) assert.equal(score(dataset, row, config, result, rule).kind, "invalid");
	for (const status of ["failed", "cancelled"] as const)
		assert.equal(score(dataset, 0, config, { ...result, status }, rule).kind, "invalid");
});

test("engineering requires three independent boolean checks for the exact UTF-8 output", () => {
	const checks = { tests: true, scope: true, evidence: true };
	const artifact = `补丁 ${JSON.stringify(checks)}`;
	const hash = createHash("sha256").update(artifact).digest("hex");
	const grade = (label: string, output = artifact) =>
		score(
			{ ...dataset, rows: [{ input: "patch", label }] },
			0,
			config,
			{ ...result, output },
			{ ...rule, kind: "engineering" },
		);
	const record = (value: unknown) => JSON.stringify({ [hash]: value });
	assert.equal(grade(record(checks)).kind, "correct");
	assert.equal(grade(JSON.stringify(checks)).kind, "invalid");
	assert.equal(grade(record(checks), `${artifact} `).kind, "invalid");
	assert.equal(grade("broken").kind, "invalid");
	for (const key of Object.keys(checks)) {
		assert.equal(grade(record({ ...checks, [key]: false })).kind, "wrong");
		for (const value of [undefined, "true", 1, null])
			assert.equal(grade(record({ ...checks, [key]: value })).kind, "invalid");
	}
});

test("summary tracks classes, run failures and unknown total cost separately", () => {
	const item = (row: number, status: TrialResult["status"] = "succeeded"): BatchItem => ({
		...result,
		row,
		status,
		score: score(dataset, row, config, { ...result, status }, rule),
	});
	const items = [item(0), item(1), item(2), item(0, "failed"), item(1, "cancelled")];
	assert.deepEqual(summarize(items), {
		total: 5,
		scored: 2,
		correct: 1,
		failed: 1,
		cancelled: 1,
		durationMs: 10,
		costUsd: 0.5,
		classes: [
			{ label: "P1", total: 1, correct: 1 },
			{ label: "P2", total: 1, correct: 0 },
		],
	});
	delete items[1].costUsd;
	assert.equal(summarize(items).costUsd, undefined);
});
