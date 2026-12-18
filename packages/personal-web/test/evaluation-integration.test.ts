import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { FAUX_FIXTURE_CONTENT } from "../src/evaluation/faux-provider.ts";
import { EvaluationIntegration, EvaluationIntegrationError } from "../src/evaluation/integration.ts";
import { createPiSdkEvaluationRunner } from "../src/evaluation/pi-sdk-runner.ts";
import { EvaluationRunStore } from "../src/evaluation/run-store.ts";
import type { EvaluationRunner } from "../src/evaluation/runner.ts";
import { EvaluationSnapshotStore } from "../src/evaluation/snapshot-store.ts";
import { EvaluationTaskSetStore } from "../src/evaluation/task-set.ts";
import type { EvaluationRunRecord, EvaluationTarget } from "../src/evaluation/types.ts";
import type { OpikConfig } from "../src/platforms/config.ts";

const TEMP_PREFIX = "evaluation-integration-test-";
const DATASET_ID = uuidV7("evaluation-integration-dataset");
const PROJECT_ID = uuidV7("evaluation-integration-project");
const VERSION_ID = uuidV7("evaluation-integration-version");
const VERSION_HASH = "evaluation-integration-fixed-version";
const DATASET_NAME = "Evaluation integration fixture";
const PROJECT_NAME = "Evaluation integration project";
const RAW_SENTINEL = "PRIVATE_RAW_DATA_SENTINEL";

interface FauxRequest {
	method: string;
	path: string;
	body: unknown;
}

interface FauxItem {
	id: string;
	dataset_id: string;
	source: string;
	data: unknown;
	trace_id: null;
	span_id: null;
}

interface FauxOpikState {
	items: FauxItem[];
	requests: FauxRequest[];
	experiments: Map<string, Record<string, unknown>>;
	traces: Map<string, Record<string, unknown>>;
	experimentItems: Map<string, Record<string, unknown>>;
	patchStatuses: string[];
	failVersionReads: boolean;
}

interface Deferred<T> {
	promise: Promise<T>;
	resolve(value: T): void;
}

interface FauxGate {
	entered: Promise<void>;
	open(): void;
}

interface FauxOpik {
	target: EvaluationTarget;
	state: FauxOpikState;
	gateNextCatalog(): FauxGate;
	close(): Promise<void>;
}

test("factory records its configuration state without probing Opik", async () => {
	const opik = await startFauxOpik();
	const runner = idleRunner();
	const directories: string[] = [];
	const integrations: EvaluationIntegration[] = [];
	try {
		const configuredDir = await createTempAgentDir();
		directories.push(configuredDir);
		await writeConfig(configuredDir, opik.target);
		const configured = await EvaluationIntegration.create(configuredDir, runner);
		integrations.push(configured);
		assert.deepEqual(await configured.status(), {
			kind: "configured",
			target: opik.target,
			publicationProjectName: PROJECT_NAME,
		});
		await writeFile(join(configuredDir, "platforms.json"), "{", { encoding: "utf8", mode: 0o600 });
		assert.equal((await configured.status()).kind, "configured", "the factory reads its configuration once");
		assert.equal(opik.state.requests.length, 0, "status must not health-check the endpoint");

		const disabledDir = await createTempAgentDir();
		directories.push(disabledDir);
		const disabled = await EvaluationIntegration.create(disabledDir, runner);
		integrations.push(disabled);
		assert.deepEqual(await disabled.status(), { kind: "disabled" });
		assert.equal(opik.state.requests.length, 0);

		const unavailableDir = await createTempAgentDir();
		directories.push(unavailableDir);
		await writeFile(join(unavailableDir, "platforms.json"), "{", { encoding: "utf8", mode: 0o600 });
		const unavailable = await EvaluationIntegration.create(unavailableDir, runner);
		integrations.push(unavailable);
		const status = await unavailable.status();
		assert.equal(status.kind, "unavailable");
		assert.equal(JSON.stringify(status).includes(unavailableDir), false);
		assert.equal(opik.state.requests.length, 0);
	} finally {
		for (const integration of integrations) await integration.settle().catch(() => undefined);
		for (const directory of directories) await removeOwnedTemp(directory);
		await opik.close();
	}
});

test("disabled configuration keeps local history and task sets available without local run fallback", async () => {
	const opik = await startFauxOpik();
	const agentDir = await createTempAgentDir();
	const integration = new EvaluationIntegration(agentDir, idleRunner(), null);
	try {
		const snapshot = await new EvaluationSnapshotStore(join(agentDir, "snapshots")).publish(makeDraft(opik.target));
		const run = makeRun(snapshot, uuidV4("disabled-run"), { kind: "pending" }, null);
		await new EvaluationRunStore(agentDir).create(run);
		const localTaskSet = await integration.createTaskSet({
			schemaVersion: 1,
			name: "local-only",
			samples: [{ sampleId: "sample-1", input: "question", expectedOutput: "answer" }],
		});

		assert.equal((await integration.status()).kind, "disabled");
		assert.equal((await integration.get(run.runId)).summary.state.kind, "pending");
		assert.equal((await integration.list()).length, 1);
		assert.equal((await new EvaluationTaskSetStore(agentDir).read(localTaskSet.taskSetId))?.name, "local-only");
		assert.equal((await new EvaluationRunStore(agentDir).list()).length, 1);

		await assertStatus(integration.catalog(), 503);
		await assertStatus(integration.preflight(DATASET_ID, VERSION_ID), 503);
		await assertStatus(
			integration.start({ snapshotId: snapshot.snapshotId, clientRequestId: uuidV4("disabled-start") }),
			503,
		);
		await assertStatus(integration.resume(run.runId), 503);
		await assertStatus(integration.finalize(run.runId), 503);
		await assertStatus(integration.compare({ kind: "single", runId: run.runId }), 503);
		await assertStatus(integration.previewPublication(localTaskSet.taskSetId), 503);
		assert.equal((await new EvaluationRunStore(agentDir).list()).length, 1, "disabled start must not create a run");
		assert.equal(opik.state.requests.length, 0);
		await assertStatus(integration.get("not-a-run-id"), 400);
		await assertStatus(integration.get(uuidV4("missing-run")), 404);
	} finally {
		await integration.settle().catch(() => undefined);
		await removeOwnedTemp(agentDir);
		await opik.close();
	}
});

