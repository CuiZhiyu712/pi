// Defines the browser-safe data contract for the E1 evaluation integration.

import type { EvaluationComparisonSelection } from "./comparison.ts";
import type { EvaluationComparisonReadResult } from "./comparison-service.ts";
import type { EvaluationTaskSetPublicationResult } from "./publication.ts";
import type { EvaluationPublicationConfirmation, EvaluationPublicationPreview } from "./publication-service.ts";
import type {
	EvaluationDatasetCatalogEntry,
	EvaluationDatasetVersion,
	EvaluationRunItemState,
	EvaluationRunRecord,
	EvaluationRunState,
	EvaluationSampleValidation,
	EvaluationTarget,
	StoredEvaluationTaskSet,
} from "./types.ts";

/** Describes whether fixed server-side Opik configuration is available. */
export type EvaluationConfigurationStatus =
	| { kind: "configured"; target: EvaluationTarget; publicationProjectName: string }
	| { kind: "disabled" }
	| { kind: "unavailable"; error: string };

/** Counts each durable sample state without hiding unfinished or failed work. */
export interface EvaluationItemCounts {
	pending: number;
	running: number;
	scored: number;
	task_failed: number;
	infrastructure_failed: number;
	cancelled: number;
	interrupted: number;
}

/** Projects one stored fixed-version snapshot without exposing original row data. */
export interface EvaluationSnapshotView {
	schemaVersion: 1;
	snapshotId: string;
	contentHash: string;
	target: EvaluationTarget;
	datasetId: string;
	datasetName: string;
	projectId: string;
	projectName: string;
	versionId: string;
	versionHash: string;
	itemsTotal: number;
	items: { sampleId: string; validation: EvaluationSampleValidation }[];
}

/** Projects durable run identity and aggregate outcomes without embedding samples or leases. */
export interface EvaluationRunSummary {
	kind: "ready" | "recovery_required";
	runId: string;
	snapshotId: string;
	contentHash: string;
	target: EvaluationTarget;
	datasetId: string;
	datasetName: string;
	projectId: string;
	projectName: string;
	versionId: string;
	versionHash: string;
	runner: EvaluationRunRecord["runner"];
	evaluator: EvaluationRunRecord["evaluator"];
	createdAt: string;
	deadlineAt: string | null;
	state: EvaluationRunState;
	counts: EvaluationItemCounts;
	accuracy: number | null;
}

/** Projects each fixed snapshot item with its validation and durable local state. */
export interface EvaluationRunDetail {
	summary: EvaluationRunSummary;
	items: { sampleId: string; validation: EvaluationSampleValidation; state: EvaluationRunItemState }[];
}

/** Starts only one explicitly selected immutable snapshot under a retry-stable request ID. */
export interface EvaluationStartRequest {
	snapshotId: string;
	clientRequestId: string;
}

export type {
	EvaluationDatasetCatalogEntry,
	EvaluationDatasetVersion,
	EvaluationPublicationConfirmation,
	EvaluationPublicationPreview,
	EvaluationComparisonReadResult,
	EvaluationComparisonSelection,
	EvaluationTaskSetPublicationResult,
	StoredEvaluationTaskSet,
};
