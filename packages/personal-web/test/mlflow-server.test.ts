import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { MlflowHttpPort } from "../src/ml/evaluation/mlflow-http.ts";
import { MlflowIntegrationError } from "../src/ml/evaluation/mlflow-integration.ts";
import type { WorkbenchHttpPort } from "../src/server.ts";
import { startServer } from "../src/server.ts";
import type { WorkbenchSnapshot } from "../src/shared.ts";

const evaluationId = "11111111-1111-4111-8111-111111111111";
const targetId = "a".repeat(64);

test("dispatches MLflow evaluation subroutes before the existing evaluation catch-all", async () => {
	const root = await mkdtemp(join(tmpdir(), "personal-agent-mlflow-server-"));
	let prepareCalls = 0;
	let settled = false;
	const mlflow: MlflowHttpPort & { settle(): Promise<void> } = {
		status: () => ({ kind: "configured", url: "http://127.0.0.1:5000", targetId }),
		prepare: async (runId, requestedTargetId) => {
			assert.equal(runId, evaluationId);
			if (requestedTargetId !== targetId) throw new MlflowIntegrationError(409, "target_changed");
			prepareCalls++;
			return { kind: "prepared", evaluationId: runId, experimentId: "exp-1", remoteRunId: "run-1" };
		},
		publish: async () => ({ kind: "awaiting_explicit_prepare", evaluationId, stage: "intent" }),
		reconcile: async () => ({ kind: "awaiting_explicit_prepare", evaluationId, stage: "intent" }),
		settle: async () => {
			settled = true;
		},
	};
	const host = await startServer({
		service: fakeWorkbench(),
		mlflow,
		port: 0,
		publicDir: root,
	});
	try {
		const response = await post(host.url, `/api/ml/evaluations/runs/${evaluationId}/mlflow/prepare`, { targetId });
		assert.equal(response.status, 200, await response.clone().text());
		assert.deepEqual(await response.json(), {
			kind: "prepared",
			evaluationId,
			experimentId: "exp-1",
			remoteRunId: "run-1",
		});
		assert.equal(prepareCalls, 1);

		const status = await fetch(`${host.url}/api/ml/mlflow/status`);
		assert.equal(status.status, 200);
		assert.deepEqual(await status.json(), {
			kind: "configured",
			url: "http://127.0.0.1:5000",
			targetId,
		});
		const changedTarget = await post(host.url, `/api/ml/evaluations/runs/${evaluationId}/mlflow/prepare`, {
			targetId: "b".repeat(64),
		});
		assert.equal(changedTarget.status, 409);
		assert.deepEqual(await changedTarget.json(), {
			error: "MLflow target changed; reload the workbench",
			code: "target_changed",
		});
		assert.equal(prepareCalls, 1);

		const oversized = await post(host.url, `/api/ml/evaluations/runs/${evaluationId}/mlflow/publish`, {
			targetId,
			padding: "x".repeat(17 * 1024),
		});
		assert.equal(oversized.status, 413);
		assert.equal(prepareCalls, 1);
	} finally {
		await host.close();
		await rm(root, { recursive: true, force: true });
	}
	assert.equal(settled, true);
});

test("aborts an accepted MLflow request when its browser connection closes", async () => {
	const root = await mkdtemp(join(tmpdir(), "personal-agent-mlflow-abort-"));
	let settleCalled = false;
	let resolveStarted: ((signal: AbortSignal) => void) | undefined;
	let resolveAborted: (() => void) | undefined;
	const started = new Promise<AbortSignal>((resolve) => {
		resolveStarted = resolve;
	});
	const aborted = new Promise<void>((resolve) => {
		resolveAborted = resolve;
	});
	const mlflow: MlflowHttpPort & { settle(): Promise<void> } = {
		status: () => ({ kind: "configured", url: "http://127.0.0.1:5000", targetId }),
		prepare: async (runId, _requestedTargetId, signal) => {
			resolveStarted?.(signal);
			return new Promise((resolve) => {
				signal.addEventListener(
					"abort",
					() => {
						resolveAborted?.();
						resolve({ kind: "cancelled", action: "prepare", evaluationId: runId });
					},
					{ once: true },
				);
			});
		},
		publish: async () => ({ kind: "awaiting_explicit_prepare", evaluationId, stage: "intent" }),
		reconcile: async () => ({ kind: "awaiting_explicit_prepare", evaluationId, stage: "intent" }),
		settle: async () => {
			settleCalled = true;
		},
	};
	const host = await startServer({ service: fakeWorkbench(), mlflow, port: 0, publicDir: root });
	try {
		const clientController = new AbortController();
		const response = fetch(`${host.url}/api/ml/evaluations/runs/${evaluationId}/mlflow/prepare`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: host.url },
			body: JSON.stringify({ targetId }),
			signal: clientController.signal,
		}).catch(() => undefined);
		const signal = await started;
		clientController.abort();
		const observed = await Promise.race([
			aborted.then(() => true),
			new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 500)),
		]);
		assert.equal(observed, true);
		assert.equal(signal.aborted, true);
		await response;
	} finally {
		await host.close();
		await rm(root, { recursive: true, force: true });
	}
	assert.equal(settleCalled, true);
});

function fakeWorkbench(): WorkbenchHttpPort {
	const snapshot: WorkbenchSnapshot = {
		epoch: "epoch",
		revision: 0,
		workspace: { path: "C:\\work", name: "work", readOnly: true },
		activeSessionId: "session",
		sessions: [],
		models: [],
		selectedModel: null,
		isStreaming: false,
		run: { kind: "idle" },
		isMutating: false,
		recoveryWarning: null,
		projectionVersion: 0,
		branch: { leafId: null, entries: [] },
		messages: [],
		trace: [],
		error: null,
		roadmap: [],
	};
	return {
		snapshot: () => snapshot,
		subscribe: () => () => {},
		dispose: async () => {},
		abort: async () => {},
		newSession: async () => {},
		selectSession: async () => {},
		prompt: () => {},
		branch: async () => {},
		fork: async () => {},
		compact: async () => {},
		setModel: async () => {},
		rename: async () => {},
	};
}

function post(url: string, path: string, body: unknown): Promise<Response> {
	return fetch(`${url}${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: url },
		body: JSON.stringify(body),
	});
}
