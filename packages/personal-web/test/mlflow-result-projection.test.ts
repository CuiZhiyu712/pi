// Covers the fixed, local-only projection of validated evaluation results to MLflow.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { describe, it } from "node:test";
import { projectMlflowResult } from "../src/ml/evaluation/mlflow-result-projection.ts";
import { type MlEvaluationRunRecord, MlEvaluationRunStore } from "../src/ml/evaluation/run-store.ts";
import type { MlEvaluationResult } from "../src/ml/evaluation/types.ts";

const evaluationId = "11111111-1111-4111-8111-111111111111";
const remoteRunId = "result_run_1";
const rawPredictionFileSha256 = "c".repeat(64);

describe("projectMlflowResult", () => {
	it("projects the exact two metrics, eight params, metadata, and independent digest", async () => {
		await withWinner(async (record) => {
			const metrics = expectedMetrics(record);
			const params = expectedParams(record);
			const expected = {
				schemaVersion: 1,
				kind: "mlflow_result_projection",
				evaluationId: record.runId,
				localRunContentHash: record.contentHash,
				payload: { runId: remoteRunId, metrics, params, tags: [] },
				payloadHash: expectedPayloadHash(remoteRunId, metrics, params),
			};
			const actual = projectMlflowResult(record, remoteRunId);

			assert.equal(metrics[0]?.value, 0.5);
			assert.equal(metrics[1]?.value, 1 / 3);
			assert.deepEqual(actual, expected);
			assert.deepEqual(Object.keys(actual.payload), ["runId", "metrics", "params", "tags"]);
			assert.deepEqual(Object.keys(actual.payload.metrics[0] ?? {}), ["key", "value", "timestamp", "step"]);
			assert.deepEqual(Object.keys(actual.payload.params[0] ?? {}), ["key", "value"]);
		});
	});

	it("is deterministic, owns fresh arrays, and does not mutate the stored winner", async () => {
		await withWinner(async (record) => {
			const before = structuredClone(record);
			const first = projectMlflowResult(record, remoteRunId);
			const second = projectMlflowResult(record, remoteRunId);

			assert.deepEqual(first, second);
			assert.notStrictEqual(first.payload.metrics, second.payload.metrics);
			assert.notStrictEqual(first.payload.params, second.payload.params);
			assert.notStrictEqual(first.payload.tags, second.payload.tags);
			first.payload.metrics[0]!.value = 0.75;
			first.payload.params[0]!.value = "changed";
			assert.deepEqual(record, before);
		});
	});

	it("changes only the remote run ID and payload digest when the remote ID changes", async () => {
		await withWinner(async (record) => {
			const original = projectMlflowResult(record, remoteRunId);
			const changedRunId = "other-run_2";
			const changed = projectMlflowResult(record, changedRunId);
			const metrics = expectedMetrics(record);
			const params = expectedParams(record);

			assert.deepEqual(changed, {
				...original,
				payload: { runId: changedRunId, metrics, params, tags: [] },
				payloadHash: expectedPayloadHash(changedRunId, metrics, params),
			});
			assert.equal(changed.evaluationId, original.evaluationId);
			assert.equal(changed.localRunContentHash, original.localRunContentHash);
		});
	});

	it("keeps the raw prediction-file digest separate from the normalized prediction digest", async () => {
		await withWinner(async (record) => {
			const projection = projectMlflowResult(record, remoteRunId);
			assert.equal(projection.payload.params[3]?.value, rawPredictionFileSha256);
			assert.equal(projection.payload.params[4]?.value, record.result.predictionSha256);
			assert.notEqual(projection.payload.params[3]?.value, projection.payload.params[4]?.value);
		});
	});

	it("maps both provenance variants without changing the fixed payload recipe", async () => {
		await withWinner(async (record) => {
			const unknown = projectMlflowResult(record, remoteRunId);
			const syntheticRecord: MlEvaluationRunRecord = {
				...record,
				result: { ...record.result, provenance: { kind: "synthetic" } },
			};
			const synthetic = projectMlflowResult(syntheticRecord, remoteRunId);
			const metrics = expectedMetrics(record);
			const unknownParams = expectedParams(record);
			const syntheticParams = [
				...unknownParams.slice(0, 7),
				{ key: "personal_agent_provenance", value: "synthetic" },
			];

			assert.equal(unknown.payload.params[7]?.value, "unknown");
			assert.equal(synthetic.payload.params[7]?.value, "synthetic");
			assert.deepEqual(synthetic.payload.metrics, metrics);
			assert.deepEqual(synthetic.payload.params, syntheticParams);
			assert.notEqual(synthetic.payloadHash, unknown.payloadHash);
			assert.equal(synthetic.payloadHash, expectedPayloadHash(remoteRunId, metrics, syntheticParams));
		});
	});

	it("projects a real 100-class Unicode winner without exposing labels or rows", async () => {
		const result = maximumClassResult();
		await withWinner(
			async (record) => {
				const projection = projectMlflowResult(record, remoteRunId);
				assert.equal(record.result.classes.length, 100);
				assert.equal(projection.payload.metrics.length, 2);
				assert.equal(projection.payload.params.length, 8);
				assert.deepEqual(projection.payload, {
					runId: remoteRunId,
					metrics: expectedMetrics(record),
					params: expectedParams(record),
					tags: [],
				});
				assert.equal(
					projection.payload.params.some((item) => item.value.includes("类别")),
					false,
				);
			},
			{ result, runId: "22222222-2222-4222-8222-222222222222" },
		);
	});

	describe("remote run ID boundary", () => {
		it("accepts one-character and 128-character IDs", async () => {
			await withWinner(async (record) => {
				assert.equal(projectMlflowResult(record, "a").payload.runId, "a");
				const longest = `a${"z".repeat(127)}`;
				assert.equal(projectMlflowResult(record, longest).payload.runId, longest);
			});
		});

		it("rejects empty, whitespace, slash, and 129-character IDs with the fixed error", async () => {
			await withWinner(async (record) => {
				for (const invalid of ["", " ", "bad/id", `a${"z".repeat(128)}`]) {
					assert.throws(() => projectMlflowResult(record, invalid), {
						name: "TypeError",
						message: "Invalid MLflow result projection input",
					});
				}
			});
		});
	});

	describe("stored timestamp boundary", () => {
		it("rejects an unparsable or pre-epoch timestamp on a typed copy", async () => {
			await withWinner(async (record) => {
				for (const createdAt of ["not-a-date", "1969-12-31T23:59:59.999Z"]) {
					// These typed copies bypass 0039 storage validation to exercise C1's timestamp boundary.
					const invalidRecord: MlEvaluationRunRecord = { ...record, createdAt };
					assert.throws(() => projectMlflowResult(invalidRecord, remoteRunId), {
						name: "TypeError",
						message: "Invalid MLflow result projection input",
					});
				}
			});
		});
	});
});

