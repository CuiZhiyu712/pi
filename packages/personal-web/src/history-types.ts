// A page of runs on one branch. No approval capability or executable callbacks are stored.
import type { Decision } from "personal-agent/dist/control-types.js";
import type { DeliveryReport } from "./delivery-types.ts";
import type { TraceRecord } from "./shared.ts";

export interface HistoryStep {
	name: string;
	kind: "assistant" | "tool";
	status: TraceRecord["status"];
	toolCallId?: string;
	decision?: Decision;
	durationMs?: number;
	inputTokens?: number;
	outputTokens?: number;
	usageSource?: "assistant" | "tool";
	error?: string;
}

export interface HistoryRun {
	runId: string;
	sessionId: string;
	leafId: string | null;
	kind: "prompt" | "controlled" | "full" | "compact" | "checks";
	status: "succeeded" | "failed" | "cancelled" | "interrupted";
	startedAt: number;
	durationMs?: number;
	error?: string;
	steps: HistoryStep[];
	delivery?: DeliveryReport;
}

export interface HistoryPage {
	runs: HistoryRun[];
	next?: string;
	warning?: string;
}
