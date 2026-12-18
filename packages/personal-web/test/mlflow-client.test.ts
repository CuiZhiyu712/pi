import assert from "node:assert/strict";
import { test } from "node:test";
import type { MlflowOperationDTO, MlflowStatusDTO } from "../src/ml/evaluation/mlflow-integration.ts";
import { MlflowClientController, type MlflowClientStorage } from "../src/mlflow-client.ts";

const runA = "11111111-1111-4111-8111-111111111111";
const runB = "22222222-2222-4222-8222-222222222222";
const runC = "33333333-3333-4333-8333-333333333333";
const targetId = "a".repeat(64);
const recoveryKey = "personal-agent:mlflow:recovery:v1";

test("refresh reads configuration only and never starts a remote action", async () => {
	const calls: { path: string; method: string }[] = [];
	const controller = createController(new MemoryStorage(), { runId: runA }, async (input, init) => {
		calls.push({ path: String(input), method: init?.method ?? "GET" });
		return jsonResponse({ kind: "configured", url: "http://127.0.0.1:5000", targetId });
	});
	await controller.refreshStatus();
	assert.deepEqual(calls, [{ path: "/api/ml/mlflow/status", method: "GET" }]);
	assert.deepEqual(controller.state.status, { kind: "configured", url: "http://127.0.0.1:5000", targetId });
	assert.equal(controller.state.result, undefined);
});

test("saves the minimal target-bound recovery pointer before prepare and never sends a URL", async () => {
	const storage = new MemoryStorage();
	const order: string[] = [];
	const controller = createController(
		storage,
		{ runId: runA },
		async (input, init) => {
			if (String(input) === "/api/ml/mlflow/status") return jsonResponse(configuredStatus());
			order.push("request");
			assert.deepEqual(JSON.parse(storage.getItem(recoveryKey) ?? "null"), {
				schemaVersion: 1,
				kind: "mlflow_recovery",
				evaluationId: runA,
				targetId,
			});
			assert.equal(String(input), `/api/ml/evaluations/runs/${runA}/mlflow/prepare`);
			assert.equal(init?.method, "POST");
			assert.deepEqual(JSON.parse(String(init?.body)), { targetId });
			return jsonResponse({ kind: "prepared", evaluationId: runA, experimentId: "exp-1", remoteRunId: "run-1" });
		},
		() => order.push("storage"),
	);
	await controller.refreshStatus();
	assert.equal(controller.state.error, "");
	assert.deepEqual(controller.state.status, configuredStatus());
	assert.equal(controller.state.currentRunId, runA);
	assert.equal(controller.canPrepare, true);
	order.length = 0;
	await controller.prepare();
	assert.deepEqual(order, ["storage", "request"]);
	assert.equal(controller.state.operation.kind, "idle");
	assert.deepEqual(controller.state.result, {
		kind: "prepared",
		evaluationId: runA,
		experimentId: "exp-1",
		remoteRunId: "run-1",
	});
	assert.ok(controller.canPublish);
});

test("unknown publication keeps its pointer and requires explicit read-only reconciliation", async () => {
	const storage = new MemoryStorage();
	const results: MlflowOperationDTO[] = [
		{ kind: "outcome_unknown", action: "publish", evaluationId: runA, stage: "write" },
		{ kind: "confirmed", action: "reconcile", evaluationId: runA, remoteRunId: "run-1" },
	];
	const methods: string[] = [];
	const controller = createController(storage, { runId: runA }, async (input, init) => {
		const path = String(input);
		methods.push(path);
		if (path === "/api/ml/mlflow/status") return jsonResponse(configuredStatus());
		const result = results.shift();
		assert.ok(result);
		assert.equal(init?.method, "POST");
		return jsonResponse(result);
	});
	await controller.refreshStatus();
	await controller.publish();
	assert.equal(controller.state.result?.kind, "outcome_unknown");
	assert.ok(storage.getItem(recoveryKey));
	assert.equal(controller.canPublish, false);
	assert.equal(controller.canReconcile, true);
	await controller.publish();
	assert.deepEqual(methods, ["/api/ml/mlflow/status", `/api/ml/evaluations/runs/${runA}/mlflow/publish`]);

	await controller.reconcile();
	assert.deepEqual(methods, [
		"/api/ml/mlflow/status",
		`/api/ml/evaluations/runs/${runA}/mlflow/publish`,
		`/api/ml/evaluations/runs/${runA}/mlflow/reconcile`,
	]);
	assert.equal(storage.getItem(recoveryKey), null);
	assert.deepEqual(controller.state.result, {
		kind: "confirmed",
		action: "reconcile",
		evaluationId: runA,
		remoteRunId: "run-1",
	});
});