test("catalog, versions, and preflight use fixed IDs and return only the safe snapshot view", async () => {
	const opik = await startFauxOpik();
	const agentDir = await createTempAgentDir();
	const integration = new EvaluationIntegration(agentDir, idleRunner(), configFor(opik.target));
	try {
		assert.deepEqual(await integration.catalog(), [{ id: DATASET_ID, name: DATASET_NAME, projectId: PROJECT_ID }]);
		assert.deepEqual(await integration.versions(DATASET_ID), [
			{ id: VERSION_ID, datasetId: DATASET_ID, versionHash: VERSION_HASH, versionName: "fixed", itemsTotal: 3 },
		]);
		const first = await integration.preflight(DATASET_ID, VERSION_ID);
		const repeated = await integration.preflight(DATASET_ID, VERSION_ID);
		assert.equal(repeated.snapshotId, first.snapshotId);
		assert.deepEqual(
			first.items.map((item) => item.validation.kind),
			["valid", "valid", "invalid_input"],
		);
		assert.deepEqual(first.items[2]?.validation, { kind: "invalid_input", reason: "expected_output_missing" });
		assert.equal(JSON.stringify(first).includes(RAW_SENTINEL), false);
		assert.equal(JSON.stringify(first).includes('"data"'), false);
		assert.equal(
			opik.state.requests.some((request) => request.method !== "GET"),
			false,
		);
		assert.equal(
			opik.state.requests.some((request) => request.path.includes("latest")),
			false,
		);
		assert.ok(opik.state.requests.some((request) => request.path.includes(`/versions/hash/${VERSION_HASH}`)));
		await assertStatus(integration.versions("not-a-dataset"), 400);
		await assertStatus(integration.preflight(DATASET_ID, "not-a-version"), 400);
		await assertStatus(integration.start({ snapshotId: first.snapshotId, clientRequestId: "not-a-uuid" }), 400);
	} finally {
		await integration.settle().catch(() => undefined);
		await removeOwnedTemp(agentDir);
		await opik.close();
	}
});

test("task-set publication preview binds confirmation to the configured target and project", async () => {
	const opik = await startFauxOpik();
	const agentDir = await createTempAgentDir();
	const first = new EvaluationIntegration(agentDir, idleRunner(), configFor(opik.target));
	const second = new EvaluationIntegration(agentDir, idleRunner(), {
		...configFor(opik.target),
		projectName: "Other project",
	});
	try {
		const taskSet = await first.createTaskSet({
			schemaVersion: 1,
			name: "manual set",
			samples: [{ sampleId: "sample-1", input: "question", expectedOutput: "answer" }],
		});
		const preview = await first.previewPublication(taskSet.taskSetId);
		const otherPreview = await second.previewPublication(taskSet.taskSetId);
		assert.equal(preview.taskSet.taskSetId, taskSet.taskSetId);
		assert.equal(preview.target.url, opik.target.url);
		assert.notEqual(preview.consentId, otherPreview.consentId);
		await assertStatus(
			first.publishTaskSet({ taskSetId: taskSet.taskSetId, consentId: otherPreview.consentId }),
			409,
		);
		await assertStatus(first.previewPublication("bad-task-set-id"), 400);
		await assertStatus(first.previewPublication("c".repeat(64)), 404);
		assert.equal(opik.state.requests.length, 0, "a stale preview is rejected before contacting Opik");
	} finally {
		await Promise.all([first.settle().catch(() => undefined), second.settle().catch(() => undefined)]);
		await removeOwnedTemp(agentDir);
		await opik.close();
	}
});

