// Evaluates bounded prediction files against fixed local ML sources and persists each run.

import { createHash } from "node:crypto";
import { type MlIntegration, MlIntegrationError } from "../integration.ts";
import { MlDataError, type MlDataErrorStatus } from "../types.ts";
import { evaluateMlPredictions } from "./metrics.ts";
import { parseMlEvaluationPredictions } from "./predictions.ts";
import { MlEvaluationRunError, type MlEvaluationRunRecord, MlEvaluationRunStore } from "./run-store.ts";
import type { MlEvaluationResult } from "./types.ts";

const runIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const maxPredictionBytes = 1024 * 1024;
const invalidInputMessage = "Invalid ML evaluation input";
const conflictMessage = "ML evaluation request conflicts with existing run";
const tooLargeMessage = "ML evaluation input exceeds size limit";
const storageMessage = "ML evaluation storage operation failed";
const closingMessage = "ML evaluation service is closing";

type EvaluationSource = Pick<MlIntegration, "dataset" | "annotationVersion">;
type SourceErrorStatus = MlDataErrorStatus | MlIntegrationError["status"];

/** Combines fixed local sources, the deterministic evaluator, and immutable run storage. */
export class MlEvaluationService {
	private readonly store: MlEvaluationRunStore;
	private readonly source: EvaluationSource;
	private closing = false;
	private readonly inFlight = new Set<Promise<unknown>>();

	constructor(agentDir: string, source: EvaluationSource) {
		this.store = new MlEvaluationRunStore(agentDir);
		this.source = source;
	}

	/** Evaluate one prediction file, reusing a saved result when the same run ID is retried. */
	evaluate(runId: string, predictionJson: string): Promise<MlEvaluationRunRecord> {
		return this.track(() => this.evaluateOnce(runId, predictionJson));
	}

	/** Read one saved run without contacting the dataset or annotation source. */
	get(runId: string): Promise<MlEvaluationRunRecord | null> {
		return this.track(() => this.store.read(runId));
	}

	/** Stop accepting work and wait for all accepted reads and evaluations to finish. */
	async settle(): Promise<void> {
		this.closing = true;
		while (this.inFlight.size) await Promise.allSettled([...this.inFlight]);
	}

	private async evaluateOnce(runId: string, predictionJson: string): Promise<MlEvaluationRunRecord> {
		if (!runIdPattern.test(runId)) throw new MlEvaluationRunError(400, invalidInputMessage);
		if (Buffer.byteLength(predictionJson, "utf8") > maxPredictionBytes)
			throw new MlEvaluationRunError(413, tooLargeMessage);

		let predictions: ReturnType<typeof parseMlEvaluationPredictions>;
		try {
			predictions = parseMlEvaluationPredictions(predictionJson);
		} catch {
			throw new MlEvaluationRunError(400, invalidInputMessage);
		}
		const predictionFileSha256 = createHash("sha256").update(predictionJson, "utf8").digest("hex");
		const existing = await this.store.read(runId);
		if (existing) {
			if (
				existing.predictionFileSha256 !== predictionFileSha256 ||
				existing.result.datasetId !== predictions.datasetId ||
				existing.result.annotationVersionId !== predictions.annotationVersionId ||
				existing.result.provenance.kind !== "unknown"
			)
				throw new MlEvaluationRunError(409, conflictMessage);
			return existing;
		}

		let dataset: Awaited<ReturnType<EvaluationSource["dataset"]>>;
		try {
			dataset = await this.source.dataset(predictions.datasetId);
		} catch (error) {
			throw sourceFailure(error);
		}
		let annotationVersion: Awaited<ReturnType<EvaluationSource["annotationVersion"]>>;
		try {
			annotationVersion = await this.source.annotationVersion(
				predictions.datasetId,
				predictions.annotationVersionId,
			);
		} catch (error) {
			throw sourceFailure(error);
		}

		let result: MlEvaluationResult;
		try {
			result = evaluateMlPredictions(dataset, annotationVersion, predictions, { kind: "unknown" });
		} catch {
			throw new MlEvaluationRunError(400, invalidInputMessage);
		}
		try {
			return (await this.store.createOrRead(runId, predictionFileSha256, result)).record;
		} catch (error) {
			if (error instanceof MlEvaluationRunError) throw error;
			throw storageFailure();
		}
	}

	private track<T>(operation: () => Promise<T>): Promise<T> {
		if (this.closing) return Promise.reject(new MlEvaluationRunError(503, closingMessage));
		const promise = Promise.resolve().then(operation);
		this.inFlight.add(promise);
		void promise.finally(() => this.inFlight.delete(promise)).catch(() => {});
		return promise;
	}
}

function sourceFailure(error: unknown): MlEvaluationRunError {
	if (error instanceof MlDataError) return sourceStatusFailure(error.status);
	if (error instanceof MlIntegrationError) return sourceStatusFailure(error.status);
	return storageFailure();
}

function sourceStatusFailure(status: SourceErrorStatus): MlEvaluationRunError {
	switch (status) {
		case 400:
			return new MlEvaluationRunError(400, invalidInputMessage);
		case 404:
			return new MlEvaluationRunError(404, "ML evaluation source not found");
		case 409:
			return new MlEvaluationRunError(409, conflictMessage);
		case 413:
			return new MlEvaluationRunError(413, tooLargeMessage);
		case 500:
			return storageFailure();
		case 503:
			return new MlEvaluationRunError(503, "ML evaluation source unavailable");
	}
}

function storageFailure(): MlEvaluationRunError {
	return new MlEvaluationRunError(500, storageMessage);
}
