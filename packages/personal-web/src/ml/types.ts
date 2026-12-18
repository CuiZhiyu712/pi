// Defines the local machine-learning dataset contract shared by the web service and its clients.

export type MlDatasetFormat = "csv" | "json";

export type MlDatasetSplit = "train" | "validation" | "test";

export interface MlSample {
	sample_id: string;
	text: string;
	label?: string;
	split?: MlDatasetSplit;
}

export interface MlDatasetSource {
	format: MlDatasetFormat;
	sha256: string;
	bytes: number;
}

export interface MlDatasetSplitCounts {
	train: number;
	validation: number;
	test: number;
	unassigned: number;
}

export interface MlDatasetManifest {
	schemaVersion: 1;
	id: string;
	name: string;
	source: MlDatasetSource;
	createdAt: string;
	sampleCount: number;
	classes: string[];
	splitCounts: MlDatasetSplitCounts;
}

export interface MlDataset {
	manifest: MlDatasetManifest;
	samples: MlSample[];
}

export type MlDatasetSummary = MlDatasetManifest;

export type MlDataErrorStatus = 400 | 404 | 413 | 500;

/** Carries a safe HTTP status for dataset boundary and storage errors. */
export class MlDataError extends Error {
	readonly status: MlDataErrorStatus;

	constructor(status: MlDataErrorStatus, message: string) {
		super(message);
		this.name = "MlDataError";
		this.status = status;
	}
}
