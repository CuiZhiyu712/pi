// Captures one MLflow target and composes preparation with result publication.

import { type MlflowConfig, readMlflowConfig } from "./mlflow-config.ts";
import { MlflowResultPublicationError, MlflowResultPublisher } from "./mlflow-result-publication.ts";
import { MlflowRunPreparationError, MlflowRunPreparer } from "./mlflow-run-preparation.ts";

/** Describes the configuration-only status shown by the workbench. */
export type MlflowStatusDTO =
	| { kind: "configured"; url: string; targetId: string }
	| { kind: "disabled" }
	| { kind: "unavailable" };

/** Describes a safe preparation, publication, or reconciliation result. */
export type MlflowOperationDTO =
	| { kind: "prepared"; evaluationId: string; experimentId: string; remoteRunId: string }
	| { kind: "confirmed"; action: "publish" | "reconcile"; evaluationId: string; remoteRunId: string }
	| { kind: "awaiting_explicit_prepare"; evaluationId: string; stage: "intent" | "experiment" | "run" }
	| { kind: "awaiting_explicit_publish"; evaluationId: string }
	| { kind: "cancelled"; action: "prepare" | "publish" | "reconcile"; evaluationId: string }
	| {
			kind: "outcome_unknown";
			action: "prepare" | "publish" | "reconcile";
			evaluationId: string;
			stage: "experiment" | "run" | "preparation" | "write" | "verification";
	  };

/** Carries a fixed safe HTTP status without exposing local or remote details. */
export class MlflowIntegrationError extends Error {
	readonly status: 400 | 404 | 409 | 500 | 503;
	readonly kind: "target_changed" | "operation_failed";

	constructor(status: 400 | 404 | 409 | 500 | 503, kind: "target_changed" | "operation_failed" = "operation_failed") {
		super(kind === "target_changed" ? "MLflow target changed; reload the workbench" : "MLflow operation failed");
		this.name = "MlflowIntegrationError";
		this.status = status;
		this.kind = kind;
	}
}

type CapturedConfiguration =
	| { kind: "configured"; config: MlflowConfig }
	| { kind: "disabled" }
	| { kind: "unavailable" };

/** Owns the captured MLflow target and exposes only the explicit B/C3 actions. */
export class MlflowIntegration {
	private readonly configuration: CapturedConfiguration;
	private readonly preparer: MlflowRunPreparer | undefined;
	private readonly publisher: MlflowResultPublisher | undefined;

	private constructor(agentDir: string, configuration: CapturedConfiguration) {
		this.configuration = configuration;
		if (configuration.kind === "configured") {
			this.preparer = new MlflowRunPreparer(agentDir);
			this.publisher = new MlflowResultPublisher(agentDir);
		}
	}

	/** Captures profile configuration once for this server lifetime. */
	static async create(agentDir: string): Promise<MlflowIntegration> {
		try {
			const config = await readMlflowConfig(agentDir);
			return new MlflowIntegration(agentDir, config ? { kind: "configured", config } : { kind: "disabled" });
		} catch {
			return new MlflowIntegration(agentDir, { kind: "unavailable" });
		}
	}

	/** Returns captured configuration without contacting MLflow. */
	status(): MlflowStatusDTO {
		switch (this.configuration.kind) {
			case "configured":
				return {
					kind: "configured",
					url: this.configuration.config.url,
					targetId: this.configuration.config.targetId,
				};
			case "disabled":
				return { kind: "disabled" };
			case "unavailable":
				return { kind: "unavailable" };
		}
	}

	/** Prepares the local evaluation's remote experiment and run after target confirmation. */
	async prepare(evaluationId: string, targetId: string, signal: AbortSignal): Promise<MlflowOperationDTO> {
		const { config, preparer } = this.requireTarget(targetId);
		try {
			const result = await preparer.prepare({ evaluationId, baseUrl: config.url, signal });
			switch (result.kind) {
				case "prepared":
					return result;
				case "cancelled":
					return { kind: "cancelled", action: "prepare", evaluationId };
				case "outcome_unknown":
					return { kind: "outcome_unknown", action: "prepare", evaluationId, stage: result.stage };
			}
		} catch (error) {
			throw projectIntegrationError(error);
		}
	}

	/** Publishes the stored fixed result after target confirmation. */
	async publish(evaluationId: string, targetId: string, signal: AbortSignal): Promise<MlflowOperationDTO> {
		const { config, publisher } = this.requireTarget(targetId);
		try {
			const result = await publisher.publish({ evaluationId, baseUrl: config.url, signal });
			return projectPublication("publish", evaluationId, result);
		} catch (error) {
			throw projectIntegrationError(error);
		}
	}

	/** Reconciles local publication state without initiating a remote write. */
	async reconcile(evaluationId: string, targetId: string, signal: AbortSignal): Promise<MlflowOperationDTO> {
		const { config, publisher } = this.requireTarget(targetId);
		try {
			const result = await publisher.reconcile({ evaluationId, baseUrl: config.url, signal });
			return projectPublication("reconcile", evaluationId, result);
		} catch (error) {
			throw projectIntegrationError(error);
		}
	}

	/** Stops new facade actions and waits for both existing B/C3 operations to settle. */
	async settle(): Promise<void> {
		const results = await Promise.allSettled([
			this.preparer?.settle() ?? Promise.resolve(),
			this.publisher?.settle() ?? Promise.resolve(),
		]);
		const failed = results.find((result) => result.status === "rejected");
		if (failed?.status === "rejected") throw failed.reason;
	}

	private requireTarget(targetId: string): {
		config: MlflowConfig;
		preparer: MlflowRunPreparer;
		publisher: MlflowResultPublisher;
	} {
		if (this.configuration.kind !== "configured" || !this.preparer || !this.publisher)
			throw new MlflowIntegrationError(503);
		if (targetId !== this.configuration.config.targetId) throw new MlflowIntegrationError(409, "target_changed");
		return { config: this.configuration.config, preparer: this.preparer, publisher: this.publisher };
	}
}

function projectPublication(
	action: "publish" | "reconcile",
	evaluationId: string,
	result: Awaited<ReturnType<MlflowResultPublisher["publish"]>>,
): MlflowOperationDTO {
	switch (result.kind) {
		case "confirmed":
			return { kind: "confirmed", action, evaluationId, remoteRunId: result.remoteRunId };
		case "awaiting_explicit_prepare":
			return { kind: "awaiting_explicit_prepare", evaluationId, stage: result.stage };
		case "awaiting_explicit_publish":
			return { kind: "awaiting_explicit_publish", evaluationId };
		case "cancelled":
			return { kind: "cancelled", action, evaluationId };
		case "outcome_unknown":
			return { kind: "outcome_unknown", action, evaluationId, stage: result.stage };
	}
}

function projectIntegrationError(error: unknown): MlflowIntegrationError {
	if (error instanceof MlflowRunPreparationError || error instanceof MlflowResultPublicationError)
		return new MlflowIntegrationError(error.status);
	return new MlflowIntegrationError(500);
}