test("same request ID starts one pending run and projects complete results without snapshot data", async () => {
	const opik = await startFauxOpik();
	const agentDir = await createTempAgentDir();
	const integration = new EvaluationIntegration(agentDir, createPiSdkEvaluationRunner(), configFor(opik.target));
	try {
		const snapshot = await integration.preflight(DATASET_ID, VERSION_ID);
		const input = { snapshotId: snapshot.snapshotId, clientRequestId: uuidV4("deduplicated-request") };
		const starts = await Promise.all([integration.start(input), integration.start(input)]);
		assert.equal(starts[0]?.summary.runId, input.clientRequestId);
		assert.equal(starts[1]?.summary.runId, input.clientRequestId);
		const completed = await waitForState(integration, input.clientRequestId, "completed");
		await waitForLeaseClear(new EvaluationRunStore(agentDir), input.clientRequestId);
		assert.deepEqual(completed.summary.counts, {
			pending: 0,
			running: 0,
			scored: 2,
			task_failed: 1,
			infrastructure_failed: 0,
			cancelled: 0,
			interrupted: 0,
		});
		assert.equal(completed.summary.accuracy, 0.5);
		assert.deepEqual(
			completed.items.map((item) => item.sampleId),
			snapshot.items.map((item) => item.sampleId),
		);
		assert.equal(completed.items[0]?.state.kind, "scored");
		if (completed.items[0]?.state.kind !== "scored") assert.fail("first sample should be scored");
		assert.equal(completed.items[0].state.score, 1);
		assert.equal(completed.items[1]?.state.kind, "scored");
		if (completed.items[1]?.state.kind !== "scored") assert.fail("second sample should be scored");
		assert.equal(completed.items[1].state.score, 0, "a valid zero score must remain visible");
		assert.deepEqual(completed.items[2]?.validation, { kind: "invalid_input", reason: "expected_output_missing" });
		assert.equal(JSON.stringify(completed).includes(RAW_SENTINEL), false);
		assert.equal(JSON.stringify(completed).includes("lease"), false);
		assert.equal(opik.state.experiments.size, 1);
		assert.equal(opik.state.traces.size, 3);
		assert.equal(opik.state.experimentItems.size, 3);
		assert.deepEqual(opik.state.patchStatuses, ["completed"]);

		const repeated = await integration.start(input);
		assert.equal(repeated.summary.state.kind, "completed", "a repeated start returns the durable non-pending state");
		await assertStatus(integration.resume(input.clientRequestId), 409);
		const writeCount = countWrites(opik.state.requests);
		const finalized = await integration.finalize(input.clientRequestId);
		assert.equal(finalized.summary.state.kind, "completed");
		await waitForLeaseClear(new EvaluationRunStore(agentDir), input.clientRequestId);
		assert.equal(
			countWrites(opik.state.requests),
			writeCount,
			"repeated finalization is read-only after confirmation",
		);

		const comparisonWrites = countWrites(opik.state.requests);
		const comparison = await integration.compare({ kind: "single", runId: input.clientRequestId });
		assert.equal(comparison.remoteCompletion, "not_asserted");
		assert.deepEqual(comparison.comparison.columns[0]?.accuracy, 0.5);
		assert.ok(comparison.comparison.rows.every((row) => row.cells[0]?.association === "matched"));
		assert.equal(countWrites(opik.state.requests), comparisonWrites, "comparison only reads remote associations");

		const summary = (await integration.list())[0];
		assert.equal(summary?.accuracy, 0.5);
		assert.equal(summary?.counts.scored, 2);
		assert.equal(JSON.stringify(summary).includes(RAW_SENTINEL), false);
	} finally {
		await integration.settle().catch(() => undefined);
		await removeOwnedTemp(agentDir);
		await opik.close();
	}
});

test("summary keeps zero accuracy and excludes failed items from its denominator", async () => {
	const opik = await startFauxOpik();
	const agentDir = await createTempAgentDir();
	const integration = new EvaluationIntegration(agentDir, idleRunner(), configFor(opik.target));
	try {
		const snapshot = await new EvaluationSnapshotStore(join(agentDir, "snapshots")).publish(makeDraft(opik.target));
		const runId = uuidV4("zero-accuracy-summary");
		const run = makeRun(snapshot, runId, { kind: "completed" }, new Date(Date.now() + 60_000).toISOString());
		const firstSampleId = snapshot.itemIds[0];
		const secondSampleId = snapshot.itemIds[1];
		const thirdSampleId = snapshot.itemIds[2];
		if (!firstSampleId || !secondSampleId || !thirdSampleId) assert.fail("fixture snapshot needs three samples");
		await new EvaluationRunStore(agentDir).create({
			...run,
			items: [
				{ sampleId: firstSampleId, state: { kind: "scored", output: "wrong", score: 0, durationMs: 1 } },
				{ sampleId: secondSampleId, state: { kind: "task_failed", code: "output_too_large" } },
				{ sampleId: thirdSampleId, state: { kind: "task_failed", code: "invalid_input" } },
			],
		});
		const detail = await integration.get(runId);
		assert.equal(detail.summary.accuracy, 0);
		assert.equal(detail.summary.counts.scored, 1);
		assert.equal(detail.summary.counts.task_failed, 2);
		assert.equal(Object.hasOwn(detail.summary, "items"), false);
		assert.equal(Object.hasOwn(detail.summary, "leasePath"), false);
	} finally {
		await integration.settle().catch(() => undefined);
		await removeOwnedTemp(agentDir);
		await opik.close();
	}
});

test("a different snapshot cannot reuse a request identity and corrupted bindings are rejected", async () => {
	const opik = await startFauxOpik();
	const agentDir = await createTempAgentDir();
	const integration = new EvaluationIntegration(agentDir, idleRunner(), configFor(opik.target));
	const otherWorkspace = new EvaluationIntegration(agentDir, idleRunner(), {
		...configFor(opik.target),
		workspace: "different-workspace",
	});
	try {
		const first = await integration.preflight(DATASET_ID, VERSION_ID);
		const second = await new EvaluationSnapshotStore(join(agentDir, "snapshots")).publish(
			makeDraft(opik.target, "second"),
		);
		await assertStatus(
			otherWorkspace.start({ snapshotId: first.snapshotId, clientRequestId: uuidV4("different-workspace") }),
			409,
		);
		const request = { snapshotId: first.snapshotId, clientRequestId: uuidV4("winner-request") };
		await integration.start(request);
		await waitForState(integration, request.clientRequestId, "completed");
		await waitForLeaseClear(new EvaluationRunStore(agentDir), request.clientRequestId);
		await assertStatus(
			integration.start({ snapshotId: second.snapshotId, clientRequestId: request.clientRequestId }),
			409,
		);
		const stored = await new EvaluationRunStore(agentDir).read(request.clientRequestId);
		assert.equal(stored.kind, "ready");
		if (stored.kind !== "ready") assert.fail("the winning request must remain readable");
		assert.equal(stored.record.snapshotId, first.snapshotId);

		const firstSnapshot = await new EvaluationSnapshotStore(join(agentDir, "snapshots")).read(first.snapshotId);
		if (!firstSnapshot) assert.fail("preflight must persist the winning snapshot");
		const corrupt = makeRun(firstSnapshot, uuidV4("mismatched-binding"), { kind: "pending" }, null);
		await new EvaluationRunStore(agentDir).create({ ...corrupt, datasetName: "different but schema-valid name" });
		await assert.rejects(integration.get(corrupt.runId), (error: unknown) => {
			assert.ok(error instanceof Error);
			assert.equal(error instanceof EvaluationIntegrationError, false);
			return /binding does not match/i.test(error.message);
		});
	} finally {
		await Promise.all([integration.settle().catch(() => undefined), otherWorkspace.settle().catch(() => undefined)]);
		await removeOwnedTemp(agentDir);
		await opik.close();
	}
});

