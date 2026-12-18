// Defines the local prediction and classification metric DTOs.

/** One prediction addressed to an exact dataset sample ID. */
export interface MlEvaluationPrediction {
	sample_id: string;
	split: "test";
	predicted_label: string;
}

/** A versioned prediction file after strict JSON schema validation. */
export interface MlEvaluationPredictions {
	schemaVersion: 1;
	datasetId: string;
	annotationVersionId: string;
	predictions: MlEvaluationPrediction[];
}

/** Caller-declared label provenance; this DTO cannot claim human annotation. */
export type MlEvaluationProvenance = { kind: "synthetic" } | { kind: "unknown" };

/** Per-class F1 in the original manifest class order. */
export interface MlEvaluationClassF1 {
	label: string;
	f1: number;
}

/** One matched test prediction without the source sample text or path. */
export interface MlEvaluationResultRow {
	sample_id: string;
	gold_label: string;
	predicted_label: string;
	correct: boolean;
}

/** Complete deterministic classification results for one fixed test snapshot. */
export interface MlEvaluationResult {
	metricVersion: 1;
	datasetId: string;
	annotationVersionId: string;
	predictionSha256: string;
	classOrderSha256: string;
	classes: string[];
	testCount: number;
	predictionCoverage: 1;
	goldCoverage: 1;
	confusionMatrix: number[][];
	accuracy: number;
	perClassF1: MlEvaluationClassF1[];
	macroF1: number;
	rows: MlEvaluationResultRow[];
	provenance: MlEvaluationProvenance;
}
