// Regression review and version pairing use immutable versions, not draft selection.
import assert from "node:assert/strict";
import { test } from "node:test";
import { compareRows, compatible, reviewable } from "../src/studio/batch-client.ts";
import { ticketTemplate } from "../src/studio/client.ts";
import type { AgentDesign, BatchItem, BatchReport, Score } from "../src/studio/types.ts";

const agent: AgentDesign = {
	id: "agent",
	draft: ticketTemplate(),
	activeVersion: 3,
	versions: [1, 2, 3].map((version) => ({
		version,
		config: { ...ticketTemplate(), datasetId: version === 3 ? "new" : "same" },
	})),
};

function item(row: number, kind: Score["kind"], status: BatchItem["status"] = "succeeded"): BatchItem {
	return {
		row,
		status,
		score: { kind, expected: "P1", actual: kind === "correct" ? "P1" : "P2" },
		durationMs: 5,
		output: "",
	};
}

function report(version: number, items: BatchItem[] = []): BatchReport {
	return {
		agentId: agent.id,
		id: String(version),
		version,
		startedAt: 123,
		items,
		rule: { kind: "classification", answer: "answer", key: "severity" },
		summary: { total: items.length, scored: 0, correct: 0, failed: 0, cancelled: 0, durationMs: 0, classes: [] },
	};
}

test("pair only different releases of one agent with identical data and scoring", () => {
	const target = report(2),
		base = report(1);
	assert.equal(compatible(agent, target, base), true);
	for (const other of [
		target,
		report(3),
		report(4),
		{ ...base, agentId: "other" },
		{ ...base, rule: { ...base.rule, key: "priority" } },
		{ ...base, rule: { ...base.rule, answer: "other" } },
		{ ...base, rule: { ...base.rule, kind: "engineering" as const } },
	]) {
		assert.equal(compatible(agent, target, other), false);
	}
});

test("pair by row and distinguish regressions, gains and cancelled cases", () => {
	const before = report(1, [item(2, "wrong"), item(1, "correct"), item(3, "correct"), item(0, "correct")]);
	const after = report(2, [
		item(0, "wrong"),
		item(1, "invalid", "failed"),
		item(2, "correct"),
		item(3, "invalid", "cancelled"),
		item(4, "correct"),
	]);
	assert.deepEqual(
		compareRows(after, before).map((row) => row.change),
		["退步", "退步", "改进", "无法比较", "无法比较"],
	);
	assert.equal(compareRows(after)[0].change, "");
});

test("manual review excludes cancelled or correct samples", () => {
	const items = [
		item(0, "correct"),
		item(1, "invalid"),
		item(2, "wrong"),
		item(3, "invalid", "failed"),
		item(4, "invalid", "cancelled"),
	];
	assert.deepEqual(
		items.filter(reviewable).map((i) => i.row),
		[1, 2, 3],
	);
});