test("an unknown lease is projected safely and only its owning facade can cancel", async () => {
	const opik = await startFauxOpik();
	const agentDir = await createTempAgentDir();
	const runnerStarted = deferred<void>();
	let runnerCalls = 0;
	const runner: EvaluationRunner = {
		run: ({ signal }) => {
			runnerCalls++;
			runnerStarted.resolve();
			if (signal.aborted) return Promise.resolve({ kind: "cancelled" });
			return new Promise((resolve) => {
				signal.addEventListener("abort", () => resolve({ kind: "cancelled" }), { once: true });
			});
		},
	};
	const owner = new EvaluationIntegration(agentDir, runner, configFor(opik.target));
	const foreign = new EvaluationIntegration(agentDir, idleRunner(), configFor(opik.target));
	try {
		const snapshot = await owner.preflight(DATASET_ID, VERSION_ID);
		const request = { snapshotId: snapshot.snapshotId, clientRequestId: uuidV4("leased-request") };
		const started = owner.start(request);
		await runnerStarted.promise;
		const foreignRead = await foreign.start(request);
		assert.equal(foreignRead.summary.kind, "recovery_required");
		assert.equal(JSON.stringify(foreignRead).includes(agentDir), false);
		await assertStatus(foreign.cancel(request.clientRequestId), 409);
		const busyRunId = uuidV4("foreign-busy-request");
		await assertStatus(foreign.start({ snapshotId: snapshot.snapshotId, clientRequestId: busyRunId }), 409);
		await assertStatus(foreign.cancel(busyRunId), 409);
		assert.equal(runnerCalls, 1, "the foreign controller does not take over or start a second runner");
		const cancelled = await owner.cancel(request.clientRequestId);
		assert.equal(cancelled.summary.state.kind, "cancelled");
		assert.equal(JSON.stringify(cancelled).includes(agentDir), false);
		await started;
	} finally {
		await Promise.all([owner.settle().catch(() => undefined), foreign.settle().catch(() => undefined)]);
		await removeOwnedTemp(agentDir);
		await opik.close();
	}
});

test("the run owner can cancel while its lease acquisition is returning", async () => {
	const opik = await startFauxOpik();
	const agentDir = await createTempAgentDir();
	const requestId = uuidV4("cancel-during-lease-acquisition");
	let runnerCalls = 0;
	const integration = new EvaluationIntegration(
		agentDir,
		{
			run: async () => {
				runnerCalls++;
				return { kind: "result", output: "unexpected" };
			},
		},
		configFor(opik.target),
	);
	const acquisitionReached = deferred<void>();
	const returnAcquisition = deferred<void>();
	const cancelReadCompleted = deferred<string>();
	const originalAcquireLease = EvaluationRunStore.prototype.acquireLease;
	const originalRead = EvaluationRunStore.prototype.read;
	let acquisitionPaused = false;
	let cancelReadObserved = false;
	let acquiredLease: Awaited<ReturnType<EvaluationRunStore["acquireLease"]>> | undefined;
	let cancelSettled = false;
	let cancelledDetail: Awaited<ReturnType<EvaluationIntegration["cancel"]>> | undefined;
	let cancelFailed = false;
	let cancelFailure: unknown;
	let startFailed = false;
	let startFailure: unknown;
	let startOperation: Promise<void> | undefined;
	let cancelOperation: Promise<void> | undefined;

	EvaluationRunStore.prototype.acquireLease = async function (runId) {
		const lease = await originalAcquireLease.call(this, runId);
		if (runId === requestId && !acquisitionPaused) {
			acquiredLease = lease;
			acquisitionPaused = true;
			acquisitionReached.resolve();
			await returnAcquisition.promise;
		}
		return lease;
	};
	EvaluationRunStore.prototype.read = async function (runId) {
		const inspection = await originalRead.call(this, runId);
		if (runId === requestId && acquisitionPaused && !cancelReadObserved) {
			cancelReadObserved = true;
			cancelReadCompleted.resolve(inspection.kind);
		}
		return inspection;
	};
	try {
		const snapshot = await new EvaluationSnapshotStore(join(agentDir, "snapshots")).publish(makeDraft(opik.target));
		startOperation = integration.start({ snapshotId: snapshot.snapshotId, clientRequestId: requestId }).then(
			() => undefined,
			(error: unknown) => {
				startFailed = true;
				startFailure = error;
			},
		);
		await acquisitionReached.promise;
		assert.ok(acquiredLease, "the real run store acquired its lease before the gate");

		cancelOperation = integration.cancel(requestId).then(
			(detail) => {
				cancelSettled = true;
				cancelledDetail = detail;
			},
			(error: unknown) => {
				cancelSettled = true;
				cancelFailed = true;
				cancelFailure = error;
			},
		);
		assert.equal(await cancelReadCompleted.promise, "recovery_required");
		await immediate();
		assert.equal(
			cancelSettled,
			false,
			"the owner's cancel waits for the active controller instead of rejecting on the temporary lease view",
		);

		returnAcquisition.resolve();
		await Promise.all([startOperation, cancelOperation]);
		assert.equal(startFailed, false, `start should settle after the acquisition gate: ${String(startFailure)}`);
		assert.equal(cancelFailed, false, `owner cancellation should succeed: ${String(cancelFailure)}`);
		assert.ok(cancelledDetail, "owner cancellation returns the durable run detail");
		assert.equal(cancelledDetail.summary.state.kind, "cancelled");
		assert.equal(runnerCalls, 0, "cancellation during initialization prevents the runner from executing");
		await waitForLeaseClear(new EvaluationRunStore(agentDir), requestId);
		const stored = await new EvaluationRunStore(agentDir).read(requestId);
		assert.equal(stored.kind, "ready");
		if (stored.kind !== "ready") assert.fail("the owner's cancellation should release its lease");
		assert.equal(stored.record.state.kind, "cancelled");
	} finally {
		returnAcquisition.resolve();
		await integration.settle().catch(() => undefined);
		if (startOperation) await startOperation;
		if (cancelOperation) await cancelOperation;
		if (acquiredLease) await acquiredLease.release().catch(() => undefined);
		EvaluationRunStore.prototype.acquireLease = originalAcquireLease;
		EvaluationRunStore.prototype.read = originalRead;
		await removeOwnedTemp(agentDir);
		await opik.close();
	}
});

