// Parses the bounded JSON prediction contract before local evaluation.

import type { MlEvaluationPrediction, MlEvaluationPredictions } from "./types.ts";

const maxBytes = 1024 * 1024;
const maxPredictions = 2000;
const maxLabelScalars = 100;
const sha256Pattern = /^[a-f0-9]{64}$/;

/** Parse a prediction JSON document without normalizing IDs or accepting extra data. */
export function parseMlEvaluationPredictions(json: string): MlEvaluationPredictions {
	if (Buffer.byteLength(json, "utf8") > maxBytes) throw new Error("ML evaluation predictions exceed the 1 MiB limit");
	let value: unknown;
	try {
		value = JSON.parse(json);
	} catch {
		throw new Error("Invalid ML evaluation predictions");
	}
	if (
		!isRecord(value) ||
		!hasExactKeys(value, ["schemaVersion", "datasetId", "annotationVersionId", "predictions"]) ||
		value.schemaVersion !== 1 ||
		typeof value.datasetId !== "string" ||
		!sha256Pattern.test(value.datasetId) ||
		typeof value.annotationVersionId !== "string" ||
		!sha256Pattern.test(value.annotationVersionId) ||
		!Array.isArray(value.predictions) ||
		value.predictions.length > maxPredictions
	)
		throw new Error("Invalid ML evaluation predictions");

	const seenIds = new Set<string>();
	const predictions: MlEvaluationPrediction[] = value.predictions.map((entry: unknown) => {
		if (!isRecord(entry) || !hasExactKeys(entry, ["sample_id", "split", "predicted_label"]))
			throw new Error("Invalid ML evaluation predictions");
		if (typeof entry.sample_id !== "string" || typeof entry.predicted_label !== "string" || entry.split !== "test")
			throw new Error("Invalid ML evaluation predictions");
		const idScalars = unicodeScalarCount(entry.sample_id);
		const labelScalars = unicodeScalarCount(entry.predicted_label);
		if (
			entry.sample_id.length === 0 ||
			idScalars === null ||
			entry.predicted_label.length === 0 ||
			labelScalars === null ||
			labelScalars > maxLabelScalars ||
			seenIds.has(entry.sample_id)
		)
			throw new Error("Invalid ML evaluation predictions");
		seenIds.add(entry.sample_id);
		return {
			sample_id: entry.sample_id,
			split: "test",
			predicted_label: entry.predicted_label,
		};
	});
	return {
		schemaVersion: 1,
		datasetId: value.datasetId,
		annotationVersionId: value.annotationVersionId,
		predictions,
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
	const keys = Object.keys(value);
	return keys.length === expected.length && keys.every((key) => expected.includes(key));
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
