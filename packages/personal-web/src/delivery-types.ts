// Browser-safe payloads for one pending decision and the most recent completed turn.
import type { Proposal, ToolOutcome } from "personal-agent/dist/control-types.js";

export interface PendingApproval extends Proposal {
	id: string;
	runId: string;
	expiresAt: number;
}

export interface DeliveryFile {
	path: string;
	source: "tool" | "unknown";
	toolCallIds: string[];
	diff: string;
	preview: string;
}

export interface DeliveryCheck {
	command: string;
	status: ToolOutcome["status"] | "not_run";
	output: string;
	toolCallId?: string;
	exitCode?: number;
}

export type DeliveryAction = Pick<Proposal, "toolCallId" | "kind" | "target"> & Pick<ToolOutcome, "status" | "output">;

export interface DeliveryReport {
	runId: string;
	status: "succeeded" | "failed" | "cancelled";
	baseline: string[];
	files: DeliveryFile[];
	checks: DeliveryCheck[];
	actions: DeliveryAction[];
	notes: string[];
}