test("resume explicitly starts a ready recoverable run with pending items", async () => {
	const opik = await startFauxOpik();
	const agentDir = await createTempAgentDir();
	let runnerCalls = 0;
	const runner: EvaluationRunner = {
		run: async () => {
			runnerCalls++;
			return { kind: "result", output: `faux-e1-v1:${FAUX_FIXTURE_CONTENT}` };
		},
	};
	const integration = new EvaluationIntegration(agentDir, runner, configFor(opik.target));
	try {
		const snapshotView = await integration.preflight(DATASET_ID, VERSION_ID);
		const snapshot = await new EvaluationSnapshotStore(join(agentDir, "snapshots")).read(snapshotView.snapshotId);
		if (!snapshot) assert.fail("preflight must publish its fixed snapshot");
		const runId = uuidV4("resume-request");
		const record = makeRun(snapshot, runId, { kind: "running" }, new Date(Date.now() + 60_000).toISOString());
		await new EvaluationRunStore(agentDir).create(record);
		const resumed = await integration.resume(runId);
		assert.equal(resumed.summary.runId, runId);
		const completed = await waitForState(integration, runId, "completed");
		await waitForLeaseClear(new EvaluationRunStore(agentDir), runId);
		assert.equal(runnerCalls, 2, "resume invokes the injected runner only for valid pending samples");
		assert.equal(completed.summary.counts.scored, 2);
		assert.equal(completed.summary.counts.task_failed, 1);
	} finally {
		await integration.settle().catch(() => undefined);
		await removeOwnedTemp(agentDir);
		await opik.close();
	}
});

test("settle closes synchronously and drains an accepted finite read", async () => {
	const opik = await startFauxOpik();
	const agentDir = await createTempAgentDir();
	const integration = new EvaluationIntegration(agentDir, idleRunner(), configFor(opik.target));
	let gate: FauxGate | undefined;
	let read: ReturnType<EvaluationIntegration["catalog"]> | undefined;
	try {
		gate = opik.gateNextCatalog();
		read = integration.catalog();
		await gate.entered;
		let settled = false;
		const settling = integration.settle().then(() => {
			settled = true;
		});
		await immediate();
		assert.equal(settled, false, "settle waits for an accepted read that does not accept AbortSignal");
		await assertStatus(integration.catalog(), 503);
		gate.open();
		assert.equal((await read).length, 1);
		await settling;
		await integration.settle();
	} finally {
		gate?.open();
		await integration.settle().catch(() => undefined);
		if (read) await Promise.allSettled([read]);
		await removeOwnedTemp(agentDir);
		await opik.close();
	}
});

test("closing during awaited request creation prevents the later launch", async () => {
	const opik = await startFauxOpik();
	const agentDir = await createTempAgentDir();
	let runnerCalls = 0;
	const integration = new EvaluationIntegration(
		agentDir,
		{
			run: async () => {
				runnerCalls++;
				return { kind: "result", output: "unexpected" };
			},
		},
		configFor(opik.target),
	);
	const createReadback = deferred<EvaluationRunRecord>();
	const release = deferred<void>();
	const originalCreateOrRead = EvaluationRunStore.prototype.createOrRead;
	let paused = false;
	EvaluationRunStore.prototype.createOrRead = async function (record) {
		const result = await originalCreateOrRead.call(this, record);
		if (record.runId === uuidV4("closing-during-create") && !paused) {
			paused = true;
			createReadback.resolve(record);
			await release.promise;
		}
		return result;
	};
	try {
		const snapshot = await new EvaluationSnapshotStore(join(agentDir, "snapshots")).publish(makeDraft(opik.target));
		const start = integration.start({
			snapshotId: snapshot.snapshotId,
			clientRequestId: uuidV4("closing-during-create"),
		});
		await createReadback.promise;
		const settling = integration.settle();
		release.resolve();
		await assertStatus(start, 503);
		await settling;
		assert.equal(runnerCalls, 0);
		assert.equal((await new EvaluationRunStore(agentDir).read(uuidV4("closing-during-create"))).kind, "ready");
	} finally {
		release.resolve();
		EvaluationRunStore.prototype.createOrRead = originalCreateOrRead;
		await integration.settle().catch(() => undefined);
		await removeOwnedTemp(agentDir);
		await opik.close();
	}
});