test("a server-cancelled action keeps its pointer until explicit reconciliation", async () => {
	const storage = new MemoryStorage();
	const controller = createController(storage, { runId: runA }, async (input) => {
		if (String(input) === "/api/ml/mlflow/status") return jsonResponse(configuredStatus());
		return jsonResponse({ kind: "cancelled", action: "prepare", evaluationId: runA });
	});
	await controller.refreshStatus();
	await controller.prepare();
	assert.equal(controller.state.result?.kind, "cancelled");
	assert.ok(storage.getItem(recoveryKey));
	assert.equal(controller.canPublish, false);
	assert.equal(controller.canReconcile, true);
});

test("keeps a safe HTTP status and pointer when the captured target rejects an action", async () => {
	const storage = new MemoryStorage();
	const controller = createController(storage, { runId: runA }, async (input) => {
		if (String(input) === "/api/ml/mlflow/status") return jsonResponse(configuredStatus());
		return jsonResponse({ error: "private server detail" }, 409);
	});
	await controller.refreshStatus();
	await controller.prepare();
	assert.match(controller.state.error, /HTTP 409/);
	assert.ok(!controller.state.error.includes("private server detail"));
	assert.ok(storage.getItem(recoveryKey));
	assert.equal(controller.canPrepare, false);
	assert.equal(controller.canReconcile, true);
});

test("restored pointers allow reconcile only until the user explicitly checks the target", async () => {
	const storage = new MemoryStorage();
	storage.setItem(
		recoveryKey,
		JSON.stringify({ schemaVersion: 1, kind: "mlflow_recovery", evaluationId: runA, targetId }),
	);
	const controller = createController(storage, { runId: runA }, async (_input, _init) =>
		jsonResponse(configuredStatus()),
	);
	await controller.refreshStatus();
	assert.equal(controller.canPrepare, false);
	assert.equal(controller.canPublish, false);
	assert.equal(controller.canReconcile, true);
});

test("storage write failure blocks writes but does not block read-only reconciliation", async () => {
	const storage = new MemoryStorage();
	storage.failWrites = true;
	let posts = 0;
	const controller = createController(storage, { runId: runA }, async (input, init) => {
		if (String(input) === "/api/ml/mlflow/status") return jsonResponse(configuredStatus());
		posts++;
		assert.equal(init?.method, "POST");
		return jsonResponse({ kind: "awaiting_explicit_prepare", evaluationId: runA, stage: "intent" });
	});
	await controller.refreshStatus();
	await controller.prepare();
	assert.equal(posts, 0);
	await controller.reconcile();
	assert.equal(posts, 1);
	assert.equal(controller.state.result?.kind, "awaiting_explicit_prepare");
});

test("inline recovery replacement confirmation can cancel or explicitly continue", async () => {
	const storage = new MemoryStorage();
	storage.setItem(
		recoveryKey,
		JSON.stringify({ schemaVersion: 1, kind: "mlflow_recovery", evaluationId: runA, targetId }),
	);
	let posts = 0;
	const order: string[] = [];
	const controller = createController(
		storage,
		{ runId: runB },
		async (_input, init) => {
			if (init?.method !== "GET") {
				posts++;
				order.push("request");
				return jsonResponse({ kind: "prepared", evaluationId: runB, experimentId: "exp-2", remoteRunId: "run-2" });
			}
			return jsonResponse(configuredStatus());
		},
		() => order.push("storage"),
	);
	await controller.refreshStatus();
	await controller.prepare();
	assert.deepEqual(controller.state.replacementConfirmation, {
		kind: "replace_recovery",
		phase: "awaiting_confirmation",
		previousEvaluationId: runA,
		previousTargetId: targetId,
		evaluationId: runB,
		targetId,
		action: "prepare",
		selectionSequence: 0,
	});
	assert.equal(posts, 0);
	assert.equal(readRecoveryEvaluationId(storage), runA);
	controller.cancelRecoveryReplacement();
	assert.equal(controller.state.replacementConfirmation, undefined);
	assert.equal(readRecoveryEvaluationId(storage), runA);
	assert.equal(posts, 0);

	await controller.prepare();
	await controller.confirmRecoveryReplacement();
	assert.equal(posts, 1);
	assert.deepEqual(order, ["storage", "request"]);
	assert.equal(readRecoveryEvaluationId(storage), runB);
});

