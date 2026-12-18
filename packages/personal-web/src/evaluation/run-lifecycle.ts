// Defines the local and Opik lifecycle services owned by one evaluation controller.

import type { EvaluationExperimentFinalizer } from "./experiment-finalization.ts";
import type { EvaluationExperimentPreparer } from "./experiment-preparation.ts";
import type { EvaluationRunItemResultPublisher } from "./run-item-results.ts";
import type { EvaluationTarget } from "./types.ts";

/** Selects local-only execution or explicit Opik preparation and result publication. */
export type EvaluationRunLifecycle =
	| { kind: "local" }
	| {
			kind: "opik";
			target: EvaluationTarget;
			preparer: Pick<EvaluationExperimentPreparer, "prepare" | "reconcile">;
			publisher: Pick<EvaluationRunItemResultPublisher, "publish" | "reconcile">;
			finalizer: Pick<EvaluationExperimentFinalizer, "finalize" | "reconcile">;
	  };
