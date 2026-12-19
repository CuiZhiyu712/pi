// Score a finished trial against held-out data without sending references to the model.
import { createHash } from "node:crypto";
import type { AgentDraft, BatchItem, BatchSummary, DatasetVersion, Score, ScoreRule, TrialResult } from "./types.ts";

export function score(
	dataset: DatasetVersion,
	row: number,
	config: AgentDraft,
	result: TrialResult,
	rule: ScoreRule,
): Score {
	const sample = dataset.rows[row];
	if (result.status !== "succeeded")
		return { kind: "invalid", expected: "", actual: result.status === "failed" ? "运行失败" : "已取消" };
	if (
		config.datasetId !== dataset.id ||
		!sample ||
		!dataset.fields.some((field) => field.role === "answer" && field.name === rule.answer) ||
		!Object.hasOwn(sample, rule.answer) ||
		!sample[rule.answer].trim()
	)
		return { kind: "invalid", expected: "", actual: "缺少有效参考答案" };
	const expected = sample[rule.answer];
	if (rule.kind === "engineering") return engineering(expected, result.output);
	const actual = config.outputFormat === "text" ? result.output : jsonField(result.output, rule.key);
	if (typeof actual !== "string") return { kind: "wrong", expected, actual: "缺少字符串分类字段" };
	return { kind: actual === expected ? "correct" : "wrong", expected, actual };
}

function jsonField(text: string, key: string): unknown {
	try {
		const object: unknown = JSON.parse(text);
		if (object && typeof object === "object" && !Array.isArray(object) && Object.hasOwn(object, key))
			return (object as Record<string, unknown>)[key];
	} catch {
		// A malformed answer or output cannot supply a usable field.
	}
	return undefined;
}

function engineering(reference: string, output: string): Score {
	const expected = "工程验收通过";
	// Evidence belongs only to the exact artifact checked outside this run.
	const digest = createHash("sha256").update(output, "utf8").digest("hex");
	const checks = jsonField(reference, digest);
	if (
		!checks ||
		typeof checks !== "object" ||
		Array.isArray(checks) ||
		Object.keys(checks).length !== 3 ||
		!("tests" in checks) ||
		typeof checks.tests !== "boolean" ||
		!("scope" in checks) ||
		typeof checks.scope !== "boolean" ||
		!("evidence" in checks) ||
		typeof checks.evidence !== "boolean"
	)
		return { kind: "invalid", expected, actual: "缺少该输出的有效验收记录" };
	const failures: string[] = [];
	if (!checks.tests) failures.push("测试未通过");
	if (!checks.scope) failures.push("改动超出范围");
	if (!checks.evidence) failures.push("交付证据不完整");
	return failures.length
		? { kind: "wrong", expected, actual: failures.join("、") }
		: { kind: "correct", expected, actual: expected };
}

export function summarize(items: BatchItem[]): BatchSummary {
	const classes = new Map<string, BatchSummary["classes"][number]>();
	const summary: BatchSummary = {
		total: items.length,
		scored: 0,
		correct: 0,
		failed: 0,
		cancelled: 0,
		durationMs: 0,
		costUsd: 0,
		classes: [],
	};
	for (const item of items) {
		summary.durationMs += item.durationMs;
		if (
			summary.costUsd !== undefined &&
			item.costUsd !== undefined &&
			Number.isFinite(summary.costUsd + item.costUsd)
		)
			summary.costUsd += item.costUsd;
		else delete summary.costUsd;
		if (item.status === "failed") summary.failed++;
		else if (item.status === "cancelled") summary.cancelled++;
		else if (item.score.kind !== "invalid") {
			summary.scored++;
			const label = item.score.expected;
			const group = classes.get(label) ?? { label, total: 0, correct: 0 };
			group.total++;
			if (item.score.kind === "correct") {
				group.correct++;
				summary.correct++;
			}
			classes.set(label, group);
		}
	}
	summary.classes = Array.from(classes.values());
	return summary;
}