test("changing the selected run cancels inline replacement without writing or sending", async () => {
	const storage = new MemoryStorage();
	storage.setItem(
		recoveryKey,
		JSON.stringify({ schemaVersion: 1, kind: "mlflow_recovery", evaluationId: runA, targetId }),
	);
	let current: { runId: string } | undefined = { runId: runB };
	let posts = 0;
	const controller = createController(
		storage,
		() => current,
		async (_input, init) => {
			if (init?.method === "POST") posts++;
			return jsonResponse(configuredStatus());
		},
	);
	await controller.refreshStatus();
	await controller.prepare();
	assert.ok(controller.state.replacementConfirmation);
	current = { runId: runC };
	controller.update(current);
	await controller.confirmRecoveryReplacement();
	assert.equal(controller.state.replacementConfirmation, undefined);
	assert.match(controller.state.error, /未发送/);
	assert.equal(readRecoveryEvaluationId(storage), runA);
	assert.equal(posts, 0);
});

test("confirm reads fresh status and preserves the old recovery pointer when the target changed", async () => {
	const storage = new MemoryStorage();
	storage.setItem(
		recoveryKey,
		JSON.stringify({ schemaVersion: 1, kind: "mlflow_recovery", evaluationId: runA, targetId }),
	);
	let status = configuredStatus();
	let statusReads = 0;
	let writes = 0;
	const controller = createController(storage, { runId: runB }, async (_input, init) => {
		if (init?.method === "GET") {
			statusReads++;
			return jsonResponse(status);
		}
		writes++;
		return jsonResponse({ kind: "prepared", evaluationId: runB, experimentId: "exp-2", remoteRunId: "run-2" });
	});
	await controller.refreshStatus();
	await controller.prepare();
	assert.ok(controller.state.replacementConfirmation);
	status = { kind: "configured", url: "http://127.0.0.1:5001", targetId: "b".repeat(64) };
	await controller.confirmRecoveryReplacement();
	assert.equal(controller.state.replacementConfirmation, undefined);
	assert.match(controller.state.error, /未发送/);
	assert.equal(readRecoveryEvaluationId(storage), runA);
	assert.equal(statusReads, 2);
	assert.equal(writes, 0);
});

test("replacement confirmation checks selection after its fresh status read and ignores duplicate clicks", async () => {
	const storage = new MemoryStorage();
	storage.setItem(
		recoveryKey,
		JSON.stringify({ schemaVersion: 1, kind: "mlflow_recovery", evaluationId: runA, targetId }),
	);
	let current: { runId: string } | undefined = { runId: runB };
	let statusReads = 0;
	let posts = 0;
	let releaseStatus: ((response: Response) => void) | undefined;
	const controller = createController(
		storage,
		() => current,
		async (_input, init) => {
			if (init?.method === "POST") {
				posts++;
				return jsonResponse({ kind: "prepared", evaluationId: runB, experimentId: "exp-2", remoteRunId: "run-2" });
			}
			statusReads++;
			if (statusReads === 1) return jsonResponse(configuredStatus());
			return new Promise<Response>((resolve) => {
				releaseStatus = resolve;
			});
		},
	);
	await controller.refreshStatus();
	await controller.prepare();
	const confirming = controller.confirmRecoveryReplacement();
	await controller.confirmRecoveryReplacement();
	assert.equal(statusReads, 2);
	assert.equal(posts, 0);
	current = { runId: runC };
	controller.update(current);
	releaseStatus?.(jsonResponse(configuredStatus()));
	await confirming;
	assert.equal(controller.state.replacementConfirmation, undefined);
	assert.equal(readRecoveryEvaluationId(storage), runA);
	assert.equal(posts, 0);
});

test("a failed status read during replacement confirmation preserves the old pointer and sends no action", async () => {
	const storage = new MemoryStorage();
	storage.setItem(
		recoveryKey,
		JSON.stringify({ schemaVersion: 1, kind: "mlflow_recovery", evaluationId: runA, targetId }),
	);
	let statusReads = 0;
	let posts = 0;
	const controller = createController(storage, { runId: runB }, async (_input, init) => {
		if (init?.method === "POST") {
			posts++;
			return jsonResponse({ kind: "prepared", evaluationId: runB, experimentId: "exp-2", remoteRunId: "run-2" });
		}
		statusReads++;
		return statusReads === 1 ? jsonResponse(configuredStatus()) : jsonResponse({ error: "private" }, 503);
	});
	await controller.refreshStatus();
	await controller.prepare();
	await controller.confirmRecoveryReplacement();
	assert.equal(readRecoveryEvaluationId(storage), runA);
	assert.equal(statusReads, 2);
	assert.equal(posts, 0);
	assert.match(controller.state.error, /未发送/);
});

