// The host must explicitly decide each individual filesystem change or shell command.
export interface Proposal {
	kind: "write" | "edit" | "command" | "external";
	toolCallId: string;
	cwd: string;
	target: string;
	preview: string;
}

export type Decision = "approved" | "denied" | "expired" | "cancelled";

export interface ToolOutcome {
	proposal: Proposal;
	decision?: Decision;
	status: "passed" | "failed" | "denied" | "cancelled" | "expired" | "timeout";
	output: string;
	exitCode?: number;
	before?: string;
	after?: string;
}

export interface ToolControl {
	approve: (proposal: Proposal, signal: AbortSignal | undefined) => Promise<Decision>;
	record: (outcome: ToolOutcome) => void;
}
