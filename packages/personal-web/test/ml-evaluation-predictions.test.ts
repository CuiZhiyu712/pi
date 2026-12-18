import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMlEvaluationPredictions } from "../src/ml/evaluation/predictions.ts";

const maxBytes = 1024 * 1024;

function validPayload(predictions: unknown[] = [{ sample_id: "001", split: "test", predicted_label: "positive" }]) {
	return {
		schemaVersion: 1,
		datasetId: "a".repeat(64),
		annotationVersionId: "b".repeat(64),
		predictions,
	};
}

test("parses the versioned JSON contract and preserves sample IDs exactly", () => {
	const value = parseMlEvaluationPredictions(
		JSON.stringify(validPayload([{ sample_id: " 001 ", split: "test", predicted_label: "positive" }])),
	);
	assert.deepEqual(value, {
		schemaVersion: 1,
		datasetId: "a".repeat(64),
		annotationVersionId: "b".repeat(64),
		predictions: [{ sample_id: " 001 ", split: "test", predicted_label: "positive" }],
	});
});

test("rejects malformed JSON, wrong versions, bad hashes, and unknown fields", () => {
	assert.throws(() => parseMlEvaluationPredictions("{"));
	const cases = [
		{ ...validPayload(), schemaVersion: 2 },
		{ ...validPayload(), datasetId: "short" },
		{ ...validPayload(), annotationVersionId: "B".repeat(64) },
		{ ...validPayload(), provenance: "synthetic" },
		{ ...validPayload(), gold: "private" },
		{ ...validPayload(), text: "private" },
		{ ...validPayload(), path: "private" },
		{ ...validPayload(), script: "private" },
		{ ...validPayload(), url: "https://example.invalid" },
		validPayload([{ sample_id: "s1", split: "test", predicted_label: "A", gold: "A" }]),
		validPayload([{ sample_id: "s1", split: "test", predicted_label: "A", text: "private" }]),
	];
	for (const value of cases) assert.throws(() => parseMlEvaluationPredictions(JSON.stringify(value)));
});

test("rejects duplicate, empty, malformed, or non-test prediction rows", () => {
	const cases = [
		[
			{ sample_id: "s1", split: "test", predicted_label: "A" },
			{ sample_id: "s1", split: "test", predicted_label: "B" },
		],
		[{ sample_id: "", split: "test", predicted_label: "A" }],
		[{ sample_id: "s1", split: "train", predicted_label: "A" }],
		[{ sample_id: "s1", split: "test", predicted_label: "" }],
		[{ sample_id: "s1", split: "test", predicted_label: "A", path: "private" }],
	];
	for (const predictions of cases)
		assert.throws(() => parseMlEvaluationPredictions(JSON.stringify(validPayload(predictions))));
	assert.throws(() =>
		parseMlEvaluationPredictions(JSON.stringify(validPayload([{ sample_id: "s1", split: "test" }]))),
	);
});

test("limits labels by Unicode scalar count and rejects unpaired surrogates", () => {
	const acceptedLabel = "😀".repeat(100);
	assert.equal(
		parseMlEvaluationPredictions(
			JSON.stringify(validPayload([{ sample_id: "s1", split: "test", predicted_label: acceptedLabel }])),
		).predictions[0]?.predicted_label,
		acceptedLabel,
	);
	for (const label of ["😀".repeat(101), "\ud800"]) {
		assert.throws(() =>
			parseMlEvaluationPredictions(
				JSON.stringify(validPayload([{ sample_id: "s1", split: "test", predicted_label: label }])),
			),
		);
	}
});

test("accepts 2,000 rows and rejects 2,001 rows", () => {
	const makeRows = (length: number) =>
		Array.from({ length }, (_, index) => ({ sample_id: `s${index}`, split: "test", predicted_label: "A" }));
	assert.equal(parseMlEvaluationPredictions(JSON.stringify(validPayload(makeRows(2000)))).predictions.length, 2000);
	assert.throws(() => parseMlEvaluationPredictions(JSON.stringify(validPayload(makeRows(2001)))));
});

test("checks the UTF-8 byte limit before parsing JSON", () => {
	const exactLimit = JSON.stringify(validPayload([])).padEnd(maxBytes, " ");
	assert.equal(Buffer.byteLength(exactLimit, "utf8"), maxBytes);
	assert.deepEqual(parseMlEvaluationPredictions(exactLimit).predictions, []);
	assert.throws(() => parseMlEvaluationPredictions(`${exactLimit} `));
});
