// Matches complete test predictions to one immutable annotation snapshot and computes classification metrics.

import { createHash } from "node:crypto";
import type { MlAnnotationVersion } from "../integration-types.ts";
import type { MlDataset } from "../types.ts";
import type {
	MlEvaluationPredictions,
	MlEvaluationProvenance,
	MlEvaluationResult,
	MlEvaluationResultRow,
} from "./types.ts";

const maxSamples = 2000;
const maxClasses = 100;
const maxClassScalars = 100;
const maxResultBytes = 1024 * 1024;
const sha256Pattern = /^[a-f0-9]{64}$/;

interface TestBinding {
	sampleId: string;
	goldLabel: string;
}

/** Pair complete test predictions with one fixed annotation snapshot and compute deterministic metrics. */
export function evaluateMlPredictions(
	dataset: MlDataset,
	annotationVersion: MlAnnotationVersion,
	parsedPredictions: MlEvaluationPredictions,
	provenance: MlEvaluationProvenance,
): MlEvaluationResult {
	const classes = dataset.manifest.classes;
	if (
		!sha256Pattern.test(dataset.manifest.id) ||
		!sha256Pattern.test(annotationVersion.id) ||
		annotationVersion.datasetId !== dataset.manifest.id ||
		parsedPredictions.datasetId !== dataset.manifest.id ||
		parsedPredictions.annotationVersionId !== annotationVersion.id ||
		dataset.samples.length > maxSamples ||
		dataset.manifest.sampleCount !== dataset.samples.length ||
		annotationVersion.rows.length !== dataset.samples.length ||
		classes.length === 0 ||
		classes.length > maxClasses
	)
		throw new Error("Invalid ML evaluation input");

	const classIndexes = new Map<string, number>();
	for (let index = 0; index < classes.length; index++) {
		const label = classes[index];
		if (label === undefined) throw new Error("Invalid ML evaluation input");
		const scalarCount = unicodeScalarCount(label);
		if (
			scalarCount === null ||
			scalarCount === 0 ||
			scalarCount > maxClassScalars ||
			label !== label.trim() ||
			classIndexes.has(label)
		)
			throw new Error("Invalid ML evaluation input");
		classIndexes.set(label, index);
	}

	const seenSampleIds = new Set<string>();
	const seenTaskIds = new Set<number>();
	const testBindings: TestBinding[] = [];
	for (let index = 0; index < dataset.samples.length; index++) {
		const sample = dataset.samples[index];
		const row = annotationVersion.rows[index];
		if (
			!sample ||
			!row ||
			sample.sample_id.length === 0 ||
			seenSampleIds.has(sample.sample_id) ||
			row.sampleId !== sample.sample_id ||
			row.split !== sample.split ||
			seenTaskIds.has(row.taskId)
		)
			throw new Error("Invalid ML evaluation input");
		seenSampleIds.add(sample.sample_id);
		seenTaskIds.add(row.taskId);
		if (row.status === "consistent") {
			if (
				!classIndexes.has(row.resolvedLabel) ||
				row.annotations.some((annotation) => !classIndexes.has(annotation.label))
			)
				throw new Error("Invalid ML evaluation input");
		} else if (
			row.status === "conflict" &&
			row.annotations.some((annotation) => !classIndexes.has(annotation.label))
		) {
			throw new Error("Invalid ML evaluation input");
		}
		if (sample.split === "test") {
			if (row.status !== "consistent" || !classIndexes.has(row.resolvedLabel))
				throw new Error("Invalid ML evaluation input");
			testBindings.push({ sampleId: sample.sample_id, goldLabel: row.resolvedLabel });
		}
	}
	if (testBindings.length === 0 || parsedPredictions.predictions.length > maxSamples)
		throw new Error("Invalid ML evaluation input");

	const testIds = new Set(testBindings.map((binding) => binding.sampleId));
	const predictionsById = new Map<string, string>();
	for (const prediction of parsedPredictions.predictions) {
		if (
			predictionsById.has(prediction.sample_id) ||
			!testIds.has(prediction.sample_id) ||
			!classIndexes.has(prediction.predicted_label)
		)
			throw new Error("Invalid ML evaluation input");
		predictionsById.set(prediction.sample_id, prediction.predicted_label);
	}
	if (predictionsById.size !== testBindings.length) throw new Error("Invalid ML evaluation input");

	const confusionMatrix = Array.from({ length: classes.length }, () => Array<number>(classes.length).fill(0));
	const rows: MlEvaluationResultRow[] = [];
	let correctCount = 0;
	for (const binding of testBindings) {
		const predictedLabel = predictionsById.get(binding.sampleId);
		const goldIndex = classIndexes.get(binding.goldLabel);
		const predictedIndex = predictedLabel === undefined ? undefined : classIndexes.get(predictedLabel);
		if (predictedLabel === undefined || goldIndex === undefined || predictedIndex === undefined)
			throw new Error("Invalid ML evaluation input");
		const matrixRow = confusionMatrix[goldIndex];
		if (!matrixRow) throw new Error("Invalid ML evaluation input");
		matrixRow[predictedIndex] = (matrixRow[predictedIndex] ?? 0) + 1;
		const correct = binding.goldLabel === predictedLabel;
		if (correct) correctCount++;
		rows.push({
			sample_id: binding.sampleId,
			gold_label: binding.goldLabel,
			predicted_label: predictedLabel,
			correct,
		});
	}

	const perClassF1 = classes.map((label, classIndex) => {
		const truePositives = confusionMatrix[classIndex]?.[classIndex] ?? 0;
		let falsePositives = 0;
		let falseNegatives = 0;
		for (let index = 0; index < classes.length; index++) {
			if (index !== classIndex) {
				falsePositives += confusionMatrix[index]?.[classIndex] ?? 0;
				falseNegatives += confusionMatrix[classIndex]?.[index] ?? 0;
			}
		}
		const denominator = 2 * truePositives + falsePositives + falseNegatives;
		return { label, f1: denominator === 0 ? 0 : (2 * truePositives) / denominator };
	});
	// This compact JSON array follows dataset test order and fixes the hashed fields to ID, split, and label.
	const normalizedPredictions = rows.map((row) => ({
		sample_id: row.sample_id,
		split: "test" as const,
		predicted_label: row.predicted_label,
	}));
	const normalizedPredictionsJson = JSON.stringify(normalizedPredictions);
	const classesJson = JSON.stringify(classes);
	if (normalizedPredictionsJson === undefined || classesJson === undefined)
		throw new Error("Invalid ML evaluation input");
	const recordedProvenance: MlEvaluationProvenance =
		provenance.kind === "synthetic" ? { kind: "synthetic" } : { kind: "unknown" };
	const result: MlEvaluationResult = {
		metricVersion: 1,
		datasetId: dataset.manifest.id,
		annotationVersionId: annotationVersion.id,
		predictionSha256: createHash("sha256").update(normalizedPredictionsJson, "utf8").digest("hex"),
		classOrderSha256: createHash("sha256").update(classesJson, "utf8").digest("hex"),
		classes: [...classes],
		testCount: rows.length,
		predictionCoverage: 1,
		goldCoverage: 1,
		confusionMatrix,
		accuracy: correctCount / rows.length,
		perClassF1,
		macroF1: perClassF1.reduce((sum, entry) => sum + entry.f1, 0) / classes.length,
		rows,
		provenance: recordedProvenance,
	};
	const serializedResult = JSON.stringify(result);
	if (serializedResult === undefined || Buffer.byteLength(serializedResult, "utf8") > maxResultBytes)
		throw new Error("ML evaluation result exceeds the 1 MiB limit");
	return result;
}

function unicodeScalarCount(value: string): number | null {
	let count = 0;
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = value.charCodeAt(index + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return null;
			index++;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			return null;
		}
		count++;
	}
	return count;
}