test("a stale target rejects an ordinary action without reporting an unknown outcome", async () => {
	for (const action of ["prepare", "publish", "reconcile"] as const) {
		const storage = new MemoryStorage();
		const controller = createController(storage, { runId: runA }, async (input) => {
			if (String(input) === "/api/ml/mlflow/status") return jsonResponse(configuredStatus());
			return jsonResponse({ error: "MLflow target changed; reload the workbench", code: "target_changed" }, 409);
		});
		await controller.refreshStatus();
		await controller[action]();
		assert.match(controller.state.error, /目标已变化.*未执行/);
		assert.equal(controller.state.result, undefined);
		assert.equal(readRecoveryEvaluationId(storage), runA);
		assert.equal(controller.state.recovery?.targetId, targetId);
		assert.equal(controller.canPrepare, false);
		assert.equal(controller.canPublish, false);
		assert.equal(controller.canReconcile, true);
	}
});

test("only the dedicated target_changed rejection restores the previous replacement pointer", async () => {
	const previousPointer = { schemaVersion: 1, kind: "mlflow_recovery", evaluationId: runA, targetId };
	const storage = new MemoryStorage();
	storage.setItem(recoveryKey, JSON.stringify(previousPointer));
	let posts = 0;
	const controller = createController(storage, { runId: runB }, async (_input, init) => {
		if (init?.method !== "POST") return jsonResponse(configuredStatus());
		posts++;
		return jsonResponse({ error: "MLflow target changed; reload the workbench", code: "target_changed" }, 409);
	});
	await controller.refreshStatus();
	await controller.prepare();
	await controller.confirmRecoveryReplacement();
	assert.equal(posts, 1);
	assert.deepEqual(JSON.parse(storage.getItem(recoveryKey) ?? "null"), previousPointer);
	assert.equal(controller.state.recovery?.evaluationId, runA);
	assert.equal(controller.state.result, undefined);
	assert.match(controller.state.error, /未执行/);
	controller.update({ runId: runA });
	assert.equal(controller.canPrepare, false, "the previous requires-reconcile state is restored");
});

test("target_changed rollback restores a previously reconciled pointer's write eligibility", async () => {
	const storage = new MemoryStorage();
	storage.setItem(
		recoveryKey,
		JSON.stringify({ schemaVersion: 1, kind: "mlflow_recovery", evaluationId: runA, targetId }),
	);
	let current: { runId: string } | undefined = { runId: runA };
	const controller = createController(
		storage,
		() => current,
		async (_input, init) => {
			if (init?.method !== "POST") return jsonResponse(configuredStatus());
			const path = String(_input);
			if (path.endsWith("/reconcile"))
				return jsonResponse({ kind: "awaiting_explicit_publish", evaluationId: runA });
			return jsonResponse({ error: "MLflow target changed; reload the workbench", code: "target_changed" }, 409);
		},
	);
	await controller.refreshStatus();
	await controller.reconcile();
	assert.equal(controller.canPrepare, true);
	current = { runId: runB };
	controller.update(current);
	await controller.prepare();
	await controller.confirmRecoveryReplacement();
	controller.update({ runId: runA });
	assert.equal(controller.state.recovery?.evaluationId, runA);
	assert.equal(controller.canPrepare, true, "the previous false requires-reconcile state is restored");
});

test("generic conflict and disconnected replacement actions keep the new pointer unknown", async () => {
	for (const outcome of ["conflict", "disconnect"] as const) {
		const storage = new MemoryStorage();
		storage.setItem(
			recoveryKey,
			JSON.stringify({ schemaVersion: 1, kind: "mlflow_recovery", evaluationId: runA, targetId }),
		);
		const controller = createController(storage, { runId: runB }, async (_input, init) => {
			if (init?.method !== "POST") return jsonResponse(configuredStatus());
			if (outcome === "disconnect") throw new Error("socket closed");
			return jsonResponse({ error: "private conflict detail", code: "target_changed" }, 409);
		});
		await controller.refreshStatus();
		await controller.prepare();
		await controller.confirmRecoveryReplacement();
		assert.equal(controller.state.recovery?.evaluationId, runB, outcome);
		assert.equal(readRecoveryEvaluationId(storage), runB, outcome);
		assert.equal(controller.state.result?.kind, "outcome_unknown", outcome);
		assert.equal(controller.canReconcile, true, outcome);
		assert.ok(!controller.state.error.includes("private conflict detail"), outcome);
	}
});