test("closing during the existing-request read prevents run creation", async () => {
	const opik = await startFauxOpik();
	const agentDir = await createTempAgentDir();
	let runnerCalls = 0;
	const integration = new EvaluationIntegration(
		agentDir,
		{
			run: async () => {
				runnerCalls++;
				return { kind: "result", output: "unexpected" };
			},
		},
		configFor(opik.target),
	);
	const requestId = uuidV4("closing-during-existing-read");
	const entered = deferred<void>();
	const release = deferred<void>();
	const originalRead = EvaluationRunStore.prototype.read;
	let paused = false;
	EvaluationRunStore.prototype.read = async function (runId) {
		if (runId === requestId && !paused) {
			paused = true;
			entered.resolve();
			await release.promise;
		}
		return originalRead.call(this, runId);
	};
	let start: Promise<unknown> | undefined;
	try {
		const snapshot = await new EvaluationSnapshotStore(join(agentDir, "snapshots")).publish(makeDraft(opik.target));
		start = integration.start({ snapshotId: snapshot.snapshotId, clientRequestId: requestId });
		await entered.promise;
		const settling = integration.settle();
		release.resolve();
		await assertStatus(start, 503);
		await settling;
		assert.equal((await new EvaluationRunStore(agentDir).read(requestId)).kind, "missing");
		assert.equal(runnerCalls, 0);
	} finally {
		release.resolve();
		EvaluationRunStore.prototype.read = originalRead;
		await integration.settle().catch(() => undefined);
		if (start) await Promise.allSettled([start]);
		await removeOwnedTemp(agentDir);
		await opik.close();
	}
});

test("a rejected completion is observed immediately and recovery details omit its lease path", async () => {
	const opik = await startFauxOpik();
	const agentDir = await createTempAgentDir();
	const integration = new EvaluationIntegration(agentDir, idleRunner(), configFor(opik.target));
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	try {
		const snapshot = await integration.preflight(DATASET_ID, VERSION_ID);
		opik.state.failVersionReads = true;
		const initial = await integration.start({
			snapshotId: snapshot.snapshotId,
			clientRequestId: uuidV4("failed-completion"),
		});
		assert.equal(initial.summary.runId, uuidV4("failed-completion"));
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.deepEqual(unhandled, []);
		const recovery = await integration.get(initial.summary.runId);
		assert.equal(recovery.summary.kind, "recovery_required");
		assert.equal(JSON.stringify(recovery).includes(agentDir), false);
		await assertStatus(integration.resume(initial.summary.runId), 409);
	} finally {
		process.off("unhandledRejection", onUnhandled);
		await integration.settle().catch(() => undefined);
		await removeOwnedTemp(agentDir);
		await opik.close();
	}
});

function idleRunner(): EvaluationRunner {
	return { run: async () => ({ kind: "result", output: "unused" }) };
}

function makeRun(
	snapshot: {
		schemaVersion: 1;
		snapshotId: string;
		contentHash: string;
		target: EvaluationTarget;
		datasetId: string;
		datasetName: string;
		projectId: string;
		projectName: string;
		versionId: string;
		versionHash: string;
		itemIds: string[];
	},
	runId: string,
	state: EvaluationRunRecord["state"],
	deadlineAt: string | null,
): EvaluationRunRecord {
	return {
		schemaVersion: 1,
		runId,
		snapshotId: snapshot.snapshotId,
		contentHash: snapshot.contentHash,
		target: snapshot.target,
		datasetId: snapshot.datasetId,
		datasetName: snapshot.datasetName,
		projectId: snapshot.projectId,
		projectName: snapshot.projectName,
		versionId: snapshot.versionId,
		versionHash: snapshot.versionHash,
		runner: { kind: "pi-sdk-faux", version: 1 },
		evaluator: { kind: "exact_match", version: 1 },
		createdAt: new Date().toISOString(),
		deadlineAt,
		state,
		items: snapshot.itemIds.map((sampleId) => ({ sampleId, state: { kind: "pending" } })),
	};
}

function makeDraft(target: EvaluationTarget, label = "default") {
	const data = fixtureData();
	const itemIds = data.map((_, index) => uuidV7(`${label}-item-${index}`));
	return {
		schemaVersion: 1 as const,
		target,
		datasetId: DATASET_ID,
		datasetName: DATASET_NAME,
		projectId: PROJECT_ID,
		projectName: PROJECT_NAME,
		versionId: label === "default" ? VERSION_ID : uuidV7(`${label}-version`),
		versionHash: label === "default" ? VERSION_HASH : `fixed-${label}`,
		itemsTotal: itemIds.length,
		itemIds,
		items: itemIds.map((id, index) => ({
			id,
			data: data[index],
			validation:
				index === 0
					? {
							kind: "valid" as const,
							input: "Read the fixed fixture and return its exact contents.",
							expectedOutput: `faux-e1-v1:${FAUX_FIXTURE_CONTENT}`,
						}
					: index === 1
						? {
								kind: "valid" as const,
								input: "Return a different expected answer.",
								expectedOutput: "manual expected value",
							}
						: { kind: "invalid_input" as const, reason: "expected_output_missing" as const },
		})),
	};
}

function fixtureData(): unknown[] {
	return [
		{
			input: "Read the fixed fixture and return its exact contents.",
			expected_output: `faux-e1-v1:${FAUX_FIXTURE_CONTENT}`,
			raw_marker: RAW_SENTINEL,
		},
		{
			input: "Return a different expected answer.",
			expected_output: "manual expected value",
			raw_marker: RAW_SENTINEL,
		},
		{ input: "This row is invalid.", raw_marker: RAW_SENTINEL },
	];
}

function configFor(target: EvaluationTarget): OpikConfig {
	return { url: target.url, workspace: target.workspace, projectName: PROJECT_NAME, datasetName: DATASET_NAME };
}

