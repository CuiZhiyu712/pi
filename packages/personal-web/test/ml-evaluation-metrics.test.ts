import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { evaluateMlPredictions } from "../src/ml/evaluation/metrics.ts";
import { parseMlEvaluationPredictions } from "../src/ml/evaluation/predictions.ts";
import type { MlEvaluationProvenance } from "../src/ml/evaluation/types.ts";
import type { MlAnnotationRow, MlAnnotationVersion } from "../src/ml/integration-types.ts";
import type { MlDataset } from "../src/ml/types.ts";

interface SampleInput {
	sample_id: string;
	split: "train" | "validation" | "test";
	gold?: string;
}

function fixture(samples: SampleInput[], classes = ["negative", "positive"]) {
	const dataset: MlDataset = {
		manifest: {
			schemaVersion: 1,
			id: "a".repeat(64),
			name: "fixture",
			source: { format: "json", sha256: "c".repeat(64), bytes: 1 },
			createdAt: "2026-12-06T00:00:00.000Z",
			sampleCount: samples.length,
			classes,
			splitCounts: {
				train: samples.filter((sample) => sample.split === "train").length,
				validation: samples.filter((sample) => sample.split === "validation").length,
				test: samples.filter((sample) => sample.split === "test").length,
				unassigned: 0,
			},
		},
		samples: samples.map(({ sample_id, split, gold }) => ({
			sample_id,
			text: `private ${sample_id}`,
			split,
			...(gold === undefined ? {} : { label: gold }),
		})),
	};
	const rows: MlAnnotationRow[] = samples.map((sample, index) => {
		const common = { sampleId: sample.sample_id, taskId: 100 + index, split: sample.split };
		if (sample.gold === undefined) return { ...common, status: "unlabeled", annotations: [] };
		return {
			...common,
			status: "consistent",
			resolvedLabel: sample.gold,
			annotations: [{ id: index + 1, label: sample.gold, completedBy: null, updatedAt: "2026-12-06T00:00:00.000Z" }],
		};
	});
	const annotationVersion: MlAnnotationVersion = {
		id: "b".repeat(64),
		datasetId: dataset.manifest.id,
		projectId: 1,
		createdAt: "2026-12-06T00:00:00.000Z",
		labeledCount: rows.filter((row) => row.status === "consistent").length,
		unlabeledCount: rows.filter((row) => row.status === "unlabeled").length,
		conflictCount: rows.filter((row) => row.status === "conflict").length,
		rows,
	};
	return { dataset, annotationVersion };
}

function predictions(
	datasetId: string,
	annotationVersionId: string,
	rows: Array<{ sample_id: string; split?: string; predicted_label: string }>,
) {
	return parseMlEvaluationPredictions(
		JSON.stringify({ schemaVersion: 1, datasetId, annotationVersionId, predictions: rows }),
	);
}

function evaluate(
	dataset: MlDataset,
	annotationVersion: MlAnnotationVersion,
	rows: Array<{ sample_id: string; split?: string; predicted_label: string }>,
	provenance: MlEvaluationProvenance = { kind: "synthetic" },
) {
	return evaluateMlPredictions(
		dataset,
		annotationVersion,
		predictions(dataset.manifest.id, annotationVersion.id, rows),
		provenance,
	);
}

test("pairs test predictions and calculates the documented confusion matrix and metrics", () => {
	const { dataset, annotationVersion } = fixture([
		{ sample_id: "s1", split: "test", gold: "negative" },
		{ sample_id: "s2", split: "test", gold: "negative" },
		{ sample_id: "s3", split: "test", gold: "positive" },
		{ sample_id: "s4", split: "test", gold: "positive" },
	]);
	const result = evaluate(dataset, annotationVersion, [
		{ sample_id: "s4", split: "test", predicted_label: "positive" },
		{ sample_id: "s2", split: "test", predicted_label: "positive" },
		{ sample_id: "s3", split: "test", predicted_label: "positive" },
		{ sample_id: "s1", split: "test", predicted_label: "negative" },
	]);
	assert.deepEqual(result.confusionMatrix, [
		[1, 1],
		[0, 2],
	]);
	assert.equal(result.accuracy, 0.75);
	assert.deepEqual(
		result.perClassF1.map((entry) => entry.f1),
		[2 / 3, 4 / 5],
	);
	assert.ok(Math.abs(result.macroF1 - 11 / 15) < Number.EPSILON);
	assert.equal(result.datasetId, dataset.manifest.id);
	assert.equal(result.annotationVersionId, annotationVersion.id);
	assert.equal(result.metricVersion, 1);
	assert.equal(result.predictionCoverage, 1);
	assert.equal(result.goldCoverage, 1);
	assert.deepEqual(
		result.rows.map((row) => row.sample_id),
		["s1", "s2", "s3", "s4"],
	);
	const normalizedPredictions = [
		{ sample_id: "s1", split: "test", predicted_label: "negative" },
		{ sample_id: "s2", split: "test", predicted_label: "positive" },
		{ sample_id: "s3", split: "test", predicted_label: "positive" },
		{ sample_id: "s4", split: "test", predicted_label: "positive" },
	];
	assert.equal(
		result.predictionSha256,
		createHash("sha256").update(JSON.stringify(normalizedPredictions), "utf8").digest("hex"),
	);
	assert.equal(result.provenance.kind, "synthetic");
	assert.deepEqual(Object.keys(result.rows[0] ?? {}).sort(), [
		"correct",
		"gold_label",
		"predicted_label",
		"sample_id",
	]);
});