async function withWinner(
	operation: (record: MlEvaluationRunRecord) => Promise<void>,
	options: { result?: MlEvaluationResult; runId?: string } = {},
): Promise<void> {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-result-projection-"));
	try {
		const store = new MlEvaluationRunStore(agentDir);
		const winner = await store.createOrRead(
			options.runId ?? evaluationId,
			rawPredictionFileSha256,
			options.result ?? twoClassResult(),
		);
		const restored = await store.read(winner.record.runId);
		assert.ok(restored);
		assert.equal(restored.contentHash, winner.record.contentHash);
		await operation(restored);
	} finally {
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
}

function twoClassResult(provenance: "synthetic" | "unknown" = "unknown"): MlEvaluationResult {
	const classes = ["猫", "犬"];
	const predictions = [
		{ sample_id: "a", split: "test" as const, predicted_label: "猫" },
		{ sample_id: "b", split: "test" as const, predicted_label: "猫" },
	];
	return {
		metricVersion: 1,
		datasetId: "a".repeat(64),
		annotationVersionId: "b".repeat(64),
		predictionSha256: sha256Json(predictions),
		classOrderSha256: sha256Json(classes),
		classes,
		testCount: 2,
		predictionCoverage: 1,
		goldCoverage: 1,
		confusionMatrix: [
			[1, 0],
			[1, 0],
		],
		accuracy: 0.5,
		perClassF1: [
			{ label: "猫", f1: 2 / 3 },
			{ label: "犬", f1: 0 },
		],
		macroF1: 1 / 3,
		rows: [
			{ sample_id: "a", gold_label: "猫", predicted_label: "猫", correct: true },
			{ sample_id: "b", gold_label: "犬", predicted_label: "猫", correct: false },
		],
		provenance: { kind: provenance },
	};
}

function maximumClassResult(): MlEvaluationResult {
	const classes = Array.from({ length: 100 }, (_, index) => `类别${index}`);
	const normalizedPredictions = [{ sample_id: "only", split: "test" as const, predicted_label: classes[0]! }];
	return {
		metricVersion: 1,
		datasetId: "a".repeat(64),
		annotationVersionId: "b".repeat(64),
		predictionSha256: sha256Json(normalizedPredictions),
		classOrderSha256: sha256Json(classes),
		classes,
		testCount: 1,
		predictionCoverage: 1,
		goldCoverage: 1,
		confusionMatrix: Array.from({ length: 100 }, (_, row) =>
			Array.from({ length: 100 }, (_, column) => (row === 0 && column === 0 ? 1 : 0)),
		),
		accuracy: 1,
		perClassF1: classes.map((label, index) => ({ label, f1: index === 0 ? 1 : 0 })),
		macroF1: 1 / 100,
		rows: [{ sample_id: "only", gold_label: classes[0]!, predicted_label: classes[0]!, correct: true }],
		provenance: { kind: "unknown" },
	};
}

function expectedMetrics(record: MlEvaluationRunRecord) {
	const timestamp = Date.parse(record.createdAt);
	return [
		{ key: "personal_agent_accuracy", value: record.result.accuracy, timestamp, step: 0 },
		{ key: "personal_agent_macro_f1", value: record.result.macroF1, timestamp, step: 0 },
	];
}

function expectedParams(record: MlEvaluationRunRecord) {
	return [
		{ key: "personal_agent_result_schema", value: "classification_metrics_v1" },
		{ key: "personal_agent_dataset_id", value: record.result.datasetId },
		{ key: "personal_agent_annotation_version_id", value: record.result.annotationVersionId },
		{ key: "personal_agent_prediction_file_sha256", value: record.predictionFileSha256 },
		{ key: "personal_agent_prediction_sha256", value: record.result.predictionSha256 },
		{ key: "personal_agent_class_order_sha256", value: record.result.classOrderSha256 },
		{ key: "personal_agent_test_count", value: String(record.result.testCount) },
		{ key: "personal_agent_provenance", value: record.result.provenance.kind },
	];
}

function expectedPayloadHash(
	remoteId: string,
	metrics: ReturnType<typeof expectedMetrics>,
	params: ReturnType<typeof expectedParams>,
): string {
	return sha256Json([
		"personal-agent:mlflow-result-payload",
		1,
		remoteId,
		metrics.map((metric) => [metric.key, metric.value, metric.timestamp, metric.step]),
		params.map((param) => [param.key, param.value]),
		[],
	]);
}

function sha256Json(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}