async function writeConfig(agentDir: string, target: EvaluationTarget): Promise<void> {
	await writeFile(
		join(agentDir, "platforms.json"),
		JSON.stringify({
			opik: { url: target.url, workspace: target.workspace, projectName: PROJECT_NAME, datasetName: DATASET_NAME },
		}),
		{ encoding: "utf8", mode: 0o600 },
	);
}

async function createTempAgentDir(): Promise<string> {
	return mkdtemp(join(tmpdir(), TEMP_PREFIX));
}

async function removeOwnedTemp(agentDir: string): Promise<void> {
	const absolute = resolve(agentDir);
	assert.equal(dirname(absolute), resolve(tmpdir()));
	assert.ok(basename(absolute).startsWith(TEMP_PREFIX));
	await rm(absolute, { recursive: true, force: true });
}

async function assertStatus<T>(promise: Promise<T>, expected: 400 | 404 | 409 | 503): Promise<void> {
	await assert.rejects(promise, (error: unknown) => {
		assert.ok(error instanceof EvaluationIntegrationError);
		assert.equal(error.status, expected);
		return true;
	});
}

async function waitForState(
	integration: EvaluationIntegration,
	runId: string,
	expected: EvaluationRunRecord["state"]["kind"],
) {
	for (let attempt = 0; attempt < 200; attempt++) {
		const detail = await integration.get(runId);
		if (detail.summary.state.kind === expected) return detail;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	assert.fail(`evaluation run did not reach ${expected}`);
}

async function waitForLeaseClear(store: EvaluationRunStore, runId: string): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt++) {
		const inspection = await store.read(runId);
		if (inspection.kind === "ready") return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	assert.fail("evaluation run lease did not clear");
}

async function immediate(): Promise<void> {
	await new Promise<void>((resolve) => setImmediate(resolve));
}

function countWrites(requests: readonly FauxRequest[]): number {
	return requests.filter(
		(request) => request.method === "POST" || request.method === "PUT" || request.method === "PATCH",
	).length;
}

function uuidV7(label: string): string {
	const suffix = createHash("sha256").update(label).digest("hex").slice(0, 12);
	return `00000000-0000-7000-8000-${suffix}`;
}

function uuidV4(label: string): string {
	const hex = createHash("sha256").update(label).digest("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function deferred<T>(): Deferred<T> {
	let resolvePromise: (value: T) => void = () => undefined;
	const promise = new Promise<T>((resolve) => {
		resolvePromise = resolve;
	});
	return { promise, resolve: resolvePromise };
}

async function startFauxOpik(): Promise<FauxOpik> {
	const data = fixtureData();
	const state: FauxOpikState = {
		items: data.map((item, index) => ({
			id: uuidV7(`default-item-${index}`),
			dataset_id: DATASET_ID,
			source: "sdk",
			data: item,
			trace_id: null,
			span_id: null,
		})),
		requests: [],
		experiments: new Map(),
		traces: new Map(),
		experimentItems: new Map(),
		patchStatuses: [],
		failVersionReads: false,
	};
	let baseUrl = "";
	let nextCatalogGate: { entered: Deferred<void>; release: Deferred<void> } | undefined;
	const server = createServer((incoming, response) => {
		void readRequest(incoming)
			.then(async (request) => {
				state.requests.push(request);
				if (request.method === "GET" && new URL(request.path, baseUrl).pathname === "/api/v1/private/datasets") {
					const gate = nextCatalogGate;
					nextCatalogGate = undefined;
					if (gate) {
						gate.entered.resolve();
						await gate.release.promise;
					}
				}
				handleRequest(state, request, response, baseUrl);
			})
			.catch(() => {
				if (!response.headersSent) response.writeHead(500).end();
			});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address() as AddressInfo;
	baseUrl = `http://127.0.0.1:${address.port}`;
	return {
		target: { url: baseUrl, workspace: "evaluation-integration-test" },
		state,
		gateNextCatalog() {
			const gate = { entered: deferred<void>(), release: deferred<void>() };
			nextCatalogGate = gate;
			return { entered: gate.entered.promise, open: () => gate.release.resolve() };
		},
		async close() {
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()));
			});
		},
	};
}

async function readRequest(request: IncomingMessage): Promise<FauxRequest> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(Buffer.from(chunk));
	const raw = Buffer.concat(chunks).toString("utf8");
	return {
		method: request.method ?? "",
		path: request.url ?? "/",
		body: raw.length === 0 ? undefined : (JSON.parse(raw) as unknown),
	};
}