test("deactivating and returning during a request preserves it and does not resend", async () => {
	const storage = new MemoryStorage();
	let requestSignal: AbortSignal | undefined;
	let release: ((response: Response) => void) | undefined;
	let posts = 0;
	let statusReads = 0;
	const controller = createController(storage, { runId: runA }, async (input, init) => {
		if (String(input) === "/api/ml/mlflow/status") {
			statusReads++;
			return jsonResponse(configuredStatus());
		}
		posts++;
		requestSignal = init?.signal ?? undefined;
		return new Promise<Response>((resolve) => {
			release = resolve;
		});
	});
	await controller.refreshStatus();
	const action = controller.prepare();
	await new Promise<void>((resolve) => setImmediate(resolve));
	controller.deactivate();
	await controller.activate();
	assert.equal(requestSignal?.aborted, false);
	assert.equal(statusReads, 1);
	release?.(jsonResponse({ kind: "prepared", evaluationId: runA, experimentId: "exp-1", remoteRunId: "run-1" }));
	await action;
	assert.deepEqual(controller.state.result, {
		kind: "prepared",
		evaluationId: runA,
		experimentId: "exp-1",
		remoteRunId: "run-1",
	});
	await controller.activate();
	assert.equal(statusReads, 2);
	assert.equal(posts, 1);
});

test("explicit cancel aborts the browser wait and keeps an unknown recovery pointer", async () => {
	const storage = new MemoryStorage();
	let started: (() => void) | undefined;
	let requestSignal: AbortSignal | undefined;
	const requestStarted = new Promise<void>((resolve) => {
		started = resolve;
	});
	const controller = createController(storage, { runId: runA }, async (input, init) => {
		if (String(input) === "/api/ml/mlflow/status") return jsonResponse(configuredStatus());
		requestSignal = init?.signal ?? undefined;
		started?.();
		return new Promise<Response>((_resolve, reject) => {
			requestSignal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
		});
	});
	await controller.refreshStatus();
	const action = controller.prepare();
	await requestStarted;
	controller.cancel();
	await action;
	assert.equal(requestSignal?.aborted, true);
	assert.ok(storage.getItem(recoveryKey));
	assert.equal(controller.state.result?.kind, "outcome_unknown");
	assert.equal(controller.canReconcile, true);
});

test("disposing during an action marks its recovery state unknown", async () => {
	const storage = new MemoryStorage();
	let requestSignal: AbortSignal | undefined;
	const controller = createController(storage, { runId: runA }, async (input, init) => {
		if (String(input) === "/api/ml/mlflow/status") return jsonResponse(configuredStatus());
		requestSignal = init?.signal ?? undefined;
		return new Promise<Response>((_resolve, reject) => {
			requestSignal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
		});
	});
	await controller.refreshStatus();
	const action = controller.prepare();
	await new Promise<void>((resolve) => setImmediate(resolve));
	controller.dispose();
	await action;
	assert.equal(requestSignal?.aborted, true);
	assert.ok(storage.getItem(recoveryKey));
	assert.equal(controller.state.operation.kind, "idle");
	assert.equal(controller.state.result?.kind, "outcome_unknown");
	assert.equal(controller.canReconcile, false);
});

test("late A failures, aborts, and cancelled results do not contaminate B", async () => {
	for (const outcome of ["failure", "abort", "cancelled"] as const) {
		const storage = new MemoryStorage();
		let current: { runId: string } | undefined = { runId: runA };
		let requestSignal: AbortSignal | undefined;
		let release: ((response: Response) => void) | undefined;
		const responseReady = new Promise<Response>((resolve) => {
			release = resolve;
		});
		const controller = createController(
			storage,
			() => current,
			async (input, init) => {
				if (String(input) === "/api/ml/mlflow/status") return jsonResponse(configuredStatus());
				requestSignal = init?.signal ?? undefined;
				if (outcome === "abort")
					return new Promise<Response>((_resolve, reject) => {
						requestSignal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
					});
				return responseReady;
			},
		);
		await controller.refreshStatus();
		const action = controller.prepare();
		current = { runId: runB };
		controller.update(current);
		controller.state.error = "B-specific status";
		if (outcome === "failure") release?.(jsonResponse({ error: "private detail" }, 503));
		if (outcome === "cancelled")
			release?.(jsonResponse({ kind: "cancelled", action: "prepare", evaluationId: runA }));
		if (outcome === "abort") controller.cancel();
		await action;
		assert.equal(controller.state.currentRunId, runB);
		assert.equal(controller.state.error, "B-specific status", outcome);
		assert.equal(controller.state.result, undefined, outcome);
		assert.equal(controller.state.recovery?.evaluationId, runA, outcome);
		assert.equal(controller.canReconcile, true, outcome);
	}
});

