// Defines the isolated evaluation runner boundary and exact-match v1 scoring.
import type { EvaluationSampleValidation } from "./types.ts";

export type EvaluationRunnerOutcome =
	| { kind: "result"; output: string }
	| { kind: "task_failed"; code: "invalid_input" | "output_too_large" }
	| {
			kind: "infrastructure_failed";
			code: "runner_initialization_failed" | "provider_failed" | "cleanup_failed";
	  }
	| { kind: "cancelled" };

export interface EvaluationRunnerRequest {
	sampleId: string;
	input: string;
	signal: AbortSignal;
}

export interface EvaluationRunner {
	run(request: EvaluationRunnerRequest): Promise<EvaluationRunnerOutcome>;
}

export type ExactMatchEvaluation =
	| { kind: "scored"; score: 0 | 1 }
	| { kind: "task_failed"; code: "invalid_input" | "output_too_large" }
	| {
			kind: "infrastructure_failed";
			code: "runner_initialization_failed" | "provider_failed" | "cleanup_failed";
	  }
	| { kind: "cancelled" };

/** Scores a valid prediction by strict string equality and leaves failures unscored. */
export function evaluateExactMatch(
	validation: EvaluationSampleValidation,
	outcome: EvaluationRunnerOutcome,
): ExactMatchEvaluation {
	if (validation.kind === "invalid_input") return { kind: "task_failed", code: "invalid_input" };
	if (outcome.kind !== "result") return outcome;
	return { kind: "scored", score: outcome.output === validation.expectedOutput ? 1 : 0 };
}