function handleRequest(state: FauxOpikState, request: FauxRequest, response: ServerResponse, baseUrl: string): void {
	const url = new URL(request.path, baseUrl);
	const path = url.pathname;
	if (request.method === "GET" && path === "/api/v1/private/datasets") {
		sendJson(response, 200, {
			content: [{ id: DATASET_ID, name: DATASET_NAME, project_id: PROJECT_ID }],
			page: 1,
			size: 1,
			total: 1,
			sortable_by: [],
		});
		return;
	}
	if (request.method === "GET" && path === `/api/v1/private/datasets/${DATASET_ID}`) {
		sendJson(response, 200, { id: DATASET_ID, name: DATASET_NAME, project_id: PROJECT_ID });
		return;
	}
	if (request.method === "GET" && path === `/api/v1/private/projects/${PROJECT_ID}`) {
		sendJson(response, 200, { id: PROJECT_ID, name: PROJECT_NAME });
		return;
	}
	if (request.method === "GET" && path === `/api/v1/private/datasets/${DATASET_ID}/versions`) {
		if (state.failVersionReads) {
			response.writeHead(500).end();
			return;
		}
		const page = Number(url.searchParams.get("page"));
		sendJson(response, 200, {
			content: page === 1 ? [versionRecord(state.items.length)] : [],
			page,
			size: 100,
			total: 1,
		});
		return;
	}
	if (
		request.method === "GET" &&
		path === `/api/v1/private/datasets/${DATASET_ID}/versions/hash/${encodeURIComponent(VERSION_HASH)}`
	) {
		sendJson(response, 200, versionRecord(state.items.length));
		return;
	}
	if (request.method === "GET" && path === `/api/v1/private/datasets/${DATASET_ID}/items/experiments/items`) {
		const selectedValue = url.searchParams.get("experiment_ids");
		const selected = selectedValue ? (JSON.parse(selectedValue) as unknown) : [];
		const experimentIds = Array.isArray(selected)
			? selected.filter((value): value is string => typeof value === "string")
			: [];
		const content = state.items.map((item) => ({
			id: item.id,
			experiment_items: [...state.experimentItems.values()].filter(
				(association) =>
					association.dataset_item_id === item.id && experimentIds.includes(String(association.experiment_id)),
			),
		}));
		sendJson(response, 200, { content, page: 1, size: 25, total: content.length });
		return;
	}
	if (request.method === "GET" && path === `/api/v1/private/datasets/${DATASET_ID}/items`) {
		const page = Number(url.searchParams.get("page"));
		const size = Number(url.searchParams.get("size"));
		const content = state.items.slice((page - 1) * size, page * size);
		sendJson(response, 200, {
			content,
			page,
			size: content.length,
			total: state.items.length,
			columns: [],
			sortable_by: [],
		});
		return;
	}
	const experimentPath = /^\/api\/v1\/private\/experiments\/([^/]+)$/.exec(path);
	if (request.method === "GET" && experimentPath) {
		const experiment = state.experiments.get(experimentPath[1] ?? "");
		if (!experiment) {
			response.writeHead(404).end();
			return;
		}
		sendJson(response, 200, { ...experiment, items_count: state.items.length });
		return;
	}
	if (request.method === "PATCH" && experimentPath) {
		const experiment = state.experiments.get(experimentPath[1] ?? "");
		if (!experiment || !isRecord(request.body) || typeof request.body.status !== "string") {
			response.writeHead(404).end();
			return;
		}
		state.patchStatuses.push(request.body.status);
		experiment.status = request.body.status;
		response.writeHead(204).end();
		return;
	}
	if (request.method === "POST" && path === "/api/v1/private/experiments") {
		if (!isRecord(request.body) || typeof request.body.id !== "string") throw new Error("Invalid faux experiment");
		state.experiments.set(request.body.id, {
			id: request.body.id,
			name: request.body.name,
			dataset_id: DATASET_ID,
			dataset_name: request.body.dataset_name,
			project_id: request.body.project_id,
			dataset_version_id: request.body.dataset_version_id,
			status: request.body.status,
			metadata: request.body.metadata,
		});
		response.writeHead(201, { location: `${baseUrl}${path}/${request.body.id}` }).end();
		return;
	}
	const tracePath = /^\/api\/v1\/private\/traces\/([^/]+)$/.exec(path);
	if (request.method === "GET" && tracePath) {
		const trace = state.traces.get(tracePath[1] ?? "");
		if (!trace) {
			response.writeHead(404).end();
			return;
		}
		sendJson(response, 200, trace);
		return;
	}
	if (request.method === "POST" && path === "/api/v1/private/traces") {
		if (!isRecord(request.body) || typeof request.body.id !== "string") throw new Error("Invalid faux trace");
		const traceId = request.body.id;
		state.traces.set(traceId, {
			...request.body,
			project_id: PROJECT_ID,
			created_by: "evaluation-integration-fixture",
			feedback_scores: [],
		});
		response.writeHead(201, { location: `${baseUrl}${path}/${traceId}` }).end();
		return;
	}
	const scorePath = /^\/api\/v1\/private\/traces\/([^/]+)\/feedback-scores$/.exec(path);
	if (request.method === "PUT" && scorePath) {
		const trace = state.traces.get(scorePath[1] ?? "");
		if (!trace || !isRecord(request.body)) {
			response.writeHead(404).end();
			return;
		}
		trace.feedback_scores = [
			{
				name: request.body.name,
				value: request.body.value,
				source: request.body.source,
				reason: request.body.reason,
				created_by: "evaluation-integration-fixture",
				value_by_author: {
					"evaluation-integration-fixture": {
						value: request.body.value,
						source: request.body.source,
						reason: request.body.reason,
					},
				},
			},
		];
		response.writeHead(204).end();
		return;
	}
	const experimentItemPath = /^\/api\/v1\/private\/experiments\/items\/([^/]+)$/.exec(path);
	if (request.method === "GET" && experimentItemPath) {
		const item = state.experimentItems.get(experimentItemPath[1] ?? "");
		if (!item) {
			response.writeHead(404).end();
			return;
		}
		sendJson(response, 200, item);
		return;
	}
	if (request.method === "POST" && path === "/api/v1/private/experiments/items") {
		if (!isRecord(request.body) || !Array.isArray(request.body.experiment_items))
			throw new Error("Invalid faux experiment item");
		for (const value of request.body.experiment_items) {
			if (!isRecord(value) || typeof value.id !== "string") throw new Error("Invalid faux experiment item row");
			state.experimentItems.set(value.id, value);
		}
		response.writeHead(204).end();
		return;
	}
	response.writeHead(404).end();
}

function versionRecord(itemsTotal: number): Record<string, unknown> {
	return {
		id: VERSION_ID,
		dataset_id: DATASET_ID,
		version_hash: VERSION_HASH,
		version_name: "fixed",
		items_total: itemsTotal,
	};
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
	response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