test("preserves manifest class order, includes absent classes, and hashes the compact class list", () => {
	const classes = ["B", "A", "missing"];
	const { dataset, annotationVersion } = fixture([{ sample_id: "only", split: "test", gold: "A" }], classes);
	const result = evaluate(dataset, annotationVersion, [{ sample_id: "only", split: "test", predicted_label: "A" }]);
	assert.deepEqual(result.classes, classes);
	assert.deepEqual(result.confusionMatrix, [
		[0, 0, 0],
		[0, 1, 0],
		[0, 0, 0],
	]);
	assert.deepEqual(result.perClassF1, [
		{ label: "B", f1: 0 },
		{ label: "A", f1: 1 },
		{ label: "missing", f1: 0 },
	]);
	assert.equal(result.macroF1, 1 / 3);
	assert.equal(result.classOrderSha256, createHash("sha256").update(JSON.stringify(classes), "utf8").digest("hex"));
});

test("preserves explicit synthetic or unknown provenance without inferring a human source", () => {
	const { dataset, annotationVersion } = fixture([{ sample_id: "only", split: "test", gold: "negative" }]);
	const row = [{ sample_id: "only", split: "test", predicted_label: "negative" }];
	assert.equal(evaluate(dataset, annotationVersion, row, { kind: "synthetic" }).provenance.kind, "synthetic");
	assert.equal(evaluate(dataset, annotationVersion, row, { kind: "unknown" }).provenance.kind, "unknown");
	const provenanceWithExtra: MlEvaluationProvenance & { detail: string } = {
		kind: "synthetic",
		detail: "source import",
	};
	assert.deepEqual(evaluate(dataset, annotationVersion, row, provenanceWithExtra).provenance, { kind: "synthetic" });
});

test("rejects missing, extra, duplicate, and unknown-label predictions before returning metrics", () => {
	const { dataset, annotationVersion } = fixture([
		{ sample_id: "s1", split: "test", gold: "negative" },
		{ sample_id: "s2", split: "test", gold: "positive" },
	]);
	const valid = [
		{ sample_id: "s1", split: "test", predicted_label: "negative" },
		{ sample_id: "s2", split: "test", predicted_label: "positive" },
	];
	for (const rows of [
		valid.slice(0, 1),
		[...valid, { sample_id: "unknown", split: "test", predicted_label: "negative" }],
		[{ ...valid[0]!, sample_id: " s1 " }, valid[1]!],
		[valid[0]!, valid[0]!],
		[valid[0]!, { sample_id: "s2", split: "test", predicted_label: "unknown" }],
	])
		assert.throws(() => evaluate(dataset, annotationVersion, rows));
});

test("rejects mismatched dataset and annotation identities and invalid row bindings", () => {
	const { dataset, annotationVersion } = fixture([
		{ sample_id: "s1", split: "test", gold: "negative" },
		{ sample_id: "s2", split: "test", gold: "positive" },
	]);
	const validRows = [
		{ sample_id: "s1", split: "test", predicted_label: "negative" },
		{ sample_id: "s2", split: "test", predicted_label: "positive" },
	];
	const wrongPredictionDataset = predictions("d".repeat(64), annotationVersion.id, validRows);
	assert.throws(() => evaluateMlPredictions(dataset, annotationVersion, wrongPredictionDataset, { kind: "unknown" }));
	const wrongPredictionSnapshot = predictions(dataset.manifest.id, "d".repeat(64), validRows);
	assert.throws(() => evaluateMlPredictions(dataset, annotationVersion, wrongPredictionSnapshot, { kind: "unknown" }));
	assert.throws(() => evaluate(dataset, { ...annotationVersion, datasetId: "d".repeat(64) }, validRows));
	assert.throws(() => evaluate(dataset, { ...annotationVersion, id: "short" }, validRows));
	assert.throws(() =>
		evaluate(dataset, { ...annotationVersion, rows: [...annotationVersion.rows].reverse() }, validRows),
	);
	assert.throws(() =>
		evaluate(
			dataset,
			{
				...annotationVersion,
				rows: [{ ...annotationVersion.rows[0]!, split: "train" }, annotationVersion.rows[1]!],
			},
			validRows,
		),
	);
	assert.throws(() =>
		evaluate(
			dataset,
			{
				...annotationVersion,
				rows: [
					{ ...annotationVersion.rows[0]!, taskId: annotationVersion.rows[1]!.taskId },
					annotationVersion.rows[1]!,
				],
			},
			validRows,
		),
	);
});

