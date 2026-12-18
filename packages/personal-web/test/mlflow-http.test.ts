import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { dispatchMlflowHttp, type MlflowHttpPort, type MlflowHttpRequest } from "../src/ml/evaluation/mlflow-http.ts";
import { MlflowIntegrationError } from "../src/ml/evaluation/mlflow-integration.ts";

const evaluationId = randomUUID().toLowerCase();
const targetId = "a".repeat(64);

test("dispatches the exact status and action routes with target identity only", async () => {
	const calls: string[] = [];
	const port: MlflowHttpPort = {
		status: () => ({ kind: "configured", url: "http://127.0.0.1:5000", targetId }),
		prepare: async (runId, requestedTargetId) => {
			calls.push(`prepare:${runId}:${requestedTargetId}`);
			return { kind: "prepared", evaluationId: runId, experimentId: "exp-1", remoteRunId: "run-1" };
		},
		publish: async (runId, requestedTargetId) => {
			calls.push(`publish:${runId}:${requestedTargetId}`);
			return { kind: "confirmed", action: "publish", evaluationId: runId, remoteRunId: "run-1" };
		},
		reconcile: async (runId, requestedTargetId) => {
			calls.push(`reconcile:${runId}:${requestedTargetId}`);
			return { kind: "awaiting_explicit_publish", evaluationId: runId };
		},
	};
	const signal = new AbortController().signal;
	const status = await dispatchMlflowHttp(request("/api/ml/mlflow/status", "GET"), port, signal);
	assert.deepEqual(status, {
		status: 200,
		body: { kind: "configured", url: "http://127.0.0.1:5000", targetId },
	});

	for (const action of ["prepare", "publish", "reconcile"] as const) {
		const result = await dispatchMlflowHttp(
			request(`/api/ml/evaluations/runs/${evaluationId}/mlflow/${action}`, "POST", { targetId }),
			port,
			signal,
		);
		assert.equal(result.status, 200);
		assert.equal(typeof result.body, "object");
	}
	assert.deepEqual(calls, [
		`prepare:${evaluationId}:${targetId}`,
		`publish:${evaluationId}:${targetId}`,
		`reconcile:${evaluationId}:${targetId}`,
	]);
});

test("rejects extra query/body fields and invalid evaluation identities before dispatch", async () => {
	let calls = 0;
	const port: MlflowHttpPort = {
		status: () => ({ kind: "disabled" }),
		prepare: async () => {
			calls++;
			return { kind: "prepared", evaluationId, experimentId: "exp-1", remoteRunId: "run-1" };
		},
		publish: async () => {
			calls++;
			return { kind: "awaiting_explicit_prepare", evaluationId, stage: "intent" };
		},
		reconcile: async () => {
			calls++;
			return { kind: "awaiting_explicit_prepare", evaluationId, stage: "intent" };
		},
	};
	const invalidRequests: MlflowHttpRequest[] = [
		request("/api/ml/mlflow/status?x=1", "GET"),
		request("/api/ml/mlflow/status", "POST"),
		request(`/api/ml/evaluations/runs/not-a-uuid/mlflow/prepare`, "POST", { targetId }),
		request(`/api/ml/evaluations/runs/${evaluationId}/mlflow/publish`, "POST", { targetId, extra: true }),
		request(`/api/ml/evaluations/runs/${evaluationId}/mlflow/reconcile`, "POST", { targetId: "bad" }),
		request(`/api/ml/evaluations/runs/${evaluationId}/mlflow/unknown`, "POST", { targetId }),
		request(`/api/ml/evaluations/runs/${evaluationId}/mlflow/prepare`, "GET", { targetId }),
	];
	for (const input of invalidRequests) {
		const response = await dispatchMlflowHttp(input, port, new AbortController().signal);
		assert.ok(response.status >= 400, `expected rejection for ${input.method} ${input.path}`);
	}
	assert.equal(calls, 0);
});

test("preserves safe integration statuses while hiding unexpected causes", async () => {
	const port: MlflowHttpPort = {
		status: () => ({ kind: "configured", url: "http://localhost:5000", targetId }),
		prepare: async () => {
			throw new MlflowIntegrationError(409, "target_changed");
		},
		publish: async () => {
			throw new Error("C:\\private\\profile\\secret.json");
		},
		reconcile: async () => ({ kind: "cancelled", action: "reconcile", evaluationId }),
	};
	const conflict = await dispatchMlflowHttp(
		request(`/api/ml/evaluations/runs/${evaluationId}/mlflow/prepare`, "POST", { targetId }),
		port,
		new AbortController().signal,
	);
	assert.equal(conflict.status, 409);
	assert.deepEqual(conflict.body, {
		error: "MLflow target changed; reload the workbench",
		code: "target_changed",
	});
	const genericConflict = await dispatchMlflowHttp(
		request(`/api/ml/evaluations/runs/${evaluationId}/mlflow/prepare`, "POST", { targetId }),
		{
			...port,
			prepare: async () => {
				throw new MlflowIntegrationError(409);
			},
		},
		new AbortController().signal,
	);
	assert.equal(genericConflict.status, 409);
	assert.deepEqual(genericConflict.body, { error: "MLflow operation failed" });
	const failed = await dispatchMlflowHttp(
		request(`/api/ml/evaluations/runs/${evaluationId}/mlflow/publish`, "POST", { targetId }),
		port,
		new AbortController().signal,
	);
	assert.equal(failed.status, 500);
	assert.deepEqual(failed.body, { error: "MLflow operation failed" });
	assert.ok(!JSON.stringify(failed.body).includes("secret.json"));
});

test("returns disabled status without a port and rejects actions", async () => {
	const status = await dispatchMlflowHttp(
		request("/api/ml/mlflow/status", "GET"),
		undefined,
		new AbortController().signal,
	);
	assert.deepEqual(status, { status: 200, body: { kind: "disabled" } });
	const action = await dispatchMlflowHttp(
		request(`/api/ml/evaluations/runs/${evaluationId}/mlflow/prepare`, "POST", { targetId }),
		undefined,
		new AbortController().signal,
	);
	assert.equal(action.status, 503);
});

function request(path: string, method: string, body?: unknown): MlflowHttpRequest {
	const queryIndex = path.indexOf("?");
	const requestPath = queryIndex < 0 ? path : path.slice(0, queryIndex);
	const query = new URLSearchParams(queryIndex < 0 ? "" : path.slice(queryIndex + 1));
	return { method, path: requestPath, query, body };
}
