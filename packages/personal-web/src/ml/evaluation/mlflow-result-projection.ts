// Projects one validated local evaluation result into a fixed MLflow LogBatch payload.

import { createHash } from "node:crypto";
import type { MlflowKeyValue, MlflowLogBatchInput, MlflowMetric } from "./mlflow-tracking-client.ts";
import type { MlEvaluationRunRecord } from "./run-store.ts";

const remoteRunIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** Describes the fixed MLflow payload derived from one validated local evaluation run. */
export interface MlflowResultProjection {
	schemaVersion: 1;
	kind: "mlflow_result_projection";
	evaluationId: string;
	localRunContentHash: string;
	payload: MlflowLogBatchInput;
	payloadHash: string;
}

/** Projects a validated run into its deterministic two-metric MLflow result payload. */
export function projectMlflowResult(record: MlEvaluationRunRecord, remoteRunId: string): MlflowResultProjection {
	const timestamp = Date.parse(record.createdAt);
	if (!remoteRunIdPattern.test(remoteRunId) || !Number.isSafeInteger(timestamp) || timestamp < 0) {
		throw new TypeError("Invalid MLflow result projection input");
	}

	const metrics: MlflowMetric[] = [
		{ key: "personal_agent_accuracy", value: record.result.accuracy, timestamp, step: 0 },
		{ key: "personal_agent_macro_f1", value: record.result.macroF1, timestamp, step: 0 },
	];
	const params: MlflowKeyValue[] = [
		{ key: "personal_agent_result_schema", value: "classification_metrics_v1" },
		{ key: "personal_agent_dataset_id", value: record.result.datasetId },
		{ key: "personal_agent_annotation_version_id", value: record.result.annotationVersionId },
		{ key: "personal_agent_prediction_file_sha256", value: record.predictionFileSha256 },
		{ key: "personal_agent_prediction_sha256", value: record.result.predictionSha256 },
		{ key: "personal_agent_class_order_sha256", value: record.result.classOrderSha256 },
		{ key: "personal_agent_test_count", value: String(record.result.testCount) },
		{ key: "personal_agent_provenance", value: record.result.provenance.kind },
	];
	const payload: MlflowLogBatchInput = { runId: remoteRunId, metrics, params, tags: [] };
	const payloadHash = createHash("sha256")
		.update(
			JSON.stringify([
				"personal-agent:mlflow-result-payload",
				1,
				payload.runId,
				metrics.map((metric) => [metric.key, metric.value, metric.timestamp, metric.step]),
				params.map((param) => [param.key, param.value]),
				[],
			]),
			"utf8",
		)
		.digest("hex");

	return {
		schemaVersion: 1,
		kind: "mlflow_result_projection",
		evaluationId: record.runId,
		localRunContentHash: record.contentHash,
		payload,
		payloadHash,
	};
}
