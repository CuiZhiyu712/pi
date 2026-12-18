// Defines the fixed Label Studio REST wire types and safe platform error shape.

export type MLPlatformErrorKind = "unavailable" | "unauthenticated" | "invalid-response" | "rejected";

export type MLPlatformWriteOutcome = "not-sent" | "unknown" | "rejected";

export type LabelStudioCredential = { kind: "file"; path: string } | { kind: "environment"; name: string };

export interface LabelStudioConfig {
	url: string;
	credential: LabelStudioCredential;
}

export interface LabelStudioIdentity {
	userId: number;
	activeOrganizationId: number | null;
}

export interface LabelStudioProject {
	id: number;
	title: string;
	description: string | null;
	label_config: string | null;
	taskCount?: number;
	ownerId?: number;
}

export interface LabelStudioProjectInput {
	title: string;
	description: string;
	label_config: string;
}

export interface LabelStudioTaskMarker {
	dataset_id: string;
	content_sha256: string;
	split?: string;
}

export interface LabelStudioImportTask {
	data: { sample_id: string; text: string };
	meta: { codex_ml: LabelStudioTaskMarker };
}

export interface LabelStudioTask {
	id: number;
	project: number | null;
	data: Record<string, unknown>;
	meta: Record<string, unknown> | null;
}

export interface LabelStudioAnnotation {
	id: number;
	task: number | null;
	project: number | null;
	result: unknown;
	was_cancelled?: boolean;
	created_at: string;
	updated_at: string;
	completed_by?: number | null;
}

/** Carries a safe status and write outcome without storing upstream response details. */
export class MLPlatformError extends Error {
	readonly status: number;
	readonly kind: MLPlatformErrorKind;
	readonly writeOutcome: MLPlatformWriteOutcome;

	constructor(
		status: number,
		kind: MLPlatformErrorKind,
		message: string,
		writeOutcome: MLPlatformWriteOutcome = "not-sent",
	) {
		super(message);
		this.name = "MLPlatformError";
		this.status = status;
		this.kind = kind;
		this.writeOutcome = writeOutcome;
	}
}
