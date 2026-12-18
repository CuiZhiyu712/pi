// Validates exact MLflow workbench routes and returns safe operation DTOs.

import { MlflowIntegrationError, type MlflowOperationDTO, type MlflowStatusDTO } from "./mlflow-integration.ts";

/** Exposes only the captured MLflow status and its three explicit actions. */
export interface MlflowHttpPort {
	status(): MlflowStatusDTO;
	prepare(evaluationId: string, targetId: string, signal: AbortSignal): Promise<MlflowOperationDTO>;
	publish(evaluationId: string, targetId: string, signal: AbortSignal): Promise<MlflowOperationDTO>;
	reconcile(evaluationId: string, targetId: string, signal: AbortSignal): Promise<MlflowOperationDTO>;
}

/** Carries a decoded host request into strict route validation. */
export interface MlflowHttpRequest {
	method: string;
	path: string;
	query: URLSearchParams;
	body: unknown;
}

/** Returns one safe DTO or a fixed error response for an MLflow route. */
export interface MlflowHttpResponse {
	status: number;
	body: unknown;
}

type MlflowRoute =
	| { kind: "status" }
	| { kind: "action"; evaluationId: string; action: "prepare" | "publish" | "reconcile" };

const evaluationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const targetIdPattern = /^[a-f0-9]{64}$/;
const targetChangedMessage = "MLflow target changed; reload the workbench";

/** Validates an exact route, query, method, and action body before dispatch. */
export async function dispatchMlflowHttp(
	request: MlflowHttpRequest,
	port: MlflowHttpPort | undefined,
	signal: AbortSignal,
): Promise<MlflowHttpResponse> {
	try {
		const route = resolveRoute(request.path);
		if (!route) return errorResponse(404, "Unknown MLflow route");
		if (route.kind === "status" ? request.method !== "GET" : request.method !== "POST")
			return errorResponse(405, "Method not allowed");
		if (request.query.size !== 0) return invalidRequest();
		if (route.kind === "status") {
			if (request.body !== undefined) return invalidRequest();
			return { status: 200, body: port?.status() ?? { kind: "disabled" } };
		}
		const targetId = requireTargetId(request.body);
		if (!port) return errorResponse(503, "MLflow is not configured");
		switch (route.action) {
			case "prepare":
				return success(await port.prepare(route.evaluationId, targetId, signal));
			case "publish":
				return success(await port.publish(route.evaluationId, targetId, signal));
			case "reconcile":
				return success(await port.reconcile(route.evaluationId, targetId, signal));
		}
	} catch (error) {
		if (error instanceof MlflowHttpError) return errorResponse(error.status, error.message);
		if (error instanceof MlflowIntegrationError) {
			if (error.status === 409 && error.kind === "target_changed")
				return { status: 409, body: { error: targetChangedMessage, code: "target_changed" } };
			return errorResponse(error.status, safeMessage(error));
		}
		return errorResponse(500, "MLflow operation failed");
	}
}

function resolveRoute(path: string): MlflowRoute | undefined {
	if (path === "/api/ml/mlflow/status") return { kind: "status" };
	const match = /^\/api\/ml\/evaluations\/runs\/([^/]+)\/mlflow\/([^/]+)$/.exec(path);
	if (!match) return undefined;
	const evaluationId = match[1]!;
	if (!evaluationIdPattern.test(evaluationId)) throw new MlflowHttpError(400);
	const action = match[2];
	if (action !== "prepare" && action !== "publish" && action !== "reconcile") return undefined;
	return { kind: "action", evaluationId, action };
}

function requireTargetId(body: unknown): string {
	if (body === null || typeof body !== "object" || Array.isArray(body)) throw new MlflowHttpError(400);
	const fields = body as Record<string, unknown>;
	const keys = Object.keys(fields);
	if (keys.length !== 1 || !Object.hasOwn(fields, "targetId")) throw new MlflowHttpError(400);
	if (typeof fields.targetId !== "string" || !targetIdPattern.test(fields.targetId)) throw new MlflowHttpError(400);
	return fields.targetId;
}

function success(body: MlflowOperationDTO): MlflowHttpResponse {
	return { status: 200, body };
}

function invalidRequest(): MlflowHttpResponse {
	return errorResponse(400, "Invalid MLflow request");
}

function errorResponse(status: number, message: string): MlflowHttpResponse {
	return { status, body: { error: message } };
}

function safeMessage(error: MlflowIntegrationError): string {
	return error.kind === "target_changed" ? targetChangedMessage : error.message;
}

class MlflowHttpError extends Error {
	readonly status = 400;

	constructor(status: 400) {
		super("Invalid MLflow request");
		this.name = "MlflowHttpError";
		this.status = status;
	}
}
