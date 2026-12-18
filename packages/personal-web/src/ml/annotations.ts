// Defines immutable Label Studio annotation snapshot sources and content IDs.

import { createHash } from "node:crypto";
import type { MlAnnotationRow, MlAnnotationVersion } from "./integration-types.ts";

export interface StoredAnnotationSource {
	taskId: number;
	annotationId: number;
	updatedAt: string;
}

export interface StoredAnnotationVersion {
	version: 2;
	operationId: string;
	source: StoredAnnotationSource[];
	annotationVersion: MlAnnotationVersion;
}

/** Hash an immutable annotation snapshot with its source operation and remote IDs. */
export function annotationVersionId(
	datasetId: string,
	projectId: number,
	operationId: string,
	rows: MlAnnotationRow[],
	source: StoredAnnotationSource[],
): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				"personal-agent:ml:label-studio:annotations",
				2,
				datasetId,
				projectId,
				operationId,
				rows,
				source,
			]),
		)
		.digest("hex");
}
