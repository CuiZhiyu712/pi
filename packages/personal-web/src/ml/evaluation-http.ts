// Validates local ML evaluation HTTP requests and projects fixed safe responses.

import { MlEvaluationRunError, type MlEvaluationRunRecord } from "./evaluation/run-store.ts";
import type { MlEvaluationService } from "./evaluation/service.ts";

/** Exposes only the evaluation methods the local HTTP routes may call. */
export type MlEvaluationHttpPort = Pick<MlEvaluationService, "evaluate" | "get">;

interface MlEvaluationHttpRequest {
	method: string;
	path: string;
	query: URLSearchParams;
	body: unknown;
}

interface MlEvaluationHttpResponse {
	status: number;
	body: unknown;
}

type MlEvaluationRoute = { kind: "runs" } | { kind: "run-detail"; runId: string };

class MlEvaluationHttpError extends Error {
	readonly status: 400 | 404 | 405 | 503;

	constructor(status: 400 | 404 | 405 | 503, message: string) {
		super(message);
		this.name = "MlEvaluationHttpError";
		this.status = status;
	}
}

const runIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Validates and dispatches the two fixed local ML evaluation routes. */
export async function dispatchMlEvaluationHttp(
	request: MlEvaluationHttpRequest,
	evaluation: MlEvaluationHttpPort | undefined,
): Promise<MlEvaluationHttpResponse> {
	try {
		const route = resolveRoute(request.path);
		if (!route) throw new MlEvaluationHttpError(404, "Unknown ML evaluation route");
		if (route.kind === "runs" ? request.method !== "POST" : request.method !== "GET")
			throw new MlEvaluationHttpError(405, "Method not allowed");
		assertNoQuery(request.query);

		switch (route.kind) {
			case "runs": {
				const body = requireCreateBody(request.body);
				return success(await requireEvaluation(evaluation).evaluate(body.runId, body.predictionJson));
			}
			case "run-detail": {
				if (request.body !== undefined) throw invalidRequest();
				const runId = requireRunId(route.runId);
				const record = await requireEvaluation(evaluation).get(runId);
				if (record === null) throw new MlEvaluationHttpError(404, "ML evaluation run not found");
				return success(record);
			}
			default: {
				const exhaustive: never = route;
				throw new Error(`Unexpected ML evaluation route: ${exhaustive}`);
			}
		}
	} catch (error) {
		if (error instanceof MlEvaluationHttpError || error instanceof MlEvaluationRunError)
			return errorResponse(error.status, error.message);
		return errorResponse(500, "ML evaluation operation failed");
	}
}

function resolveRoute(path: string): MlEvaluationRoute | undefined {
	if (path === "/api/ml/evaluations/runs") return { kind: "runs" };
	const prefix = "/api/ml/evaluations/runs/";
	if (!path.startsWith(prefix)) return undefined;
	const runId = path.slice(prefix.length);
	if (runId.includes("/")) return undefined;
	return { kind: "run-detail", runId };
}

function assertNoQuery(query: URLSearchParams): void {
	const keys = new Set<string>();
	for (const [key] of query) {
		if (keys.has(key)) throw invalidRequest();
		keys.add(key);
	}
	if (keys.size !== 0) throw invalidRequest();
}

function requireCreateBody(body: unknown): { runId: string; predictionJson: string } {
	if (body === null || typeof body !== "object" || Array.isArray(body)) throw invalidRequest();
	// TypeScript does not infer a string index from the wire object guard.
	const fields = body as Record<string, unknown>;
	const keys = Object.keys(fields);
	if (keys.length !== 2 || !Object.hasOwn(fields, "runId") || !Object.hasOwn(fields, "predictionJson"))
		throw invalidRequest();
	if (typeof fields.runId !== "string" || !runIdPattern.test(fields.runId)) throw invalidRequest();
	if (typeof fields.predictionJson !== "string") throw invalidRequest();
	return { runId: fields.runId, predictionJson: fields.predictionJson };
}

function requireRunId(runId: string): string {
	if (!runIdPattern.test(runId)) throw invalidRequest();
	return runId;
}

function requireEvaluation(evaluation: MlEvaluationHttpPort | undefined): MlEvaluationHttpPort {
	if (!evaluation) throw new MlEvaluationHttpError(503, "Local ML evaluation is disabled");
	return evaluation;
}

function success(record: MlEvaluationRunRecord): MlEvaluationHttpResponse {
	return { status: 200, body: record };
}

function errorResponse(status: number, message: string): MlEvaluationHttpResponse {
	return { status, body: { error: message } };
}

function invalidRequest(): MlEvaluationHttpError {
	return new MlEvaluationHttpError(400, "Invalid ML evaluation request");
}
