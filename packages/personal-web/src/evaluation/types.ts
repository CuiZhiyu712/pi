// Describes immutable Opik evaluation snapshots and their schema status.

/** Identifies the server-owned Opik workspace used by one bounded read operation. */
export interface EvaluationTarget {
	url: string;
	workspace: string;
}

/** Describes one dataset row exposed in the evaluation catalog. */
export interface EvaluationDatasetCatalogEntry {
	id: string;
	name: string;
	projectId: string | null;
}

/** Describes one fixed dataset version exposed for explicit selection. */
export interface EvaluationDatasetVersion {
	id: string;
	datasetId: string;
	versionHash: string;
	versionName: string;
	itemsTotal: number;
}

/** Records whether a dataset item's input and expected output meet the exact-match schema. */
export type EvaluationSampleValidation =
	| { kind: "valid"; input: string; expectedOutput: string }
	| {
			kind: "invalid_input";
			reason:
				| "data_not_object"
				| "input_missing"
				| "input_not_string"
				| "expected_output_missing"
				| "expected_output_not_string";
	  }
	| { kind: "invalid_input"; reason: "field_too_large"; field: "input" | "expected_output" };

/** Keeps a fixed-version item's ID, original wire data, and schema result together. */
export interface EvaluationSnapshotItem {
	id: string;
	data?: unknown;
	validation: EvaluationSampleValidation;
}

/** Describes a complete immutable snapshot bound to one Opik target and dataset version. */
export interface EvaluationDatasetSnapshot {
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
	itemIds: string[];
	items: EvaluationSnapshotItem[];
}

/** Describes a complete snapshot before its stable ID and content hash are added. */
export type EvaluationDatasetSnapshotDraft = Omit<EvaluationDatasetSnapshot, "snapshotId" | "contentHash">;

/** Describes one manually authored local evaluation sample. */
export interface EvaluationTaskSetSample {
	sampleId: string;
	input: string;
	expectedOutput: string;
}

/** Describes a schema-checked local task set before it is published to Opik. */
export interface EvaluationTaskSet {
	schemaVersion: 1;
	name: string;
	samples: EvaluationTaskSetSample[];
}

/** Identifies one immutable locally stored task set by its content hash. */
export interface StoredEvaluationTaskSet extends EvaluationTaskSet {
	taskSetId: string;
	contentHash: string;
}

/** Records the durable outcome of one fixed snapshot item. */
export type EvaluationRunItemState =
	| { kind: "pending" }
	| { kind: "running"; startedAt: string }
	| { kind: "scored"; output: string; score: 0 | 1; durationMs: number; startedAt?: string }
	| { kind: "task_failed"; code: "invalid_input" | "output_too_large"; durationMs?: number; startedAt?: string }
	| {
			kind: "infrastructure_failed";
			code: "runner_initialization_failed" | "provider_failed" | "cleanup_failed";
			durationMs?: number;
			startedAt?: string;
	  }
	| { kind: "cancelled"; durationMs?: number; startedAt?: string }
	| {
			kind: "interrupted";
			reason: "process_restarted" | "deadline_exceeded";
			durationMs?: number;
			startedAt?: string;
	  };

/** Keeps one ordered snapshot item ID beside its tagged durable run state. */
export interface EvaluationRunItemRecord {
	sampleId: string;
	state: EvaluationRunItemState;
}

/** Records the aggregate durable lifecycle state of one local evaluation run. */
export type EvaluationRunState =
	| { kind: "pending" }
	| { kind: "running" }
	| { kind: "completed" }
	| { kind: "failed"; code: "runner_initialization_failed" | "provider_failed" | "cleanup_failed" }
	| { kind: "cancelled" }
	| { kind: "interrupted"; reason: "process_restarted" | "deadline_exceeded" | "remote_results_unresolved" };

/** Stores run identity and item outcomes while referring to, rather than copying, the snapshot. */
export interface EvaluationRunRecord {
	schemaVersion: 1;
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
	runner: { kind: "pi-sdk-faux"; version: 1 };
	evaluator: { kind: "exact_match"; version: 1 };
	createdAt: string;
	deadlineAt: string | null;
	state: EvaluationRunState;
	items: EvaluationRunItemRecord[];
}