test("requires consistent test gold and never falls back to dataset sample labels", () => {
	const missing = fixture([{ sample_id: "test", split: "test", gold: "negative" }]);
	const row: MlAnnotationRow = { sampleId: "test", taskId: 100, split: "test", status: "unlabeled", annotations: [] };
	assert.throws(() =>
		evaluate(missing.dataset, { ...missing.annotationVersion, rows: [row] }, [
			{ sample_id: "test", split: "test", predicted_label: "negative" },
		]),
	);
	const conflict = fixture([{ sample_id: "test", split: "test", gold: "negative" }]);
	const conflictRow: MlAnnotationRow = {
		sampleId: "test",
		taskId: 100,
		split: "test",
		status: "conflict",
		annotations: [
			{ id: 1, label: "negative", updatedAt: "2026-12-06T00:00:00.000Z" },
			{ id: 2, label: "positive", updatedAt: "2026-12-06T00:00:00.000Z" },
		],
	};
	assert.throws(() =>
		evaluate(conflict.dataset, { ...conflict.annotationVersion, rows: [conflictRow] }, [
			{ sample_id: "test", split: "test", predicted_label: "negative" },
		]),
	);
	const invalidGold = fixture([{ sample_id: "test", split: "test", gold: "negative" }]);
	const invalidGoldRow: MlAnnotationRow = {
		sampleId: "test",
		taskId: 100,
		split: "test",
		status: "consistent",
		resolvedLabel: "unknown",
		annotations: [{ id: 1, label: "unknown", updatedAt: "2026-12-06T00:00:00.000Z" }],
	};
	assert.throws(() =>
		evaluate(invalidGold.dataset, { ...invalidGold.annotationVersion, rows: [invalidGoldRow] }, [
			{ sample_id: "test", split: "test", predicted_label: "negative" },
		]),
	);
});

test("ignores incomplete non-test gold while requiring a nonempty test split", () => {
	const { dataset, annotationVersion } = fixture([
		{ sample_id: "train", split: "train" },
		{ sample_id: "test", split: "test", gold: "positive" },
	]);
	const result = evaluate(dataset, annotationVersion, [
		{ sample_id: "test", split: "test", predicted_label: "positive" },
	]);
	assert.equal(result.testCount, 1);
	const noTest = fixture([{ sample_id: "train", split: "train", gold: "negative" }]);
	assert.throws(() => evaluate(noTest.dataset, noTest.annotationVersion, []));
});

test("rejects invalid class manifests and dataset or row sample limits", () => {
	const one = fixture([{ sample_id: "s1", split: "test", gold: "negative" }]);
	const rows = [{ sample_id: "s1", split: "test", predicted_label: "negative" }];
	assert.throws(() =>
		evaluate({ ...one.dataset, manifest: { ...one.dataset.manifest, classes: [] } }, one.annotationVersion, rows),
	);
	assert.throws(() =>
		evaluate(
			{ ...one.dataset, manifest: { ...one.dataset.manifest, classes: ["negative", "negative"] } },
			one.annotationVersion,
			rows,
		),
	);
	assert.throws(() =>
		evaluate(
			{ ...one.dataset, manifest: { ...one.dataset.manifest, classes: ["x".repeat(101)] } },
			one.annotationVersion,
			[{ ...rows[0]!, predicted_label: "x".repeat(101) }],
		),
	);
	const manyClasses = Array.from({ length: 101 }, (_, index) => `c${index}`);
	assert.throws(() =>
		evaluate(
			{ ...one.dataset, manifest: { ...one.dataset.manifest, classes: manyClasses } },
			one.annotationVersion,
			rows,
		),
	);
	const hundredClasses = Array.from({ length: 100 }, (_, index) => `c${index}`);
	const hundred = fixture([{ sample_id: "s1", split: "test", gold: "c0" }], hundredClasses);
	assert.equal(
		evaluate(hundred.dataset, hundred.annotationVersion, [{ sample_id: "s1", split: "test", predicted_label: "c0" }])
			.confusionMatrix.length,
		100,
	);
	const tooManySamples = fixture(
		Array.from({ length: 2001 }, (_, index) => ({ sample_id: `s${index}`, split: "train" as const })),
	);
	assert.throws(() => evaluate(tooManySamples.dataset, tooManySamples.annotationVersion, []));
});

test("accepts 2,000 paired test rows and rejects a result larger than 1 MiB", () => {
	const samples = Array.from({ length: 2000 }, (_, index) => ({
		sample_id: `s${index}`,
		split: "test" as const,
		gold: "negative",
	}));
	const exact = fixture(samples);
	const exactRows = samples.map((sample) => ({
		sample_id: sample.sample_id,
		split: "test",
		predicted_label: "negative",
	}));
	assert.equal(evaluate(exact.dataset, exact.annotationVersion, exactRows).testCount, 2000);
	const largeSamples = samples
		.slice(0, 1800)
		.map((sample, index) => ({ ...sample, sample_id: `${index}-${"x".repeat(499)}` }));
	const large = fixture(largeSamples);
	const largeRows = large.dataset.samples.map((sample) => ({
		sample_id: sample.sample_id,
		split: "test",
		predicted_label: "negative",
	}));
	assert.throws(() => evaluate(large.dataset, large.annotationVersion, largeRows));
});
