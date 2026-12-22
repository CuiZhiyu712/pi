// Browser-safe data contract shared by the local host and workbench client.
import type { DeliveryReport, PendingApproval } from "./delivery-types.ts";

export interface SessionSummary {
	id: string;
	title: string;
	updatedAt: string;
	messageCount: number;
}
export interface ModelOption {
	provider: string;
	id: string;
	name: string;
}
export interface ChatMessage {
	id: string;
	role: "user" | "assistant";
	text: string;
	thinking?: string;
}
export interface TraceRecord {
	id: string;
	turn: number;
	step: number;
	kind: "user" | "assistant" | "tool" | "system";
	name: string;
	status: "running" | "succeeded" | "failed" | "cancelled" | "interrupted";
	input: string;
	output: string;
	error?: string;
	durationMs?: number;
	inputTokens?: number;
	outputTokens?: number;
}
export interface RoadmapStage {
	id: string;
	title: string;
	status: "complete" | "in_progress" | "planned";
	description: string;
	acceptance: string[];
}
export interface WorkbenchSnapshot {
	historyWarning?: string;
	approval?: PendingApproval;
	delivery?: DeliveryReport;
	previousDelivery?: DeliveryReport;
	epoch: string;
	revision: number;
	workspace: { path: string; name: string; readOnly: boolean; activeAccess?: "ask" | "full" };
	activeSessionId: string;
	sessions: SessionSummary[];
	models: ModelOption[];
	selectedModel: ModelOption | null;
	isStreaming: boolean;
	run: RunState;
	isMutating: boolean;
	recoveryWarning: string | null;
	projectionVersion: number;
	branch: { leafId: string | null; entries: { id: string; parentId: string | null; kind: string; label: string }[] };
	messages: ChatMessage[];
	trace: TraceRecord[];
	error: string | null;
	roadmap: RoadmapStage[];
}

export type RunState =
	| { kind: "idle" }
	| { kind: "preparing" | "running" | "cancelling"; id: string }
	| { kind: "succeeded" | "failed" | "cancelled" | "interrupted"; id: string; error?: string };
