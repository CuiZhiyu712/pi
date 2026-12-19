// Project-local agent design, immutable input versions and single-sample trials.
export type FieldRole = "input" | "knowledge" | "preference" | "answer";
export interface DatasetVersion {
	id: string;
	name: string;
	version: number;
	fields: { name: string; role: FieldRole }[];
	rows: Record<string, string>[];
}
export interface AgentDraft {
	name: string;
	instructions: string;
	model: { provider: string; id: string } | null;
	tool: "none" | "lookup";
	inputFormat: "json" | "text";
	outputFormat: "json" | "text";
	maxOutputChars: number;
	timeoutSeconds: number;
	datasetId: string;
	mapping: { field: string; alias: string }[];
}
export interface AgentDesign {
	id: string;
	draft: AgentDraft;
	versions: { version: number; config: AgentDraft }[];
	activeVersion: number | null;
}
export interface TrialResult {
	costUsd?: number;
	lookups?: string[];
	status: "succeeded" | "failed" | "cancelled";
	output: string;
	error?: string;
	durationMs: number;
}
export interface Trial extends TrialResult {
	id: string;
	agentId: string;
	version: number | null;
	config: AgentDraft;
	row: number;
	startedAt: number;
}
export interface StudioPage {
	reports?: BatchReport[];
	revision: string;
	agents: AgentDesign[];
	datasets: DatasetVersion[];
	trials: Trial[];
}

export interface ScoreRule {
	kind: "classification" | "engineering";
	answer: string;
	key: string;
}
export interface Score {
	kind: "correct" | "wrong" | "invalid";
	expected: string;
	actual: string;
}
export interface BatchItem extends TrialResult {
	row: number;
	score: Score;
}
export interface BatchSummary {
	total: number;
	scored: number;
	correct: number;
	failed: number;
	cancelled: number;
	durationMs: number;
	costUsd?: number;
	classes: { label: string; total: number; correct: number }[];
}
export interface BatchReport {
	id: string;
	agentId: string;
	version: number;
	startedAt: number;
	rule: ScoreRule;
	items: BatchItem[];
	summary: BatchSummary;
}

export type Change =
	| { kind: "import"; dataset: Pick<DatasetVersion, "name" | "fields" | "rows"> }
	| { kind: "save"; agentId: string | null; draft: AgentDraft }
	| { kind: "publish"; agentId: string }
	| { kind: "activate"; agentId: string; version: number };
export type StudioRequest = { revision: string } & (
	| Change
	| { kind: "evaluate"; agentId: string; version: number; rule: ScoreRule; confirmModel: boolean }
	| { kind: "regression"; reportId: string; rows: number[]; name: string }
	| {
			kind: "run";
			agentId: string;
			version: number | null;
			row: number;
			confirmModel: boolean;
	  }
);
