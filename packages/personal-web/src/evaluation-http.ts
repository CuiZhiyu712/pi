// Validates E1 HTTP inputs and delegates only fixed route data to the evaluation facade.
import type { EvaluationStartRequest } from "./evaluation/api-types.ts";
import { type EvaluationComparisonSelection, parseEvaluationComparisonSelection } from "./evaluation/comparison.ts";
import { type EvaluationIntegration, EvaluationIntegrationError } from "./evaluation/integration.ts";
import { parseEvaluationTaskSet } from "./evaluation/task-set.ts";
import type { EvaluationTaskSet } from "./evaluation/types.ts";
import { isOpikUuid } from "./platforms/opik-evaluation.ts";

/** Exposes only the facade methods that the E1 HTTP routes can call. */
export type EvaluationHttpPort = Pick<
	EvaluationIntegration,
	| "status"
	| "catalog"
	| "versions"
	| "preflight"
	| "createTaskSet"
	| "previewPublication"
	| "publishTaskSet"
	| "reconcilePublication"
	| "start"
	| "list"
	| "get"
	| "cancel"
	| "resume"
	| "finalize"
	| "compare"
	| "settle"
>;

/** Carries one already-decoded host request into strict route validation. */
export interface EvaluationHttpRequest {
	method: string;
	path: string;
	query: URLSearchParams;
	body: unknown;
}

/** Returns one direct DTO or a fixed safe error body for an E1 HTTP request. */
export interface EvaluationHttpResponse {
	status: number;
	body: unknown;
}

type RunAction = "cancel" | "resume" | "finalize";

type EvaluationRoute =
	| { kind: "status" }
	| { kind: "catalog" }
	| { kind: "versions" }
	| { kind: "preflight" }
	| { kind: "task-set-create" }
	| { kind: "task-set-preview" }
	| { kind: "task-set-publish" }
	| { kind: "task-set-reconcile" }
	| { kind: "runs" }
	| { kind: "run-detail"; runId: string }
	| { kind: "run-action"; runId: string; action: RunAction }
	| { kind: "compare" };

class EvaluationHttpError extends Error {
	readonly status: 400 | 404 | 405 | 503;

	constructor(status: 400 | 404 | 405 | 503, message: string) {
		super(message);
		this.name = "EvaluationHttpError";
		this.status = status;
	}
}

const runIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const clientRequestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const hashIdPattern = /^[a-f0-9]{64}$/;

/** Validates a fixed E1 route and maps typed failures without exposing unknown errors. */
export async function dispatchEvaluationHttp(
	request: EvaluationHttpRequest,
	evaluation: EvaluationHttpPort | undefined,
): Promise<EvaluationHttpResponse> {
	try {
		const route = resolveRoute(request.path);
		if (!route) throw new EvaluationHttpError(404, "Unknown evaluation route");
		if (!methodAllowed(route, request.method)) throw new EvaluationHttpError(405, "Method not allowed");
		const query = collectQuery(request.query);

		switch (route.kind) {
			case "status":
				assertQueryKeys(query, []);
				return { status: 200, body: evaluation ? await evaluation.status() : { kind: "disabled" } };
			case "catalog":
				assertQueryKeys(query, []);
				return success(await requireEvaluation(evaluation).catalog());
			case "versions": {
				assertQueryKeys(query, ["datasetId"]);
				const datasetId = requireOpikId(query.get("datasetId"));
				return success(await requireEvaluation(evaluation).versions(datasetId));
			}
			case "preflight": {
				assertQueryKeys(query, []);
				const body = requireBodyKeys(request.body, ["datasetId", "versionId"]);
				const datasetId = requireOpikId(body.datasetId);
				const versionId = requireOpikId(body.versionId);
				return success(await requireEvaluation(evaluation).preflight(datasetId, versionId));
			}
			case "task-set-create": {
				assertQueryKeys(query, []);
				const taskSet = parseTaskSet(request.body);
				return success(await requireEvaluation(evaluation).createTaskSet(taskSet));
			}
			case "task-set-preview": {
				assertQueryKeys(query, []);
				const body = requireBodyKeys(request.body, ["taskSetId"]);
				return success(await requireEvaluation(evaluation).previewPublication(requireHashId(body.taskSetId)));
			}
			case "task-set-publish": {
				assertQueryKeys(query, []);
				const body = requireBodyKeys(request.body, ["taskSetId", "consentId"]);
				return success(
					await requireEvaluation(evaluation).publishTaskSet({
						taskSetId: requireHashId(body.taskSetId),
						consentId: requireHashId(body.consentId),
					}),
				);
			}
			case "task-set-reconcile": {
				assertQueryKeys(query, []);
				const body = requireBodyKeys(request.body, ["taskSetId"]);
				return success(await requireEvaluation(evaluation).reconcilePublication(requireHashId(body.taskSetId)));
			}
			case "runs":
				assertQueryKeys(query, []);
				if (request.method === "GET") return success(await requireEvaluation(evaluation).list());
				if (request.method === "POST") {
					const body = requireBodyKeys(request.body, ["snapshotId", "clientRequestId"]);
					const input: EvaluationStartRequest = {
						snapshotId: requireHashId(body.snapshotId),
						clientRequestId: requireClientRequestId(body.clientRequestId),
					};
					return success(await requireEvaluation(evaluation).start(input));
				}
				throw new EvaluationHttpError(405, "Method not allowed");
			case "run-detail":
				assertQueryKeys(query, []);
				return success(await requireEvaluation(evaluation).get(requireRunId(route.runId)));
			case "run-action": {
				assertQueryKeys(query, []);
				requireBodyKeys(request.body, []);
				const runId = requireRunId(route.runId);
				const port = requireEvaluation(evaluation);
				switch (route.action) {
					case "cancel":
						return success(await port.cancel(runId));
					case "resume":
						return success(await port.resume(runId));
					case "finalize":
						return success(await port.finalize(runId));
					default: {
						const exhaustive: never = route.action;
						throw new Error(`Unexpected evaluation action: ${exhaustive}`);
					}
				}
			}
			case "compare": {
				const selection = parseComparisonQuery(query);
				return success(await requireEvaluation(evaluation).compare(selection));
			}
		}
	} catch (error) {
		if (error instanceof EvaluationHttpError || error instanceof EvaluationIntegrationError)
			return errorResponse(error.status, error.message);
		return errorResponse(500, "Evaluation operation failed");
	}
}