test("late A responses do not replace the currently selected local B result", async () => {
	const storage = new MemoryStorage();
	let release: ((response: Response) => void) | undefined;
	const responseReady = new Promise<Response>((resolve) => {
		release = resolve;
	});
	let current: { runId: string } | undefined = { runId: runA };
	const controller = createController(
		storage,
		() => current,
		async (input) => {
			if (String(input) === "/api/ml/mlflow/status") return jsonResponse(configuredStatus());
			return responseReady;
		},
	);
	await controller.refreshStatus();
	const action = controller.prepare();
	current = { runId: runB };
	controller.update(current);
	controller.state.error = "B-specific status";
	release?.(jsonResponse({ kind: "prepared", evaluationId: runA, experimentId: "exp-1", remoteRunId: "run-1" }));
	await action;
	assert.equal(controller.state.currentRunId, current.runId);
	assert.equal(controller.state.result, undefined);
	assert.equal(controller.state.error, "B-specific status");
	assert.equal(controller.state.recovery?.evaluationId, runA);
});

test("recovery reads the saved local run ID and performs no automatic MLflow action", async () => {
	const storage = new MemoryStorage();
	storage.setItem(
		recoveryKey,
		JSON.stringify({ schemaVersion: 1, kind: "mlflow_recovery", evaluationId: runA, targetId }),
	);
	const paths: string[] = [];
	let current: { runId: string } | undefined;
	const controller = createController(
		storage,
		() => current,
		async (input) => {
			paths.push(String(input));
			return jsonResponse(configuredStatus());
		},
		undefined,
		async (runId) => {
			assert.equal(runId, runA);
			current = { runId };
			controller.update(current);
			return true;
		},
	);
	await controller.refreshStatus();
	assert.deepEqual(paths, ["/api/ml/mlflow/status"]);
	await controller.restoreRecovery();
	assert.equal(controller.state.currentRunId, runA);
	assert.deepEqual(paths, ["/api/ml/mlflow/status"]);
});

function createController(
	storage: MlflowClientStorage,
	currentRun: { runId: string } | (() => { runId: string } | undefined),
	transport: typeof fetch,
	onStore: (() => void) | undefined = undefined,
	readRun: (runId: string) => Promise<boolean> = async () => false,
): MlflowClientController {
	const current = typeof currentRun === "function" ? currentRun : () => currentRun;
	const originalSet = storage.setItem.bind(storage);
	return new MlflowClientController({
		changed: () => {},
		storage: {
			getItem: (key) => storage.getItem(key),
			setItem: (key, value) => {
				onStore?.();
				originalSet(key, value);
			},
			removeItem: (key) => storage.removeItem(key),
		},
		currentRun: current,
		readRun,
		fetch: transport,
	});
}

function configuredStatus(): MlflowStatusDTO {
	return { kind: "configured", url: "http://127.0.0.1:5000", targetId };
}

function jsonResponse(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function readRecoveryEvaluationId(storage: MlflowClientStorage): string | undefined {
	const raw = storage.getItem(recoveryKey);
	if (raw === null) return undefined;
	const value: unknown = JSON.parse(raw);
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const evaluationId = (value as Record<string, unknown>).evaluationId;
	return typeof evaluationId === "string" ? evaluationId : undefined;
}

class MemoryStorage implements MlflowClientStorage {
	private readonly values = new Map<string, string>();
	failWrites = false;

	getItem(key: string): string | null {
		return this.values.get(key) ?? null;
	}

	setItem(key: string, value: string): void {
		if (this.failWrites) throw new Error("storage blocked");
		this.values.set(key, value);
	}

	removeItem(key: string): void {
		this.values.delete(key);
	}
}
