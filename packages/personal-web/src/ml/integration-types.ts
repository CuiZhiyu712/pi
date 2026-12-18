// Defines browser-safe DTOs for dataset synchronization and Label Studio annotations.

import type { LabelStudioImportTask } from "./platform-types.ts";
import type { MlDatasetSummary } from "./types.ts";

export interface MlPlatformStatus {
	kind: "ready" | "disabled" | "unavailable" | "unauthenticated";
	url?: string;
	userId?: number;
	organizationId?: number | null;
	error?: string;
}

export interface MlDatasetView {
	dataset: MlDatasetSummary;
	sync: MlSyncState;
	annotationVersions: MlAnnotationVersionSummary[];
	pendingOperations: MlPendingOperation[];
}

export interface MlSyncTarget {
	url: string;
	userId: number;
	organizationId: number | null;
}

export interface MlTaskMapEntry {
	sampleId: string;
	taskId: number;
}

export type MlSyncStage = { stage: "project" } | { stage: "tasks"; projectId: number };

export type MlSyncState =
	| { kind: "local"; datasetId: string }
	| ({ kind: "prepared"; operationId: string; datasetId: string; target: MlSyncTarget } & MlSyncStage)
	| ({ kind: "submitted"; operationId: string; datasetId: string; target: MlSyncTarget } & MlSyncStage)
	| ({ kind: "uncertain"; operationId: string; datasetId: string; target: MlSyncTarget; reason: string } & MlSyncStage)
	| ({ kind: "rejected"; operationId: string; datasetId: string; target: MlSyncTarget; reason: string } & MlSyncStage)
	| {
			kind: "confirmed";
			operationId: string;
			datasetId: string;
			target: MlSyncTarget;
			projectId: number;
			taskMap: MlTaskMapEntry[];
	  };

export type MlPendingOperation = Extract<MlSyncState, { kind: "submitted" | "uncertain" }>;

export interface MlSyncPreview {
	previewId: string;
	datasetId: string;
	target: MlSyncTarget;
	project: { title: string; description: string; label_config: string };
	tasks: LabelStudioImportTask[];
}

export interface MlAnnotationVersionSummary {
	id: string;
	datasetId: string;
	projectId: number;
	createdAt: string;
	labeledCount: number;
	unlabeledCount: number;
	conflictCount: number;
}

export interface MlAnnotationValue {
	id: number;
	label: string;
	completedBy?: number | null;
	updatedAt: string;
}

export type MlAnnotationRow =
	| {
			sampleId: string;
			taskId: number;
			split?: string;
			status: "unlabeled";
			annotations: [];
	  }
	| {
			sampleId: string;
			taskId: number;
			split?: string;
			status: "consistent";
			resolvedLabel: string;
			annotations: MlAnnotationValue[];
	  }
	| {
			sampleId: string;
			taskId: number;
			split?: string;
			status: "conflict";
			annotations: MlAnnotationValue[];
	  };

export interface MlAnnotationVersion extends MlAnnotationVersionSummary {
	rows: MlAnnotationRow[];
}