function resolveRoute(path: string): EvaluationRoute | undefined {
	switch (path) {
		case "/api/evaluations/status":
			return { kind: "status" };
		case "/api/evaluations/catalog":
			return { kind: "catalog" };
		case "/api/evaluations/versions":
			return { kind: "versions" };
		case "/api/evaluations/preflight":
			return { kind: "preflight" };
		case "/api/evaluations/task-sets":
			return { kind: "task-set-create" };
		case "/api/evaluations/task-sets/preview":
			return { kind: "task-set-preview" };
		case "/api/evaluations/task-sets/publish":
			return { kind: "task-set-publish" };
		case "/api/evaluations/task-sets/reconcile":
			return { kind: "task-set-reconcile" };
		case "/api/evaluations/runs":
			return { kind: "runs" };
		case "/api/evaluations/compare":
			return { kind: "compare" };
	}
	const actionMatch = path.match(/^\/api\/evaluations\/runs\/(.+)\/(cancel|resume|finalize)$/);
	if (actionMatch) {
		const action = actionMatch[2];
		if (action === "cancel" || action === "resume" || action === "finalize")
			return { kind: "run-action", runId: actionMatch[1]!, action };
	}
	const detailPrefix = "/api/evaluations/runs/";
	if (path.startsWith(detailPrefix)) {
		const runId = path.slice(detailPrefix.length);
		if (!runId.includes("/")) return { kind: "run-detail", runId };
	}
	return undefined;
}

function methodAllowed(route: EvaluationRoute, method: string): boolean {
	if (route.kind === "runs") return method === "GET" || method === "POST";
	if (
		route.kind === "status" ||
		route.kind === "catalog" ||
		route.kind === "versions" ||
		route.kind === "run-detail" ||
		route.kind === "compare"
	)
		return method === "GET";
	return method === "POST";
}

function collectQuery(query: URLSearchParams): Map<string, string> {
	const values = new Map<string, string>();
	for (const [key, value] of query) {
		if (values.has(key)) throw invalidRequest();
		values.set(key, value);
	}
	return values;
}

function assertQueryKeys(query: Map<string, string>, expected: readonly string[]): void {
	if (query.size !== expected.length || expected.some((key) => !query.has(key))) throw invalidRequest();
}

function parseComparisonQuery(query: Map<string, string>): EvaluationComparisonSelection {
	const kind = query.get("kind");
	try {
		if (kind === "single") {
			assertQueryKeys(query, ["kind", "runId"]);
			return parseEvaluationComparisonSelection({ kind, runId: query.get("runId") });
		}
		if (kind === "pair") {
			assertQueryKeys(query, ["kind", "leftRunId", "rightRunId"]);
			return parseEvaluationComparisonSelection({
				kind,
				leftRunId: query.get("leftRunId"),
				rightRunId: query.get("rightRunId"),
			});
		}
	} catch {
		throw invalidRequest();
	}
	throw invalidRequest();
}

function requireBodyKeys(body: unknown, expected: readonly string[]): Record<string, unknown> {
	if (!isRecord(body)) throw invalidRequest();
	const keys = Object.keys(body);
	if (keys.length !== expected.length || expected.some((key) => !Object.hasOwn(body, key))) throw invalidRequest();
	return body;
}

function parseTaskSet(body: unknown): EvaluationTaskSet {
	try {
		return parseEvaluationTaskSet(body);
	} catch {
		throw new EvaluationHttpError(400, "Invalid evaluation task set");
	}
}

function requireOpikId(value: unknown): string {
	if (!isOpikUuid(value)) throw invalidRequest();
	return value;
}

function requireHashId(value: unknown): string {
	if (typeof value !== "string" || !hashIdPattern.test(value)) throw invalidRequest();
	return value;
}

function requireClientRequestId(value: unknown): string {
	if (typeof value !== "string" || !clientRequestIdPattern.test(value)) throw invalidRequest();
	return value;
}

function requireRunId(value: string): string {
	if (!runIdPattern.test(value)) throw new EvaluationHttpError(400, "Evaluation run ID is invalid");
	return value;
}

function requireEvaluation(evaluation: EvaluationHttpPort | undefined): EvaluationHttpPort {
	if (!evaluation) throw new EvaluationHttpError(503, "Evaluation integration is disabled");
	return evaluation;
}

function success(body: unknown): EvaluationHttpResponse {
	return { status: 200, body };
}

function errorResponse(status: number, message: string): EvaluationHttpResponse {
	return { status, body: { error: message } };
}

function invalidRequest(): EvaluationHttpError {
	return new EvaluationHttpError(400, "Invalid evaluation request");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
