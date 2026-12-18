import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type {
	EvaluationExperimentFinalizationResult,
	ExperimentFinalizationInput,
} from "../src/evaluation/experiment-finalization.ts";
import type {
	EvaluationExperimentPreparationResult,
	EvaluationExperimentReconciliationResult,
	ExperimentPreparationInput,
} from "../src/evaluation/experiment-preparation.ts";
import { FAUX_FIXTURE_CONTENT } from "../src/evaluation/faux-provider.ts";
import { createPiSdkEvaluationRunner } from "../src/evaluation/pi-sdk-runner.ts";
import { LocalRunController } from "../src/evaluation/run-controller.ts";
import type { EvaluationRunItemResult, EvaluationRunItemResultInput } from "../src/evaluation/run-item-results.ts";
import { EvaluationRunStore } from "../src/evaluation/run-store.ts";
import type { EvaluationRunner, EvaluationRunnerOutcome } from "../src/evaluation/runner.ts";
import { EvaluationSnapshotStore } from "../src/evaluation/snapshot-store.ts";
import type {
	EvaluationDatasetSnapshotDraft,
	EvaluationRunRecord,
	EvaluationSnapshotItem,
} from "../src/evaluation/types.ts";
import type { EvaluationWriteDescriptor } from "../src/evaluation/write-claims.ts";
import { EvaluationWriteClaimStore } from "../src/evaluation/write-claims.ts";

const target = { url: "http://127.0.0.1:5173", workspace: "run-test" };

test("scheduler persists each running item before calling the runner and each terminal item before advancing", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-order-"));
	let calls = 0;
	const observedStartedAt: string[] = [];
	let runId = "";
	let runStore: EvaluationRunStore;
	const runner: EvaluationRunner = {
		run: async (request) => {
			calls++;
			const view = await runStore.read(runId);
			assert.equal(view.kind, "recovery_required");
			if (view.kind !== "recovery_required") assert.fail("active run lease must be visible to the runner");
			const itemIndex = calls - 1;
			assert.equal(view.record.items[itemIndex]?.sampleId, request.sampleId);
			assert.equal(view.record.items[itemIndex]?.state.kind, "running");
			observedStartedAt.push(await readRunningStartedAt(runStore, runId, itemIndex));
			if (itemIndex > 0) assert.equal(view.record.items[itemIndex - 1]?.state.kind, "scored");
			return { kind: "result", output: `prediction-${itemIndex}` };
		},
	};
	const fixture = await createFixture(agentDir, runner, [
		manualSample(uuid("ordered-1"), "first", "prediction-0"),
		manualSample(uuid("ordered-2"), "second", "gold-only-2"),
	]);
	runStore = fixture.runStore;
	runId = fixture.run.runId;
	try {
		const handle = await fixture.controller.start(runId);
		const completed = await handle.completion;
		assert.equal(calls, 2);
		assert.equal(completed.state.kind, "completed");
		assert.deepEqual(
			completed.items.map((item) => item.state.kind),
			["scored", "scored"],
		);
		for (let index = 0; index < completed.items.length; index++) {
			const state = completed.items[index]!.state;
			assert.equal(state.kind, "scored");
			if (state.kind === "scored") {
				assert.equal(state.output, `prediction-${index}`);
				assert.equal(state.score, index === 0 ? 1 : 0);
				assert.ok(state.durationMs >= 0);
				assert.equal(state.startedAt, observedStartedAt[index]);
			}
		}
		assert.equal(JSON.stringify(completed).includes("gold-only-2"), false);
		assert.equal(Object.hasOwn(completed, "usage"), false);
		const persisted = await new EvaluationRunStore(agentDir).read(runId);
		assert.equal(persisted.kind, "ready");
		if (persisted.kind !== "ready") assert.fail("completed record should be readable by a fresh store");
		for (let index = 0; index < persisted.record.items.length; index++) {
			const persistedState: EvaluationRunRecord["items"][number]["state"] = persisted.record.items[index]!.state;
			if (persistedState.kind !== "scored") assert.fail("completed item should remain scored");
			assert.equal(persistedState.startedAt, observedStartedAt[index]);
		}
	} finally {
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("invalid snapshot input is task_failed without calling the runner or assigning a score", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-invalid-"));
	let calls = 0;
	const fixture = await createFixture(
		agentDir,
		{
			run: async () => {
				calls++;
				return { kind: "result", output: "not-used" };
			},
		},
		[
			{
				kind: "snapshot_item",
				item: {
					id: uuid("invalid-input"),
					data: { expected_output: "gold" },
					validation: { kind: "invalid_input", reason: "input_missing" },
				},
			},
		],
	);
	try {
		const processingWindowStart = new Date().toISOString();
		const handle = await fixture.controller.start(fixture.run.runId);
		const completed = await handle.completion;
		const processingWindowEnd = new Date().toISOString();
		assert.equal(calls, 0);
		const state = completed.items[0]?.state;
		if (state?.kind !== "task_failed") assert.fail("invalid snapshot input should remain a task failure");
		assert.equal(state.code, "invalid_input");
		assert.ok(state.startedAt);
		assert.equal(Object.hasOwn(state, "durationMs"), false);
		const startedAt = Date.parse(state.startedAt);
		assert.ok(startedAt >= Date.parse(processingWindowStart));
		assert.ok(startedAt <= Date.parse(processingWindowEnd));
		assert.equal(completed.state.kind, "completed");
	} finally {
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("infrastructure failure stops later items and preserves pending work", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-infra-"));
	const calls: string[] = [];
	let observedStartedAt = "";
	let runStore!: EvaluationRunStore;
	let runId = "";
	const fixture = await createFixture(
		agentDir,
		{
			run: async ({ sampleId }) => {
				calls.push(sampleId);
				observedStartedAt = await readRunningStartedAt(runStore, runId, calls.length - 1);
				return { kind: "infrastructure_failed", code: "provider_failed" };
			},
		},
		[manualSample(uuid("infra-1"), "first", "gold-1"), manualSample(uuid("infra-2"), "second", "gold-2")],
	);
	runStore = fixture.runStore;
	runId = fixture.run.runId;
	try {
		const completed = await (await fixture.controller.start(fixture.run.runId)).completion;
		assert.deepEqual(calls, [fixture.run.items[0]?.sampleId]);
		assert.deepEqual(completed.state, { kind: "failed", code: "provider_failed" });
		const failed = completed.items[0]?.state;
		if (failed?.kind !== "infrastructure_failed") assert.fail("runner failure should be preserved");
		assert.equal(failed.startedAt, observedStartedAt);
		assert.deepEqual(
			completed.items.map((item) => item.state.kind),
			["infrastructure_failed", "pending"],
		);
	} finally {
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("output_too_large outcome retains the durable running startedAt", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-output-too-large-"));
	let observedStartedAt = "";
	let runStore!: EvaluationRunStore;
	let runId = "";
	const fixture = await createFixture(
		agentDir,
		{
			run: async () => {
				observedStartedAt = await readRunningStartedAt(runStore, runId, 0);
				return { kind: "task_failed", code: "output_too_large" };
			},
		},
		[manualSample(uuid("output-too-large"), "prompt", "gold")],
	);
	runStore = fixture.runStore;
	runId = fixture.run.runId;
	try {
		const completed = await (await fixture.controller.start(runId)).completion;
		const state = completed.items[0]?.state;
		if (state?.kind !== "task_failed") assert.fail("oversized output should remain a task failure");
		assert.equal(state.code, "output_too_large");
		assert.equal(state.startedAt, observedStartedAt);
		assert.ok((state.durationMs ?? -1) >= 0);
	} finally {
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("cancel waits for runner cleanup and leaves partial results plus pending items", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-cancel-"));
	const secondStarted = deferred<void>();
	const cleanupStarted = deferred<void>();
	const finishCleanup = deferred<void>();
	const calls: string[] = [];
	const observedStartedAt: string[] = [];
	let runStore!: EvaluationRunStore;
	let runId = "";
	const fixture = await createFixture(
		agentDir,
		{
			run: async ({ sampleId, signal }) => {
				calls.push(sampleId);
				observedStartedAt.push(await readRunningStartedAt(runStore, runId, calls.length - 1));
				if (calls.length === 1) return { kind: "result", output: "prediction-1" };
				secondStarted.resolve();
				return new Promise<EvaluationRunnerOutcome>((resolve) => {
					signal.addEventListener(
						"abort",
						() => {
							cleanupStarted.resolve();
							void finishCleanup.promise.then(() => resolve({ kind: "cancelled" }));
						},
						{ once: true },
					);
				});
			},
		},
		[
			manualSample(uuid("cancel-1"), "one", "prediction-1"),
			manualSample(uuid("cancel-2"), "two", "prediction-2"),
			manualSample(uuid("cancel-3"), "three", "prediction-3"),
		],
	);
	runStore = fixture.runStore;
	runId = fixture.run.runId;
	try {
		await fixture.controller.start(fixture.run.runId);
		await secondStarted.promise;
		let cancelled = false;
		const cancellation = fixture.controller.cancel(fixture.run.runId).then((record) => {
			cancelled = true;
			return record;
		});
		await cleanupStarted.promise;
		await Promise.resolve();
		assert.equal(cancelled, false);
		finishCleanup.resolve();
		const record = await cancellation;
		assert.deepEqual(calls, [fixture.run.items[0]?.sampleId, fixture.run.items[1]?.sampleId]);
		assert.deepEqual(record.state, { kind: "cancelled" });
		assert.deepEqual(
			record.items.map((item) => item.state.kind),
			["scored", "cancelled", "pending"],
		);
		const scored = record.items[0]?.state;
		const cancelledState = record.items[1]?.state;
		if (scored?.kind !== "scored") assert.fail("first item should retain its score");
		if (cancelledState?.kind !== "cancelled") assert.fail("active item should be cancelled");
		assert.equal(scored.startedAt, observedStartedAt[0]);
		assert.equal(cancelledState.startedAt, observedStartedAt[1]);
		assert.equal(Object.hasOwn(record.items[2]!.state, "startedAt"), false);
	} finally {
		finishCleanup.resolve();
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("active deadline aborts the current item and preserves the original deadline", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-active-deadline-"));
	const runnerStarted = deferred<void>();
	let calls = 0;
	let observedStartedAt = "";
	let runStore!: EvaluationRunStore;
	let runId = "";
	let activeSignal: AbortSignal | undefined;
	const fixture = await createFixture(
		agentDir,
		{
			run: async ({ signal }) => {
				calls++;
				observedStartedAt = await readRunningStartedAt(runStore, runId, 0);
				activeSignal = signal;
				runnerStarted.resolve();
				return new Promise<EvaluationRunnerOutcome>((resolve) => {
					signal.addEventListener("abort", () => resolve({ kind: "cancelled" }), { once: true });
				});
			},
		},
		[
			manualSample(uuid("active-deadline-1"), "first", "first"),
			manualSample(uuid("active-deadline-2"), "pending", "pending"),
		],
	);
	runStore = fixture.runStore;
	runId = fixture.run.runId;
	try {
		const handle = await fixture.controller.start(fixture.run.runId);
		await runnerStarted.promise;
		const originalDeadline = handle.run.deadlineAt;
		t.mock.timers.tick(10 * 60 * 1000);
		const completed = await handle.completion;
		assert.equal(activeSignal?.aborted, true);
		assert.equal(calls, 1);
		assert.equal(completed.deadlineAt, originalDeadline);
		assert.deepEqual(completed.state, { kind: "interrupted", reason: "deadline_exceeded" });
		assert.deepEqual(
			completed.items.map((item) => item.state.kind),
			["interrupted", "pending"],
		);
		const interrupted = completed.items[0]?.state;
		if (interrupted?.kind !== "interrupted") assert.fail("active deadline should interrupt its item");
		assert.equal(interrupted.startedAt, observedStartedAt);
		assert.equal(Object.hasOwn(completed.items[1]!.state, "startedAt"), false);
	} finally {
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("deadline before runner invocation keeps the unstarted item pending without a terminal time", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-pre-run-deadline-"));
	let calls = 0;
	const fixture = await createFixture(
		agentDir,
		{
			run: async () => {
				calls++;
				return { kind: "result", output: "unexpected" };
			},
		},
		[manualSample(uuid("pre-run-deadline"), "prompt", "gold")],
	);
	const runningPersisted = deferred<void>();
	const finishPersist = deferred<void>();
	const originalUpdate = fixture.runStore.update.bind(fixture.runStore);
	let pauseRunningUpdate = true;
	fixture.runStore.update = async (record, lease) => {
		await originalUpdate(record, lease);
		if (pauseRunningUpdate && record.items[0]?.state.kind === "running") {
			pauseRunningUpdate = false;
			runningPersisted.resolve();
			await finishPersist.promise;
		}
	};
	try {
		const handle = await fixture.controller.start(fixture.run.runId);
		await runningPersisted.promise;
		t.mock.timers.tick(10 * 60 * 1000);
		finishPersist.resolve();
		const completed = await handle.completion;
		assert.equal(calls, 0);
		assert.deepEqual(completed.items[0]?.state, { kind: "pending" });
		assert.deepEqual(completed.state, { kind: "interrupted", reason: "deadline_exceeded" });
	} finally {
		finishPersist.resolve();
		fixture.runStore.update = originalUpdate;
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("cancel during snapshot initialization settles without calling the runner", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-init-cancel-"));
	let calls = 0;
	const fixture = await createFixture(
		agentDir,
		{
			run: async () => {
				calls++;
				return { kind: "result", output: "unexpected" };
			},
		},
		[manualSample(uuid("init-cancel"), "prompt", "gold")],
	);
	const initializationPaused = deferred<void>();
	const resumeInitialization = deferred<void>();
	pauseNextSnapshotRead(fixture.snapshotStore, initializationPaused, resumeInitialization);
	try {
		const start = fixture.controller.start(fixture.run.runId);
		await initializationPaused.promise;
		const cancellation = fixture.controller.cancel(fixture.run.runId);
		resumeInitialization.resolve();
		const handle = await start;
		const final = await cancellation;
		assert.equal(calls, 0);
		assert.deepEqual(final.state, { kind: "cancelled" });
		assert.deepEqual(final.items[0]?.state, { kind: "pending" });
		assert.deepEqual(await handle.completion, final);
	} finally {
		resumeInitialization.resolve();
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("settle during snapshot initialization waits without starting provider work", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-init-settle-"));
	let calls = 0;
	const fixture = await createFixture(
		agentDir,
		{
			run: async () => {
				calls++;
				return { kind: "result", output: "unexpected" };
			},
		},
		[manualSample(uuid("init-settle"), "prompt", "gold")],
	);
	const initializationPaused = deferred<void>();
	const resumeInitialization = deferred<void>();
	pauseNextSnapshotRead(fixture.snapshotStore, initializationPaused, resumeInitialization);
	try {
		const start = fixture.controller.start(fixture.run.runId);
		await initializationPaused.promise;
		const settling = fixture.controller.settle();
		resumeInitialization.resolve();
		const handle = await start;
		await settling;
		assert.equal(calls, 0);
		assert.deepEqual((await handle.completion).state, { kind: "cancelled" });
	} finally {
		resumeInitialization.resolve();
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("an empty fixed snapshot completes without calling the runner", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-empty-snapshot-"));
	let calls = 0;
	const fixture = await createFixture(
		agentDir,
		{
			run: async () => {
				calls++;
				return { kind: "result", output: "unexpected" };
			},
		},
		[],
	);
	try {
		const completed = await (await fixture.controller.start(fixture.run.runId)).completion;
		assert.equal(calls, 0);
		assert.deepEqual(completed.state, { kind: "completed" });
		assert.deepEqual(completed.items, []);
	} finally {
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("a failed terminal item write preserves running state and lease without rerunning", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-terminal-write-failure-"));
	let calls = 0;
	const fixture = await createFixture(
		agentDir,
		{
			run: async () => {
				calls++;
				return { kind: "result", output: "prediction" };
			},
		},
		[
			manualSample(uuid("terminal-write-1"), "first", "prediction"),
			manualSample(uuid("terminal-write-2"), "must remain pending", "later"),
		],
	);
	const originalUpdate = fixture.runStore.update.bind(fixture.runStore);
	fixture.runStore.update = async (record, lease) => {
		if (record.items[0]?.state.kind === "scored") throw new Error("injected terminal persistence failure");
		await originalUpdate(record, lease);
	};
	const leasePath = join(agentDir, "platforms", "opik", "evaluations", `${fixture.run.runId}.lease`);
	try {
		const handle = await fixture.controller.start(fixture.run.runId);
		await assert.rejects(handle.completion, /terminal persistence/i);
		const inspection = await fixture.runStore.read(fixture.run.runId);
		assert.equal(inspection.kind, "recovery_required");
		if (inspection.kind !== "recovery_required") assert.fail("failed durable write must retain its lease");
		assert.equal(inspection.leasePath, leasePath);
		assert.equal(inspection.record.state.kind, "running");
		assert.deepEqual(
			inspection.record.items.map((item) => item.state.kind),
			["running", "pending"],
		);
		assert.equal(calls, 1);
		await assert.rejects(fixture.controller.start(fixture.run.runId), /lease|recovery/i);
		assert.equal(calls, 1);
	} finally {
		fixture.runStore.update = originalUpdate;
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("lease release failure is reported without blocking later process runs", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-release-failure-"));
	let calls = 0;
	const fixture = await createFixture(
		agentDir,
		{
			run: async () => {
				calls++;
				return { kind: "result", output: "prediction" };
			},
		},
		[manualSample(uuid("release-failure"), "prompt", "prediction")],
	);
	const secondRun = await fixture.controller.create(fixture.snapshot.snapshotId);
	const originalUpdate = fixture.runStore.update.bind(fixture.runStore);
	const firstLeasePath = join(agentDir, "platforms", "opik", "evaluations", `${fixture.run.runId}.lease`);
	fixture.runStore.update = async (record, lease) => {
		await originalUpdate(record, lease);
		if (record.runId === fixture.run.runId && record.state.kind === "completed") {
			await unlink(firstLeasePath);
			await mkdir(firstLeasePath);
		}
	};
	try {
		const firstHandle = await fixture.controller.start(fixture.run.runId);
		await assert.rejects(firstHandle.completion, /lease could not be released/i);
		const inspection = await fixture.runStore.read(fixture.run.runId);
		assert.equal(inspection.kind, "recovery_required");
		if (inspection.kind !== "recovery_required")
			assert.fail("failed lease cleanup must remain visible for manual recovery");
		assert.equal(inspection.leasePath, firstLeasePath);
		await rm(firstLeasePath, { recursive: true });
		const secondHandle = await fixture.controller.start(secondRun.runId);
		assert.deepEqual((await secondHandle.completion).state, { kind: "completed" });
		assert.equal(calls, 2);
	} finally {
		fixture.runStore.update = originalUpdate;
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("settle rejects new work, cancels an active run, and waits for cleanup", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-settle-"));
	const started = deferred<void>();
	const cleanupStarted = deferred<void>();
	const finishCleanup = deferred<void>();
	const fixture = await createFixture(
		agentDir,
		{
			run: async ({ signal }) => {
				started.resolve();
				return new Promise<EvaluationRunnerOutcome>((resolve) => {
					signal.addEventListener(
						"abort",
						() => {
							cleanupStarted.resolve();
							void finishCleanup.promise.then(() => resolve({ kind: "cancelled" }));
						},
						{ once: true },
					);
				});
			},
		},
		[manualSample(uuid("settle-1"), "prompt", "gold")],
	);
	try {
		await fixture.controller.start(fixture.run.runId);
		await started.promise;
		let settled = false;
		const settling = fixture.controller.settle().then(() => {
			settled = true;
		});
		await cleanupStarted.promise;
		await assert.rejects(fixture.controller.create(fixture.snapshot.snapshotId), /settled|closing/i);
		await Promise.resolve();
		assert.equal(settled, false);
		finishCleanup.resolve();
		await settling;
		assert.equal(settled, true);
	} finally {
		finishCleanup.resolve();
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("crash recovery does not rerun a started item and explicitly resumes only pending items", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-recovery-"));
	const calls: string[] = [];
	const fixture = await createFixture(
		agentDir,
		{
			run: async ({ sampleId }) => {
				calls.push(sampleId);
				return { kind: "result", output: "new-result" };
			},
		},
		[
			manualSample(uuid("recover-1"), "started before crash", "gold-1"),
			manualSample(uuid("recover-2"), "known pending", "gold-2"),
		],
	);
	const leasePath = join(agentDir, "platforms", "opik", "evaluations", `${fixture.run.runId}.lease`);
	try {
		const lease = await fixture.runStore.acquireLease(fixture.run.runId);
		const persistedStartedAt = new Date().toISOString();
		const crashed: typeof fixture.run = {
			...fixture.run,
			deadlineAt: new Date(Date.now() + 60_000).toISOString(),
			state: { kind: "running" },
			items: [
				{ ...fixture.run.items[0]!, state: { kind: "running", startedAt: persistedStartedAt } },
				fixture.run.items[1]!,
			],
		};
		await fixture.runStore.update(crashed, lease);
		await lease.release();
		await writeFile(leasePath, "", { flag: "wx", mode: 0o600 });
		const before = await readFile(
			join(agentDir, "platforms", "opik", "evaluations", `${fixture.run.runId}.json`),
			"utf8",
		);
		const inspection = await fixture.controller.get(fixture.run.runId);
		assert.equal(inspection.kind, "recovery_required");
		if (inspection.kind !== "recovery_required") assert.fail("lease owner is unknown after simulated restart");
		assert.equal(inspection.leasePath, leasePath);
		assert.deepEqual(calls, []);
		assert.equal(
			await readFile(join(agentDir, "platforms", "opik", "evaluations", `${fixture.run.runId}.json`), "utf8"),
			before,
		);
		await assert.rejects(fixture.controller.resume(fixture.run.runId), /lease/i);
		await unlink(inspection.leasePath);
		const resumed = await fixture.controller.resume(fixture.run.runId);
		const final = await resumed.completion;
		assert.deepEqual(calls, [fixture.run.items[1]?.sampleId]);
		assert.deepEqual(
			final.items.map((item) => item.state.kind),
			["interrupted", "scored"],
		);
		assert.deepEqual(final.items[0]?.state, {
			kind: "interrupted",
			reason: "process_restarted",
			startedAt: persistedStartedAt,
		});
		assert.deepEqual(final.state, { kind: "interrupted", reason: "process_restarted" });
		assert.equal(final.deadlineAt, crashed.deadlineAt);
	} finally {
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("expired run keeps its original deadline and resumes no pending provider work", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-deadline-"));
	let calls = 0;
	const fixture = await createFixture(
		agentDir,
		{
			run: async () => {
				calls++;
				return { kind: "result", output: "unexpected" };
			},
		},
		[
			manualSample(uuid("deadline-1"), "was started", "gold-1"),
			manualSample(uuid("deadline-2"), "was pending", "gold-2"),
		],
	);
	try {
		const agedRecord = {
			...fixture.run,
			createdAt: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
		};
		await writeFile(
			join(agentDir, "platforms", "opik", "evaluations", `${fixture.run.runId}.json`),
			JSON.stringify(agedRecord),
			{ mode: 0o600 },
		);
		const lease = await fixture.runStore.acquireLease(fixture.run.runId);
		const expiredAt = new Date(Date.now() - 60_000).toISOString();
		await fixture.runStore.update(
			{
				...agedRecord,
				deadlineAt: expiredAt,
				state: { kind: "interrupted", reason: "deadline_exceeded" },
				items: [
					{ ...fixture.run.items[0]!, state: { kind: "interrupted", reason: "deadline_exceeded" } },
					fixture.run.items[1]!,
				],
			},
			lease,
		);
		await lease.release();
		const final = await (await fixture.controller.resume(fixture.run.runId)).completion;
		assert.equal(calls, 0);
		assert.equal(final.deadlineAt, expiredAt);
		assert.equal(final.items[1]?.state.kind, "pending");
		assert.deepEqual(final.state, { kind: "interrupted", reason: "deadline_exceeded" });
	} finally {
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("run binding mismatch is rejected without calling the runner", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-binding-"));
	let calls = 0;
	const fixture = await createFixture(
		agentDir,
		{
			run: async () => {
				calls++;
				return { kind: "result", output: "unexpected" };
			},
		},
		[manualSample(uuid("binding-1"), "prompt", "gold")],
	);
	try {
		const path = join(agentDir, "platforms", "opik", "evaluations", `${fixture.run.runId}.json`);
		const value: unknown = JSON.parse(await readFile(path, "utf8"));
		if (!isRecord(value)) assert.fail("stored run should be an object");
		value.target = { url: "http://127.0.0.1:5174", workspace: "other" };
		await writeFile(path, JSON.stringify(value), { mode: 0o600 });
		await assert.rejects(fixture.controller.start(fixture.run.runId), /snapshot|target|binding/i);
		assert.equal(calls, 0);
		const after = (await JSON.parse(await readFile(path, "utf8"))) as Record<string, unknown>;
		assert.deepEqual(after.target, { url: "http://127.0.0.1:5174", workspace: "other" });
	} finally {
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("process gate shares same-run start and prevents repeated completed runs", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-process-gate-"));
	const runnerStarted = deferred<void>();
	const finishRunner = deferred<void>();
	let firstCalls = 0;
	let secondCalls = 0;
	const snapshots = new EvaluationSnapshotStore(join(agentDir, "snapshots"));
	const store1 = new EvaluationRunStore(agentDir);
	const store2 = new EvaluationRunStore(agentDir);
	const firstController = new LocalRunController(
		store1,
		snapshots,
		{
			run: async () => {
				firstCalls++;
				runnerStarted.resolve();
				await finishRunner.promise;
				return { kind: "result", output: "prediction" };
			},
		},
		{ kind: "local" },
	);
	const secondController = new LocalRunController(
		store2,
		snapshots,
		{
			run: async () => {
				secondCalls++;
				return { kind: "result", output: "wrong-runner" };
			},
		},
		{ kind: "local" },
	);
	try {
		const snapshot = await publishSnapshot(snapshots, [
			manualSample(uuid("gate-1"), "first", "prediction"),
			manualSample(uuid("gate-2"), "second", "prediction"),
		]);
		const firstRun = await firstController.create(snapshot.snapshotId);
		const secondRun = await secondController.create(snapshot.snapshotId);
		const firstStart = firstController.start(firstRun.runId);
		const duplicateStart = firstController.start(firstRun.runId);
		assert.strictEqual(duplicateStart, firstStart);
		const handle = await firstStart;
		await runnerStarted.promise;
		await assert.rejects(firstController.start(secondRun.runId), /another.*active|already active/i);
		await assert.rejects(secondController.start(secondRun.runId), /another.*active|already active/i);
		assert.equal(firstCalls, 1);
		assert.equal(secondCalls, 0);
		finishRunner.resolve();
		const completed = await handle.completion;
		assert.equal(firstCalls, 2);
		const repeated = await firstController.start(firstRun.runId);
		assert.deepEqual(await repeated.completion, completed);
		assert.equal(firstCalls, 2);
		assert.equal(secondCalls, 0);
	} finally {
		finishRunner.resolve();
		await firstController.settle().catch(() => undefined);
		await secondController.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("another controller cannot treat a same-root run lease as owned", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-owner-same-root-"));
	const runnerStarted = deferred<void>();
	const finishRunner = deferred<void>();
	let activeSignal: AbortSignal | undefined;
	const fixture = await createFixture(
		agentDir,
		{
			run: async ({ signal }) => {
				activeSignal = signal;
				runnerStarted.resolve();
				await finishRunner.promise;
				return { kind: "result", output: "prediction" };
			},
		},
		[manualSample(uuid("same-root-owner"), "prompt", "prediction")],
	);
	const secondController = new LocalRunController(
		new EvaluationRunStore(agentDir),
		new EvaluationSnapshotStore(join(agentDir, "snapshots")),
		{ run: async () => ({ kind: "result", output: "wrong-controller" }) },
		{ kind: "local" },
	);
	const leasePath = join(agentDir, "platforms", "opik", "evaluations", `${fixture.run.runId}.lease`);
	try {
		const handle = await fixture.controller.start(fixture.run.runId);
		await runnerStarted.promise;
		await assert.rejects(secondController.start(fixture.run.runId), /another.*active|already active/i);
		const inspection = await secondController.get(fixture.run.runId);
		assert.equal(inspection.kind, "recovery_required");
		if (inspection.kind !== "recovery_required") assert.fail("another controller cannot own the active lease");
		assert.equal(inspection.leasePath, leasePath);
		const listed = await secondController.list();
		assert.equal(listed[0]?.kind, "recovery_required");
		await assert.rejects(secondController.start(fixture.run.runId), /another.*active|already active/i);
		await assert.rejects(secondController.cancel(fixture.run.runId), /lease|recovery/i);
		await secondController.settle();
		assert.equal(activeSignal?.aborted, false);
		finishRunner.resolve();
		assert.deepEqual((await handle.completion).state, { kind: "completed" });
	} finally {
		finishRunner.resolve();
		await fixture.controller.settle().catch(() => undefined);
		await secondController.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("another root cannot read or settle a process-active run with the same ID", async () => {
	const firstAgentDir = await mkdtemp(join(tmpdir(), "evaluation-run-owner-first-root-"));
	const secondAgentDir = await mkdtemp(join(tmpdir(), "evaluation-run-owner-second-root-"));
	const runnerStarted = deferred<void>();
	const finishRunner = deferred<void>();
	let activeSignal: AbortSignal | undefined;
	const firstSnapshotStore = new EvaluationSnapshotStore(join(firstAgentDir, "snapshots"));
	const secondSnapshotStore = new EvaluationSnapshotStore(join(secondAgentDir, "snapshots"));
	const firstRunStore = new EvaluationRunStore(firstAgentDir);
	const secondRunStore = new EvaluationRunStore(secondAgentDir);
	const firstController = new LocalRunController(
		firstRunStore,
		firstSnapshotStore,
		{
			run: async ({ signal }) => {
				activeSignal = signal;
				runnerStarted.resolve();
				await finishRunner.promise;
				return { kind: "result", output: "first-root" };
			},
		},
		{ kind: "local" },
	);
	const secondController = new LocalRunController(
		secondRunStore,
		secondSnapshotStore,
		{
			run: async () => ({ kind: "result", output: "second-root" }),
		},
		{ kind: "local" },
	);
	try {
		const firstSnapshot = await publishSnapshot(firstSnapshotStore, [
			manualSample(uuid("owner-first-sample"), "first root", "first-root"),
		]);
		const secondSnapshot = await publishSnapshot(secondSnapshotStore, [
			manualSample(uuid("owner-second-sample"), "second root", "second-root"),
		]);
		const firstRun = await firstController.create(firstSnapshot.snapshotId);
		const secondRun: EvaluationRunRecord = {
			...firstRun,
			contentHash: secondSnapshot.contentHash,
			items: secondSnapshot.itemIds.map((sampleId) => ({ sampleId, state: { kind: "pending" } })),
		};
		await secondRunStore.create(secondRun);
		const handle = await firstController.start(firstRun.runId);
		await runnerStarted.promise;
		const inspection = await secondController.get(firstRun.runId);
		assert.equal(inspection.kind, "ready");
		if (inspection.kind !== "ready") assert.fail("another root must read only its own run record");
		assert.equal(inspection.record.contentHash, secondSnapshot.contentHash);
		assert.equal(inspection.record.items[0]?.sampleId, secondSnapshot.itemIds[0]);
		await assert.rejects(secondController.start(firstRun.runId), /another.*active|already active/i);
		await secondController.settle();
		assert.equal(activeSignal?.aborted, false);
		finishRunner.resolve();
		assert.deepEqual((await handle.completion).state, { kind: "completed" });
	} finally {
		finishRunner.resolve();
		await firstController.settle().catch(() => undefined);
		await secondController.settle().catch(() => undefined);
		await Promise.all([
			rm(firstAgentDir, { recursive: true, force: true }),
			rm(secondAgentDir, { recursive: true, force: true }),
		]);
	}
});

test("the Pi SDK faux runner completes a controller run through its real source path", { timeout: 20000 }, async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-pi-sdk-"));
	const snapshots = new EvaluationSnapshotStore(join(agentDir, "snapshots"));
	const controller = new LocalRunController(
		new EvaluationRunStore(agentDir),
		snapshots,
		createPiSdkEvaluationRunner(),
		{ kind: "local" },
	);
	try {
		const snapshot = await publishSnapshot(snapshots, [
			manualSample(
				uuid("pi-integrated"),
				"Read the fixed fixture and return its exact contents.",
				`faux-e1-v1:${FAUX_FIXTURE_CONTENT}`,
			),
		]);
		const run = await controller.create(snapshot.snapshotId);
		const completed = await (await controller.start(run.runId)).completion;
		assert.deepEqual(completed.state, { kind: "completed" });
		assert.equal(completed.items[0]?.state.kind, "scored");
		if (completed.items[0]?.state.kind !== "scored") assert.fail("Pi SDK result should be scored");
		assert.equal(completed.items[0].state.score, 1);
		assert.equal(completed.items[0].state.output, `faux-e1-v1:${FAUX_FIXTURE_CONTENT}`);
	} finally {
		await controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("Opik start persists running state before prepare and skips runners when preparation is unknown", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-opik-prepare-unknown-"));
	let fixture!: RunFixture;
	let runnerCalls = 0;
	let publishCalls = 0;
	const events: string[] = [];
	const lifecycle: TestOpikLifecycle = {
		kind: "opik",
		target,
		preparer: {
			prepare: async ({ runId }) => {
				events.push("prepare");
				const leaseRead = await fixture.runStore.read(runId);
				assert.equal(leaseRead.kind, "recovery_required");
				if (leaseRead.kind !== "recovery_required") assert.fail("prepare must run under the held run lease");
				assert.deepEqual(leaseRead.record.state, { kind: "running" });
				assert.ok(leaseRead.record.deadlineAt);
				return { kind: "outcome_unknown", experimentId: uuid("unknown-experiment") };
			},
			reconcile: async () => ({ kind: "awaiting_explicit_prepare" }),
		},
		publisher: {
			publish: async () => {
				publishCalls++;
				return { kind: "outcome_unknown", stage: "trace" };
			},
			reconcile: async () => ({ kind: "awaiting_explicit_publish", stage: "preparation" }),
		},
	};
	fixture = await createOpikFixture(
		agentDir,
		{
			run: async () => {
				runnerCalls++;
				events.push("runner");
				return { kind: "result", output: "unexpected" };
			},
		},
		[manualSample(uuid("prepare-unknown-1"), "one", "one")],
		lifecycle,
	);
	try {
		const handle = await fixture.controller.start(fixture.run.runId);
		const completed = await handle.completion;
		assert.deepEqual(events, ["prepare"]);
		assert.equal(runnerCalls, 0);
		assert.equal(publishCalls, 0);
		assert.deepEqual(completed.state, { kind: "interrupted", reason: "remote_results_unresolved" });
		assert.deepEqual(
			completed.items.map((item) => item.state.kind),
			["pending"],
		);
	} finally {
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("Opik result publication waits for durable item state and blocks the next sample when unresolved", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-opik-publish-unknown-"));
	let fixture!: RunFixture;
	const events: string[] = [];
	const lifecycle: TestOpikLifecycle = {
		kind: "opik",
		target,
		preparer: {
			prepare: async () => ({ kind: "prepared", experimentId: uuid("publish-experiment") }),
			reconcile: async () => ({ kind: "awaiting_explicit_prepare" }),
		},
		publisher: {
			publish: async ({ sampleId }) => {
				events.push(`publish:${sampleId}`);
				const view = await fixture.runStore.read(fixture.run.runId);
				assert.equal(view.kind, "recovery_required");
				if (view.kind !== "recovery_required") assert.fail("publisher must run under the held lease");
				assert.equal(view.record.items[0]?.state.kind, "scored");
				assert.equal(view.record.items[1]?.state.kind, "pending");
				return { kind: "outcome_unknown", stage: "score" };
			},
			reconcile: async () => ({ kind: "awaiting_explicit_publish", stage: "preparation" }),
		},
	};
	fixture = await createOpikFixture(
		agentDir,
		{
			run: async ({ sampleId }) => {
				events.push(`runner:${sampleId}`);
				return { kind: "result", output: sampleId };
			},
		},
		[manualSample(uuid("publish-unknown-1"), "one", "one"), manualSample(uuid("publish-unknown-2"), "two", "two")],
		lifecycle,
	);
	try {
		const completed = await (await fixture.controller.start(fixture.run.runId)).completion;
		assert.deepEqual(events, [
			`runner:${fixture.run.items[0]!.sampleId}`,
			`publish:${fixture.run.items[0]!.sampleId}`,
		]);
		assert.deepEqual(completed.state, { kind: "interrupted", reason: "remote_results_unresolved" });
		assert.deepEqual(
			completed.items.map((item) => item.state.kind),
			["scored", "pending"],
		);
	} finally {
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("Opik publishes invalid input before continuing to the next valid sample", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-opik-invalid-input-"));
	let fixture!: RunFixture;
	const events: string[] = [];
	const lifecycle: TestOpikLifecycle = {
		kind: "opik",
		target,
		preparer: {
			prepare: async () => ({ kind: "prepared", experimentId: uuid("invalid-input-experiment") }),
			reconcile: async () => ({
				kind: "confirmed",
				experimentId: uuid("invalid-input-experiment"),
				status: "running",
			}),
		},
		publisher: {
			publish: async ({ sampleId }) => {
				events.push(`publish:${sampleId}`);
				const view = await fixture.runStore.read(fixture.run.runId);
				assert.equal(view.kind, "recovery_required");
				if (view.kind !== "recovery_required") assert.fail("invalid input must be stored before publishing");
				const item = view.record.items.find((entry) => entry.sampleId === sampleId);
				if (sampleId === fixture.run.items[0]!.sampleId) {
					if (item?.state.kind !== "task_failed")
						assert.fail("invalid input should be durable before publication");
					assert.equal(item.state.code, "invalid_input");
					assert.ok(item.state.startedAt);
				} else {
					assert.equal(item?.state.kind, "scored");
				}
				return {
					kind: "confirmed",
					traceId: uuid("invalid-input-trace"),
					experimentItemId: uuid("invalid-input-item"),
				};
			},
			reconcile: async () => ({ kind: "awaiting_explicit_publish", stage: "preparation" }),
		},
	};
	fixture = await createOpikFixture(
		agentDir,
		{
			run: async ({ sampleId }) => {
				events.push(`runner:${sampleId}`);
				return { kind: "result", output: "valid-output" };
			},
		},
		[
			{
				kind: "snapshot_item",
				item: {
					id: uuid("invalid-input-sample"),
					data: {},
					validation: { kind: "invalid_input", reason: "input_missing" },
				},
			},
			manualSample(uuid("invalid-input-next"), "valid", "valid-output"),
		],
		lifecycle,
	);
	try {
		const completed = await (await fixture.controller.start(fixture.run.runId)).completion;
		assert.deepEqual(events, [
			`publish:${fixture.run.items[0]!.sampleId}`,
			`runner:${fixture.run.items[1]!.sampleId}`,
			`publish:${fixture.run.items[1]!.sampleId}`,
		]);
		assert.deepEqual(completed.state, { kind: "completed" });
	} finally {
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("Opik publishes infrastructure failures and then stops later samples", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-opik-infrastructure-"));
	let fixture!: RunFixture;
	const events: string[] = [];
	const lifecycle: TestOpikLifecycle = {
		kind: "opik",
		target,
		preparer: {
			prepare: async () => ({ kind: "prepared", experimentId: uuid("infra-experiment") }),
			reconcile: async () => ({ kind: "confirmed", experimentId: uuid("infra-experiment"), status: "running" }),
		},
		publisher: {
			publish: async ({ sampleId }) => {
				events.push(`publish:${sampleId}`);
				const view = await fixture.runStore.read(fixture.run.runId);
				assert.equal(view.kind, "recovery_required");
				if (view.kind !== "recovery_required")
					assert.fail("infrastructure result must be stored before publishing");
				const item = view.record.items.find((entry) => entry.sampleId === sampleId);
				assert.equal(item?.state.kind, "infrastructure_failed");
				return { kind: "confirmed", traceId: uuid("infra-trace"), experimentItemId: uuid("infra-item") };
			},
			reconcile: async () => ({ kind: "awaiting_explicit_publish", stage: "preparation" }),
		},
	};
	fixture = await createOpikFixture(
		agentDir,
		{
			run: async () => {
				events.push("runner");
				return { kind: "infrastructure_failed", code: "provider_failed" };
			},
		},
		[
			manualSample(uuid("infra-publish-1"), "first", "first"),
			manualSample(uuid("infra-publish-2"), "later", "later"),
		],
		lifecycle,
	);
	try {
		const completed = await (await fixture.controller.start(fixture.run.runId)).completion;
		assert.deepEqual(events, ["runner", `publish:${fixture.run.items[0]!.sampleId}`]);
		assert.deepEqual(completed.state, { kind: "failed", code: "provider_failed" });
		assert.deepEqual(
			completed.items.map((item) => item.state.kind),
			["infrastructure_failed", "pending"],
		);
	} finally {
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("active Opik resume republishes stored terminal items before running pending items", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-opik-active-resume-"));
	let fixture!: RunFixture;
	const events: string[] = [];
	let prepareCalls = 0;
	let reconcileCalls = 0;
	const lifecycle: TestOpikLifecycle = {
		kind: "opik",
		target,
		preparer: {
			prepare: async () => {
				prepareCalls++;
				return { kind: "prepared", experimentId: uuid("active-resume-experiment") };
			},
			reconcile: async () => {
				reconcileCalls++;
				return { kind: "awaiting_explicit_prepare" };
			},
		},
		publisher: {
			publish: async ({ sampleId }) => {
				events.push(`publish:${sampleId}`);
				const view = await fixture.runStore.read(fixture.run.runId);
				assert.equal(view.kind, "recovery_required");
				if (view.kind !== "recovery_required") assert.fail("resume publication must retain the run lease");
				const item = view.record.items.find((entry) => entry.sampleId === sampleId);
				assert.ok(item && item.state.kind === "scored");
				return {
					kind: "confirmed",
					traceId: uuid(`active-resume-trace-${sampleId}`),
					experimentItemId: uuid(`active-resume-item-${sampleId}`),
				};
			},
			reconcile: async () => ({ kind: "awaiting_explicit_publish", stage: "preparation" }),
		},
	};
	fixture = await createOpikFixture(
		agentDir,
		{
			run: async ({ sampleId }) => {
				events.push(`runner:${sampleId}`);
				return { kind: "result", output: `new-${sampleId}` };
			},
		},
		[
			manualSample(uuid("active-resume-1"), "already scored", "old prediction"),
			manualSample(uuid("active-resume-2"), "pending", "new prediction"),
		],
		lifecycle,
	);
	const lease = await fixture.runStore.acquireLease(fixture.run.runId);
	const deadlineAt = new Date(Date.now() + 60_000).toISOString();
	const startedAt = new Date(Date.now() - 2_000).toISOString();
	await fixture.runStore.update(
		{
			...fixture.run,
			deadlineAt,
			state: { kind: "interrupted", reason: "remote_results_unresolved" },
			items: [
				{
					sampleId: fixture.run.items[0]!.sampleId,
					state: { kind: "scored", output: "old prediction", score: 1, durationMs: 17, startedAt },
				},
				fixture.run.items[1]!,
			],
		},
		lease,
	);
	await lease.release();
	try {
		const completed = await (await fixture.controller.resume(fixture.run.runId)).completion;
		assert.equal(prepareCalls, 1);
		assert.equal(reconcileCalls, 0);
		assert.deepEqual(events, [
			`publish:${fixture.run.items[0]!.sampleId}`,
			`runner:${fixture.run.items[1]!.sampleId}`,
			`publish:${fixture.run.items[1]!.sampleId}`,
		]);
		assert.deepEqual(completed.state, { kind: "completed" });
		assert.deepEqual(completed.items[0]?.state, {
			kind: "scored",
			output: "old prediction",
			score: 1,
			durationMs: 17,
			startedAt,
		});
	} finally {
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("active Opik resume with no pending items still prepares and republishes old results", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-opik-active-no-pending-"));
	let fixture!: RunFixture;
	let prepareCalls = 0;
	let publishCalls = 0;
	let reconcileCalls = 0;
	let runnerCalls = 0;
	const lifecycle: TestOpikLifecycle = {
		kind: "opik",
		target,
		preparer: {
			prepare: async () => {
				prepareCalls++;
				return { kind: "prepared", experimentId: uuid("active-empty-experiment") };
			},
			reconcile: async () => {
				reconcileCalls++;
				return { kind: "awaiting_explicit_prepare" };
			},
		},
		publisher: {
			publish: async () => {
				publishCalls++;
				return {
					kind: "confirmed",
					traceId: uuid("active-empty-trace"),
					experimentItemId: uuid("active-empty-item"),
				};
			},
			reconcile: async () => ({ kind: "awaiting_explicit_publish", stage: "preparation" }),
		},
	};
	fixture = await createOpikFixture(
		agentDir,
		{
			run: async () => {
				runnerCalls++;
				return { kind: "result", output: "unexpected" };
			},
		},
		[manualSample(uuid("active-empty"), "already scored", "prediction")],
		lifecycle,
	);
	const path = join(agentDir, "platforms", "opik", "evaluations", `${fixture.run.runId}.json`);
	await writeFile(
		path,
		JSON.stringify({
			...fixture.run,
			deadlineAt: new Date(Date.now() + 60_000).toISOString(),
			state: { kind: "interrupted", reason: "remote_results_unresolved" },
			items: [
				{
					sampleId: fixture.run.items[0]!.sampleId,
					state: {
						kind: "scored",
						output: "prediction",
						score: 1,
						durationMs: 6,
						startedAt: new Date(Date.now() - 1_000).toISOString(),
					},
				},
			],
		}),
		{ mode: 0o600 },
	);
	try {
		const completed = await (await fixture.controller.resume(fixture.run.runId)).completion;
		assert.equal(prepareCalls, 1);
		assert.equal(publishCalls, 1);
		assert.equal(reconcileCalls, 0);
		assert.equal(runnerCalls, 0);
		assert.deepEqual(completed.state, { kind: "completed" });
	} finally {
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("active Opik resume preserves cancelled and interrupted items without publishing or rerunning them", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-opik-resume-preserve-terminal-"));
	let fixture!: RunFixture;
	const events: string[] = [];
	const lifecycle: TestOpikLifecycle = {
		kind: "opik",
		target,
		preparer: {
			prepare: async () => ({ kind: "prepared", experimentId: uuid("resume-preserve-experiment") }),
			reconcile: async () => ({ kind: "awaiting_explicit_prepare" }),
		},
		publisher: {
			publish: async ({ sampleId }) => {
				events.push(`publish:${sampleId}`);
				return {
					kind: "confirmed",
					traceId: uuid(`resume-preserve-trace-${sampleId}`),
					experimentItemId: uuid(`resume-preserve-item-${sampleId}`),
				};
			},
			reconcile: async () => ({ kind: "awaiting_explicit_publish", stage: "preparation" }),
		},
	};
	fixture = await createOpikFixture(
		agentDir,
		{
			run: async ({ sampleId }) => {
				events.push(`runner:${sampleId}`);
				return { kind: "result", output: `prediction-${sampleId}` };
			},
		},
		[
			manualSample(uuid("resume-preserve-cancelled"), "cancelled", "one"),
			manualSample(uuid("resume-preserve-interrupted"), "interrupted", "two"),
			manualSample(uuid("resume-preserve-pending"), "pending", "three"),
		],
		lifecycle,
	);
	const lease = await fixture.runStore.acquireLease(fixture.run.runId);
	const startedAt = new Date(Date.now() - 2_000).toISOString();
	await fixture.runStore.update(
		{
			...fixture.run,
			deadlineAt: new Date(Date.now() + 60_000).toISOString(),
			state: { kind: "interrupted", reason: "remote_results_unresolved" },
			items: [
				{
					sampleId: fixture.run.items[0]!.sampleId,
					state: { kind: "cancelled", durationMs: 4, startedAt },
				},
				{
					sampleId: fixture.run.items[1]!.sampleId,
					state: { kind: "interrupted", reason: "process_restarted", startedAt },
				},
				fixture.run.items[2]!,
			],
		},
		lease,
	);
	await lease.release();
	try {
		const completed = await (await fixture.controller.resume(fixture.run.runId)).completion;
		assert.deepEqual(events, [
			`runner:${fixture.run.items[2]!.sampleId}`,
			`publish:${fixture.run.items[2]!.sampleId}`,
		]);
		assert.deepEqual(completed.items[0]?.state, { kind: "cancelled", durationMs: 4, startedAt });
		assert.deepEqual(completed.items[1]?.state, { kind: "interrupted", reason: "process_restarted", startedAt });
		assert.equal(completed.items[2]?.state.kind, "scored");
	} finally {
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("cancelling after Opik preparation prevents a resume publication hook", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-opik-cancel-prepared-"));
	let fixture!: RunFixture;
	let publisherCalls = 0;
	let runnerCalls = 0;
	const preparationStarted = deferred<void>();
	const finishPreparation = deferred<EvaluationExperimentPreparationResult>();
	const lifecycle: TestOpikLifecycle = {
		kind: "opik",
		target,
		preparer: {
			prepare: async () => {
				preparationStarted.resolve();
				return finishPreparation.promise;
			},
			reconcile: async () => ({ kind: "awaiting_explicit_prepare" }),
		},
		publisher: {
			publish: async () => {
				publisherCalls++;
				return {
					kind: "confirmed",
					traceId: uuid("cancel-prepared-trace"),
					experimentItemId: uuid("cancel-prepared-item"),
				};
			},
			reconcile: async () => ({ kind: "awaiting_explicit_publish", stage: "preparation" }),
		},
	};
	fixture = await createOpikFixture(
		agentDir,
		{
			run: async () => {
				runnerCalls++;
				return { kind: "result", output: "unexpected" };
			},
		},
		[manualSample(uuid("cancel-prepared-sample"), "already scored", "prediction")],
		lifecycle,
	);
	const lease = await fixture.runStore.acquireLease(fixture.run.runId);
	const startedAt = new Date(Date.now() - 2_000).toISOString();
	await fixture.runStore.update(
		{
			...fixture.run,
			deadlineAt: new Date(Date.now() + 60_000).toISOString(),
			state: { kind: "interrupted", reason: "remote_results_unresolved" },
			items: [
				{
					sampleId: fixture.run.items[0]!.sampleId,
					state: { kind: "scored", output: "prediction", score: 1, durationMs: 4, startedAt },
				},
			],
		},
		lease,
	);
	await lease.release();
	try {
		const resume = fixture.controller.resume(fixture.run.runId);
		await preparationStarted.promise;
		finishPreparation.resolve({ kind: "prepared", experimentId: uuid("cancel-prepared-experiment") });
		const cancellation = fixture.controller.cancel(fixture.run.runId);
		const handle = await resume;
		const completed = await cancellation;
		assert.deepEqual(await handle.completion, completed);
		assert.equal(publisherCalls, 0);
		assert.equal(runnerCalls, 0);
		assert.deepEqual(completed.state, { kind: "interrupted", reason: "remote_results_unresolved" });
		assert.equal(completed.items[0]?.state.kind, "scored");
	} finally {
		finishPreparation.resolve({ kind: "prepared", experimentId: uuid("cancel-prepared-experiment") });
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("cancel before a resumed run's first Opik hook preserves prior remote uncertainty", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-opik-resume-prehook-cancel-"));
	let fixture!: RunFixture;
	let prepareCalls = 0;
	let runnerCalls = 0;
	let publishCalls = 0;
	const lifecycle: TestOpikLifecycle = {
		kind: "opik",
		target,
		preparer: {
			prepare: async () => {
				prepareCalls++;
				return prepareCalls === 1
					? { kind: "outcome_unknown", experimentId: uuid("resume-prehook-experiment") }
					: { kind: "prepared", experimentId: uuid("resume-prehook-experiment") };
			},
			reconcile: async () => ({ kind: "awaiting_explicit_prepare" }),
		},
		publisher: {
			publish: async () => {
				publishCalls++;
				return {
					kind: "confirmed",
					traceId: uuid("resume-prehook-trace"),
					experimentItemId: uuid("resume-prehook-item"),
				};
			},
			reconcile: async () => ({ kind: "awaiting_explicit_publish", stage: "preparation" }),
		},
	};
	fixture = await createOpikFixture(
		agentDir,
		{
			run: async () => {
				runnerCalls++;
				return { kind: "result", output: "unexpected" };
			},
		},
		[manualSample(uuid("resume-prehook"), "pending", "gold")],
		lifecycle,
	);
	try {
		const initial = await (await fixture.controller.start(fixture.run.runId)).completion;
		assert.deepEqual(initial.state, { kind: "interrupted", reason: "remote_results_unresolved" });
		const originalDeadline = initial.deadlineAt;
		const transitionPersisted = deferred<void>();
		const finishTransition = deferred<void>();
		const originalUpdate = fixture.runStore.update.bind(fixture.runStore);
		let pauseTransition = true;
		fixture.runStore.update = async (record, lease) => {
			await originalUpdate(record, lease);
			if (
				pauseTransition &&
				record.state.kind === "running" &&
				record.items.every((item) => item.state.kind === "pending")
			) {
				pauseTransition = false;
				transitionPersisted.resolve();
				await finishTransition.promise;
			}
		};
		try {
			const resume = fixture.controller.resume(fixture.run.runId);
			await transitionPersisted.promise;
			const cancellation = fixture.controller.cancel(fixture.run.runId);
			finishTransition.resolve();
			const handle = await resume;
			const completed = await cancellation;
			assert.deepEqual(await handle.completion, completed);
			assert.equal(prepareCalls, 1);
			assert.equal(runnerCalls, 0);
			assert.equal(publishCalls, 0);
			assert.equal(completed.deadlineAt, originalDeadline);
			assert.deepEqual(completed.state, { kind: "interrupted", reason: "remote_results_unresolved" });
			assert.deepEqual(completed.items[0]?.state, { kind: "pending" });
		} finally {
			finishTransition.resolve();
			fixture.runStore.update = originalUpdate;
		}
	} finally {
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("a reconstructed Opik controller preserves uncertainty when resuming a running run with no pending items", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-opik-reconstructed-no-pending-"));
	let prepareCalls = 0;
	let publishCalls = 0;
	let runnerCalls = 0;
	const lifecycle: TestOpikLifecycle = {
		kind: "opik",
		target,
		preparer: {
			prepare: async () => {
				prepareCalls++;
				return { kind: "prepared", experimentId: uuid("reconstructed-no-pending-experiment") };
			},
			reconcile: async () => ({ kind: "awaiting_explicit_prepare" }),
		},
		publisher: {
			publish: async () => {
				publishCalls++;
				return {
					kind: "confirmed",
					traceId: uuid("reconstructed-no-pending-trace"),
					experimentItemId: uuid("reconstructed-no-pending-item"),
				};
			},
			reconcile: async () => ({ kind: "awaiting_explicit_publish", stage: "preparation" }),
		},
	};
	const runner: EvaluationRunner = {
		run: async () => {
			runnerCalls++;
			return { kind: "result", output: "unexpected" };
		},
	};
	const fixture = await createOpikFixture(
		agentDir,
		runner,
		[manualSample(uuid("reconstructed-no-pending"), "already terminal", "gold")],
		lifecycle,
	);
	const oldDeadline = new Date(Date.now() + 60_000).toISOString();
	const lease = await fixture.runStore.acquireLease(fixture.run.runId);
	await fixture.runStore.update(
		{
			...fixture.run,
			deadlineAt: oldDeadline,
			state: { kind: "running" },
			items: [{ sampleId: fixture.run.items[0]!.sampleId, state: { kind: "cancelled" } }],
		},
		lease,
	);
	await lease.release();
	const restarted = new LocalRunController(
		fixture.runStore,
		fixture.snapshotStore,
		runner,
		withTestFinalizer(lifecycle, fixture.runStore),
	);
	const transitionPersisted = deferred<void>();
	const finishTransition = deferred<void>();
	const originalUpdate = fixture.runStore.update.bind(fixture.runStore);
	let pauseTransition = true;
	fixture.runStore.update = async (record, ownerLease) => {
		await originalUpdate(record, ownerLease);
		if (
			pauseTransition &&
			record.state.kind === "running" &&
			record.items.every((item) => item.state.kind !== "pending")
		) {
			pauseTransition = false;
			transitionPersisted.resolve();
			await finishTransition.promise;
		}
	};
	try {
		const resume = restarted.resume(fixture.run.runId);
		await transitionPersisted.promise;
		const cancellation = restarted.cancel(fixture.run.runId);
		finishTransition.resolve();
		const handle = await resume;
		const completed = await cancellation;
		assert.deepEqual(await handle.completion, completed);
		assert.equal(completed.deadlineAt, oldDeadline);
		assert.deepEqual(completed.items[0]?.state, { kind: "cancelled" });
		assert.deepEqual(completed.state, { kind: "interrupted", reason: "remote_results_unresolved" });
		assert.equal(prepareCalls, 0);
		assert.equal(publishCalls, 0);
		assert.equal(runnerCalls, 0);
	} finally {
		finishTransition.resolve();
		fixture.runStore.update = originalUpdate;
		await restarted.settle().catch(() => undefined);
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("Opik prepare unknown takes precedence when cancellation arrives during the hook", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-opik-unknown-cancel-"));
	let fixture!: RunFixture;
	let runnerCalls = 0;
	let publisherCalls = 0;
	const prepareStarted = deferred<void>();
	const finishPrepare = deferred<EvaluationExperimentPreparationResult>();
	const lifecycle: TestOpikLifecycle = {
		kind: "opik",
		target,
		preparer: {
			prepare: async ({ signal }) => {
				prepareStarted.resolve();
				if (signal.aborted) assert.fail("prepare should start before cancellation");
				return finishPrepare.promise;
			},
			reconcile: async () => ({ kind: "awaiting_explicit_prepare" }),
		},
		publisher: {
			publish: async () => {
				publisherCalls++;
				return {
					kind: "confirmed",
					traceId: uuid("unknown-cancel-trace"),
					experimentItemId: uuid("unknown-cancel-item"),
				};
			},
			reconcile: async () => ({ kind: "awaiting_explicit_publish", stage: "preparation" }),
		},
	};
	fixture = await createOpikFixture(
		agentDir,
		{
			run: async () => {
				runnerCalls++;
				return { kind: "result", output: "unexpected" };
			},
		},
		[manualSample(uuid("unknown-cancel"), "one", "one")],
		lifecycle,
	);
	try {
		const start = fixture.controller.start(fixture.run.runId);
		await prepareStarted.promise;
		const cancellation = fixture.controller.cancel(fixture.run.runId);
		finishPrepare.resolve({ kind: "outcome_unknown", experimentId: uuid("unknown-cancel-experiment") });
		const handle = await start;
		const completed = await cancellation;
		assert.deepEqual(await handle.completion, completed);
		assert.equal(runnerCalls, 0);
		assert.equal(publisherCalls, 0);
		assert.deepEqual(completed.state, { kind: "interrupted", reason: "remote_results_unresolved" });
		assert.deepEqual(await fixture.runStore.read(fixture.run.runId), { kind: "ready", record: completed });
	} finally {
		finishPrepare.resolve({ kind: "outcome_unknown", experimentId: uuid("unknown-cancel-experiment") });
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("Opik cancellation waits for an in-flight prepare hook that throws without a claim", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-opik-abort-throw-no-claim-"));
	let fixture!: RunFixture;
	let runnerCalls = 0;
	let publisherCalls = 0;
	const hookStarted = deferred<void>();
	const abortObserved = deferred<void>();
	const finishHook = deferred<void>();
	const lifecycle: TestOpikLifecycle = {
		kind: "opik",
		target,
		preparer: {
			prepare: async ({ signal }) => {
				hookStarted.resolve();
				return new Promise<EvaluationExperimentPreparationResult>((_resolve, reject) => {
					signal.addEventListener(
						"abort",
						() => {
							abortObserved.resolve();
							void finishHook.promise.then(() => reject(new Error("request was in flight")));
						},
						{ once: true },
					);
				});
			},
			reconcile: async () => ({ kind: "awaiting_explicit_prepare" }),
		},
		publisher: {
			publish: async () => {
				publisherCalls++;
				return {
					kind: "confirmed",
					traceId: uuid("abort-no-claim-trace"),
					experimentItemId: uuid("abort-no-claim-item"),
				};
			},
			reconcile: async () => ({ kind: "awaiting_explicit_publish", stage: "preparation" }),
		},
	};
	fixture = await createOpikFixture(
		agentDir,
		{
			run: async () => {
				runnerCalls++;
				return { kind: "result", output: "unexpected" };
			},
		},
		[manualSample(uuid("abort-no-claim"), "one", "one")],
		lifecycle,
	);
	try {
		const start = fixture.controller.start(fixture.run.runId);
		await hookStarted.promise;
		let settled = false;
		const cancellation = fixture.controller.cancel(fixture.run.runId).then((record) => {
			settled = true;
			return record;
		});
		await abortObserved.promise;
		await Promise.resolve();
		assert.equal(settled, false);
		finishHook.resolve();
		const handle = await start;
		const completed = await cancellation;
		assert.deepEqual(await handle.completion, completed);
		assert.equal(runnerCalls, 0);
		assert.equal(publisherCalls, 0);
		assert.deepEqual(completed.state, { kind: "interrupted", reason: "remote_results_unresolved" });
		assert.equal((await fixture.runStore.read(fixture.run.runId)).kind, "ready");
	} finally {
		finishHook.resolve();
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("Opik cancellation after a prepare claim keeps that permanent claim unresolved", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-opik-abort-throw-with-claim-"));
	let fixture!: RunFixture;
	let claimOperationId = "";
	let runnerCalls = 0;
	const claimStarted = deferred<void>();
	const abortObserved = deferred<void>();
	const finishHook = deferred<void>();
	const claims = new EvaluationWriteClaimStore(agentDir);
	const lifecycle: TestOpikLifecycle = {
		kind: "opik",
		target,
		preparer: {
			prepare: async ({ runId, signal }) => {
				const descriptor: EvaluationWriteDescriptor = {
					schemaVersion: 1,
					kind: "experiment_create",
					owner: { kind: "run", runId },
					target,
					resourceId: uuid("claimed-abort-experiment"),
					payloadHash: "c".repeat(64),
				};
				const claim = await claims.claim(descriptor);
				claimOperationId = claim.operationId;
				claimStarted.resolve();
				return new Promise<EvaluationExperimentPreparationResult>((_resolve, reject) => {
					signal.addEventListener(
						"abort",
						() => {
							abortObserved.resolve();
							void finishHook.promise.then(() => reject(new Error("claim exists before readback")));
						},
						{ once: true },
					);
				});
			},
			reconcile: async () => ({ kind: "awaiting_explicit_prepare" }),
		},
		publisher: {
			publish: async () => ({
				kind: "confirmed",
				traceId: uuid("claimed-abort-trace"),
				experimentItemId: uuid("claimed-abort-item"),
			}),
			reconcile: async () => ({ kind: "awaiting_explicit_publish", stage: "preparation" }),
		},
	};
	fixture = await createOpikFixture(
		agentDir,
		{
			run: async () => {
				runnerCalls++;
				return { kind: "result", output: "unexpected" };
			},
		},
		[manualSample(uuid("claimed-abort"), "one", "one")],
		lifecycle,
	);
	try {
		const start = fixture.controller.start(fixture.run.runId);
		await claimStarted.promise;
		const cancellation = fixture.controller.cancel(fixture.run.runId);
		await abortObserved.promise;
		finishHook.resolve();
		const handle = await start;
		const completed = await cancellation;
		assert.deepEqual(await handle.completion, completed);
		assert.equal(runnerCalls, 0);
		assert.deepEqual(completed.state, { kind: "interrupted", reason: "remote_results_unresolved" });
		const claim = await claims.read(claimOperationId);
		assert.equal(claim.kind, "claimed_outcome_unknown");
		assert.equal((await fixture.runStore.read(fixture.run.runId)).kind, "ready");
	} finally {
		finishHook.resolve();
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("Opik cancellation waits for an in-flight publisher hook and preserves its claim", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-opik-publish-abort-throw-"));
	let fixture!: RunFixture;
	let claimOperationId = "";
	let runnerCalls = 0;
	let publisherCalls = 0;
	const hookStarted = deferred<void>();
	const abortObserved = deferred<void>();
	const finishHook = deferred<void>();
	const claims = new EvaluationWriteClaimStore(agentDir);
	const lifecycle: TestOpikLifecycle = {
		kind: "opik",
		target,
		preparer: {
			prepare: async () => ({ kind: "prepared", experimentId: uuid("publish-abort-experiment") }),
			reconcile: async () => ({ kind: "awaiting_explicit_prepare" }),
		},
		publisher: {
			publish: async ({ runId, sampleId, signal }) => {
				publisherCalls++;
				const claim = await claims.claim({
					schemaVersion: 1,
					kind: "trace_create",
					owner: { kind: "run_item", runId, datasetItemId: sampleId },
					target,
					resourceId: uuid(`publish-abort-trace-${sampleId}`),
					payloadHash: "d".repeat(64),
				});
				claimOperationId = claim.operationId;
				const view = await fixture.runStore.read(runId);
				assert.equal(view.kind, "recovery_required");
				if (view.kind !== "recovery_required") assert.fail("publish must hold the run lease");
				assert.deepEqual(
					view.record.items.map((item) => item.state.kind),
					["scored", "pending"],
				);
				return new Promise<EvaluationRunItemResult>((_resolve, reject) => {
					if (!signal) assert.fail("publish should receive the run abort signal");
					signal.addEventListener(
						"abort",
						() => {
							abortObserved.resolve();
							void finishHook.promise.then(() => reject(new Error("publish request was in flight")));
						},
						{ once: true },
					);
					hookStarted.resolve();
				});
			},
			reconcile: async () => ({ kind: "awaiting_explicit_publish", stage: "preparation" }),
		},
	};
	fixture = await createOpikFixture(
		agentDir,
		{
			run: async () => {
				runnerCalls++;
				return { kind: "result", output: "prediction" };
			},
		},
		[
			manualSample(uuid("publish-abort-first"), "first", "prediction"),
			manualSample(uuid("publish-abort-second"), "must remain pending", "later"),
		],
		lifecycle,
	);
	const anotherRun = await fixture.controller.create(fixture.snapshot.snapshotId);
	try {
		const handle = await fixture.controller.start(fixture.run.runId);
		await hookStarted.promise;
		let completionSettled = false;
		void handle.completion.then(
			() => {
				completionSettled = true;
			},
			() => {
				completionSettled = true;
			},
		);
		let cancellationSettled = false;
		const cancellation = fixture.controller.cancel(fixture.run.runId).then((record) => {
			cancellationSettled = true;
			return record;
		});
		await abortObserved.promise;
		await Promise.resolve();
		assert.equal(cancellationSettled, false);
		assert.equal(completionSettled, false);
		const inspection = await fixture.runStore.read(fixture.run.runId);
		assert.equal(inspection.kind, "recovery_required");
		if (inspection.kind !== "recovery_required") assert.fail("publisher must retain the lease until it settles");
		assert.deepEqual(
			inspection.record.items.map((item) => item.state.kind),
			["scored", "pending"],
		);
		await assert.rejects(fixture.controller.start(anotherRun.runId), /another.*active|already active/i);
		assert.equal(runnerCalls, 1);
		assert.equal(publisherCalls, 1);
		finishHook.resolve();
		const completed = await cancellation;
		assert.deepEqual(await handle.completion, completed);
		assert.deepEqual(completed.state, { kind: "interrupted", reason: "remote_results_unresolved" });
		assert.deepEqual(
			completed.items.map((item) => item.state.kind),
			["scored", "pending"],
		);
		assert.equal(runnerCalls, 1);
		assert.equal(publisherCalls, 1);
		assert.equal((await claims.read(claimOperationId)).kind, "claimed_outcome_unknown");
		assert.equal((await fixture.runStore.read(fixture.run.runId)).kind, "ready");
	} finally {
		finishHook.resolve();
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

for (const hookKind of ["prepare", "publish"] as const) {
	test(`Opik settle waits for an aborting ${hookKind} hook before releasing the run`, async () => {
		const agentDir = await mkdtemp(join(tmpdir(), `evaluation-run-opik-settle-${hookKind}-`));
		let fixture!: RunFixture;
		let runnerCalls = 0;
		let publisherCalls = 0;
		const hookStarted = deferred<void>();
		const abortObserved = deferred<void>();
		const finishHook = deferred<void>();
		const lifecycle: TestOpikLifecycle = {
			kind: "opik",
			target,
			preparer: {
				prepare: async ({ signal }) => {
					if (hookKind !== "prepare") return { kind: "prepared", experimentId: uuid("settle-publish-experiment") };
					return new Promise<EvaluationExperimentPreparationResult>((_resolve, reject) => {
						signal.addEventListener(
							"abort",
							() => {
								abortObserved.resolve();
								void finishHook.promise.then(() => reject(new Error("prepare request was in flight")));
							},
							{ once: true },
						);
						hookStarted.resolve();
					});
				},
				reconcile: async () => ({ kind: "awaiting_explicit_prepare" }),
			},
			publisher: {
				publish: async ({ signal }) => {
					if (hookKind !== "publish") {
						publisherCalls++;
						return {
							kind: "confirmed",
							traceId: uuid("settle-prepare-trace"),
							experimentItemId: uuid("settle-prepare-item"),
						};
					}
					publisherCalls++;
					return new Promise<EvaluationRunItemResult>((_resolve, reject) => {
						signal.addEventListener(
							"abort",
							() => {
								abortObserved.resolve();
								void finishHook.promise.then(() => reject(new Error("publish request was in flight")));
							},
							{ once: true },
						);
						hookStarted.resolve();
					});
				},
				reconcile: async () => ({ kind: "awaiting_explicit_publish", stage: "preparation" }),
			},
		};
		fixture = await createOpikFixture(
			agentDir,
			{
				run: async () => {
					runnerCalls++;
					return { kind: "result", output: "prediction" };
				},
			},
			[
				manualSample(uuid(`settle-${hookKind}-first`), "first", "prediction"),
				manualSample(uuid(`settle-${hookKind}-second`), "second", "later"),
			],
			lifecycle,
		);
		const anotherRun = await fixture.controller.create(fixture.snapshot.snapshotId);
		try {
			const start = fixture.controller.start(fixture.run.runId);
			await hookStarted.promise;
			const handle = await start;
			let completionSettled = false;
			void handle.completion.then(
				() => {
					completionSettled = true;
				},
				() => {
					completionSettled = true;
				},
			);
			let settleReturned = false;
			const settling = fixture.controller.settle().then(() => {
				settleReturned = true;
			});
			await abortObserved.promise;
			await assert.rejects(fixture.controller.create(fixture.snapshot.snapshotId), /settled|closing/i);
			await assert.rejects(fixture.controller.start(anotherRun.runId), /settled|closing/i);
			await assert.rejects(fixture.controller.resume(anotherRun.runId), /settled|closing/i);
			await Promise.resolve();
			assert.equal(settleReturned, false);
			assert.equal(completionSettled, false);
			const inspection = await fixture.runStore.read(fixture.run.runId);
			assert.equal(inspection.kind, "recovery_required");
			if (inspection.kind !== "recovery_required") assert.fail("settle must wait while the hook holds the lease");
			assert.equal(inspection.record.state.kind, "running");
			assert.deepEqual(
				inspection.record.items.map((item) => item.state.kind),
				hookKind === "prepare" ? ["pending", "pending"] : ["scored", "pending"],
			);
			finishHook.resolve();
			await settling;
			const completed = await handle.completion;
			assert.deepEqual(completed.state, { kind: "interrupted", reason: "remote_results_unresolved" });
			assert.deepEqual(
				completed.items.map((item) => item.state.kind),
				hookKind === "prepare" ? ["pending", "pending"] : ["scored", "pending"],
			);
			assert.equal(runnerCalls, hookKind === "prepare" ? 0 : 1);
			assert.equal(publisherCalls, hookKind === "prepare" ? 0 : 1);
			assert.equal((await fixture.runStore.read(fixture.run.runId)).kind, "ready");
		} finally {
			finishHook.resolve();
			await fixture.controller.settle().catch(() => undefined);
			await rm(agentDir, { recursive: true, force: true });
		}
	});
}

test("a new Opik start cancelled before its first hook uses local cancellation semantics", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-opik-cancel-before-hook-"));
	let fixture!: RunFixture;
	let prepareCalls = 0;
	let runnerCalls = 0;
	const lifecycle: TestOpikLifecycle = {
		kind: "opik",
		target,
		preparer: {
			prepare: async () => {
				prepareCalls++;
				return { kind: "prepared", experimentId: uuid("before-hook-experiment") };
			},
			reconcile: async () => ({ kind: "awaiting_explicit_prepare" }),
		},
		publisher: {
			publish: async () => ({
				kind: "confirmed",
				traceId: uuid("before-hook-trace"),
				experimentItemId: uuid("before-hook-item"),
			}),
			reconcile: async () => ({ kind: "awaiting_explicit_publish", stage: "preparation" }),
		},
	};
	fixture = await createOpikFixture(
		agentDir,
		{
			run: async () => {
				runnerCalls++;
				return { kind: "result", output: "unexpected" };
			},
		},
		[manualSample(uuid("cancel-before-hook"), "one", "one")],
		lifecycle,
	);
	const transitionPersisted = deferred<void>();
	const finishTransition = deferred<void>();
	const originalUpdate = fixture.runStore.update.bind(fixture.runStore);
	let pauseTransition = true;
	fixture.runStore.update = async (record, lease) => {
		await originalUpdate(record, lease);
		if (
			pauseTransition &&
			record.state.kind === "running" &&
			record.items.every((item) => item.state.kind === "pending")
		) {
			pauseTransition = false;
			transitionPersisted.resolve();
			await finishTransition.promise;
		}
	};
	try {
		const start = fixture.controller.start(fixture.run.runId);
		await transitionPersisted.promise;
		const cancellation = fixture.controller.cancel(fixture.run.runId);
		finishTransition.resolve();
		const handle = await start;
		const completed = await cancellation;
		assert.deepEqual(await handle.completion, completed);
		assert.equal(prepareCalls, 0);
		assert.equal(runnerCalls, 0);
		assert.deepEqual(completed.state, { kind: "cancelled" });
		assert.deepEqual(completed.items[0]?.state, { kind: "pending" });
		assert.equal((await fixture.runStore.read(fixture.run.runId)).kind, "ready");
	} finally {
		finishTransition.resolve();
		fixture.runStore.update = originalUpdate;
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("a non-abort Opik hook error retains its lease and clears the process gate", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-opik-hook-error-"));
	let fixture!: RunFixture;
	let runnerCalls = 0;
	let publisherCalls = 0;
	const lifecycle: TestOpikLifecycle = {
		kind: "opik",
		target,
		preparer: {
			prepare: async ({ runId }) => {
				if (runId === fixture.run.runId) throw new Error("prepare failed without abort");
				return { kind: "prepared", experimentId: uuid("hook-error-experiment") };
			},
			reconcile: async () => ({ kind: "awaiting_explicit_prepare" }),
		},
		publisher: {
			publish: async () => {
				publisherCalls++;
				return {
					kind: "confirmed",
					traceId: uuid("hook-error-trace"),
					experimentItemId: uuid("hook-error-item"),
				};
			},
			reconcile: async () => ({ kind: "awaiting_explicit_publish", stage: "preparation" }),
		},
	};
	fixture = await createOpikFixture(
		agentDir,
		{
			run: async () => {
				runnerCalls++;
				return { kind: "result", output: "prediction" };
			},
		},
		[manualSample(uuid("hook-error-first"), "first", "prediction")],
		lifecycle,
	);
	const secondRun = await fixture.controller.create(fixture.snapshot.snapshotId);
	try {
		const failed = await fixture.controller.start(fixture.run.runId);
		await assert.rejects(failed.completion, /prepare failed without abort/i);
		const inspection = await fixture.runStore.read(fixture.run.runId);
		assert.equal(inspection.kind, "recovery_required");
		if (inspection.kind !== "recovery_required") assert.fail("non-abort hook errors must retain the run lease");
		assert.equal(inspection.record.state.kind, "running");
		assert.deepEqual(
			inspection.record.items.map((item) => item.state.kind),
			["pending"],
		);
		const completed = await (await fixture.controller.start(secondRun.runId)).completion;
		assert.deepEqual(completed.state, { kind: "completed" });
		assert.equal(runnerCalls, 1);
		assert.equal(publisherCalls, 1);
	} finally {
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("Opik lease release failure rejects completion and clears the process gate", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-opik-release-failure-"));
	const lifecycle: TestOpikLifecycle = {
		kind: "opik",
		target,
		preparer: {
			prepare: async () => ({ kind: "prepared", experimentId: uuid("opik-release-experiment") }),
			reconcile: async () => ({ kind: "awaiting_explicit_prepare" }),
		},
		publisher: {
			publish: async ({ sampleId }) => ({
				kind: "confirmed",
				traceId: uuid(`opik-release-trace-${sampleId}`),
				experimentItemId: uuid(`opik-release-item-${sampleId}`),
			}),
			reconcile: async () => ({ kind: "awaiting_explicit_publish", stage: "preparation" }),
		},
	};
	const fixture = await createOpikFixture(
		agentDir,
		{ run: async () => ({ kind: "result", output: "prediction" }) },
		[manualSample(uuid("opik-release-first"), "first", "prediction")],
		lifecycle,
	);
	const secondRun = await fixture.controller.create(fixture.snapshot.snapshotId);
	const originalUpdate = fixture.runStore.update.bind(fixture.runStore);
	const firstLeasePath = join(agentDir, "platforms", "opik", "evaluations", `${fixture.run.runId}.lease`);
	let completedWrites = 0;
	fixture.runStore.update = async (record, lease) => {
		await originalUpdate(record, lease);
		if (record.runId === fixture.run.runId && record.state.kind === "completed" && ++completedWrites === 2) {
			await unlink(firstLeasePath);
			await mkdir(firstLeasePath);
		}
	};
	try {
		const firstHandle = await fixture.controller.start(fixture.run.runId);
		await assert.rejects(firstHandle.completion, /lease could not be released/i);
		const inspection = await fixture.runStore.read(fixture.run.runId);
		assert.equal(inspection.kind, "recovery_required");
		if (inspection.kind !== "recovery_required") assert.fail("failed Opik lease cleanup must remain visible");
		assert.equal(inspection.leasePath, firstLeasePath);
		await rm(firstLeasePath, { recursive: true });
		const second = await (await fixture.controller.start(secondRun.runId)).completion;
		assert.deepEqual(second.state, { kind: "completed" });
	} finally {
		fixture.runStore.update = originalUpdate;
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("Opik terminal persistence failure prevents publication and preserves the lease", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-opik-terminal-write-failure-"));
	let fixture!: RunFixture;
	let runnerCalls = 0;
	let publisherCalls = 0;
	const lifecycle: TestOpikLifecycle = {
		kind: "opik",
		target,
		preparer: {
			prepare: async () => ({ kind: "prepared", experimentId: uuid("terminal-write-experiment") }),
			reconcile: async () => ({ kind: "awaiting_explicit_prepare" }),
		},
		publisher: {
			publish: async () => {
				publisherCalls++;
				return {
					kind: "confirmed",
					traceId: uuid("terminal-write-trace"),
					experimentItemId: uuid("terminal-write-item"),
				};
			},
			reconcile: async () => ({ kind: "awaiting_explicit_publish", stage: "preparation" }),
		},
	};
	fixture = await createOpikFixture(
		agentDir,
		{
			run: async () => {
				runnerCalls++;
				return { kind: "result", output: "prediction" };
			},
		},
		[manualSample(uuid("terminal-write-failure"), "one", "prediction")],
		lifecycle,
	);
	const originalUpdate = fixture.runStore.update.bind(fixture.runStore);
	fixture.runStore.update = async (record, lease) => {
		if (record.items[0]?.state.kind === "scored") throw new Error("injected Opik item write failure");
		await originalUpdate(record, lease);
	};
	try {
		const handle = await fixture.controller.start(fixture.run.runId);
		await assert.rejects(handle.completion, /Opik item write failure/i);
		const inspection = await fixture.runStore.read(fixture.run.runId);
		assert.equal(inspection.kind, "recovery_required");
		if (inspection.kind !== "recovery_required") assert.fail("terminal persistence failure must retain the lease");
		assert.deepEqual(
			inspection.record.items.map((item) => item.state.kind),
			["running"],
		);
		assert.equal(runnerCalls, 1);
		assert.equal(publisherCalls, 0);
	} finally {
		fixture.runStore.update = originalUpdate;
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("failed Opik unresolved-state persistence retains the running lease", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-opik-unresolved-write-failure-"));
	let fixture!: RunFixture;
	let runnerCalls = 0;
	let publisherCalls = 0;
	const lifecycle: TestOpikLifecycle = {
		kind: "opik",
		target,
		preparer: {
			prepare: async () => ({ kind: "outcome_unknown", experimentId: uuid("unresolved-write-experiment") }),
			reconcile: async () => ({ kind: "awaiting_explicit_prepare" }),
		},
		publisher: {
			publish: async () => {
				publisherCalls++;
				return { kind: "outcome_unknown", stage: "trace" };
			},
			reconcile: async () => ({ kind: "awaiting_explicit_publish", stage: "preparation" }),
		},
	};
	fixture = await createOpikFixture(
		agentDir,
		{
			run: async () => {
				runnerCalls++;
				return { kind: "result", output: "unexpected" };
			},
		},
		[manualSample(uuid("unresolved-write-failure"), "one", "one")],
		lifecycle,
	);
	const originalUpdate = fixture.runStore.update.bind(fixture.runStore);
	fixture.runStore.update = async (record, lease) => {
		if (record.state.kind === "interrupted" && record.state.reason === "remote_results_unresolved")
			throw new Error("injected unresolved aggregate write failure");
		await originalUpdate(record, lease);
	};
	try {
		const handle = await fixture.controller.start(fixture.run.runId);
		await assert.rejects(handle.completion, /unresolved aggregate write failure/i);
		const inspection = await fixture.runStore.read(fixture.run.runId);
		assert.equal(inspection.kind, "recovery_required");
		if (inspection.kind !== "recovery_required") assert.fail("failed unresolved write must retain the lease");
		assert.deepEqual(inspection.record.state, { kind: "running" });
		assert.deepEqual(
			inspection.record.items.map((item) => item.state.kind),
			["pending"],
		);
		assert.equal(runnerCalls, 0);
		assert.equal(publisherCalls, 0);
	} finally {
		fixture.runStore.update = originalUpdate;
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("an active Opik resume that expires during persistence switches to read-only reconciliation", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-opik-expiry-transition-"));
	let fixture!: RunFixture;
	let prepareCalls = 0;
	let reconcileCalls = 0;
	let publisherReconcileCalls = 0;
	let runnerCalls = 0;
	const lifecycle: TestOpikLifecycle = {
		kind: "opik",
		target,
		preparer: {
			prepare: async () => {
				prepareCalls++;
				return { kind: "prepared", experimentId: uuid("expiry-transition-experiment") };
			},
			reconcile: async () => {
				reconcileCalls++;
				return {
					kind: "confirmed",
					experimentId: uuid("expiry-transition-experiment"),
					status: "running",
				};
			},
		},
		publisher: {
			publish: async () => ({
				kind: "confirmed",
				traceId: uuid("expiry-transition-trace"),
				experimentItemId: uuid("expiry-transition-item"),
			}),
			reconcile: async () => {
				publisherReconcileCalls++;
				return {
					kind: "confirmed",
					traceId: uuid("expiry-transition-trace"),
					experimentItemId: uuid("expiry-transition-item"),
				};
			},
		},
	};
	fixture = await createOpikFixture(
		agentDir,
		{
			run: async () => {
				runnerCalls++;
				return { kind: "result", output: "unexpected" };
			},
		},
		[
			manualSample(uuid("expiry-transition-1"), "started before restart", "one"),
			manualSample(uuid("expiry-transition-2"), "still pending", "two"),
		],
		lifecycle,
	);
	const lease = await fixture.runStore.acquireLease(fixture.run.runId);
	const expiredAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
	const startedAt = new Date(Date.now() - 1_000).toISOString();
	await fixture.runStore.update(
		{
			...fixture.run,
			deadlineAt: expiredAt,
			state: { kind: "running" },
			items: [
				{ sampleId: fixture.run.items[0]!.sampleId, state: { kind: "running", startedAt } },
				fixture.run.items[1]!,
			],
		},
		lease,
	);
	await lease.release();
	const transitionPersisted = deferred<void>();
	const finishTransition = deferred<void>();
	const originalUpdate = fixture.runStore.update.bind(fixture.runStore);
	let pauseTransition = true;
	fixture.runStore.update = async (record, ownerLease) => {
		await originalUpdate(record, ownerLease);
		if (pauseTransition && record.state.kind === "running" && record.items[0]?.state.kind === "interrupted") {
			pauseTransition = false;
			transitionPersisted.resolve();
			await finishTransition.promise;
		}
	};
	try {
		const resume = fixture.controller.resume(fixture.run.runId);
		await transitionPersisted.promise;
		t.mock.timers.tick(10 * 60 * 1000);
		finishTransition.resolve();
		const handle = await resume;
		const completed = await handle.completion;
		assert.equal(prepareCalls, 0);
		assert.equal(reconcileCalls, 1);
		assert.equal(publisherReconcileCalls, 0);
		assert.equal(runnerCalls, 0);
		assert.equal(completed.deadlineAt, expiredAt);
		assert.deepEqual(completed.items[0]?.state, {
			kind: "interrupted",
			reason: "deadline_exceeded",
			startedAt,
		});
		assert.deepEqual(completed.items[1]?.state, { kind: "pending" });
		assert.deepEqual(completed.state, { kind: "interrupted", reason: "deadline_exceeded" });
	} finally {
		finishTransition.resolve();
		fixture.runStore.update = originalUpdate;
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("Opik resume that expires during its state write stays unresolved before remote reconciliation", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-opik-expired-after-write-terminal-"));
	let fixture!: RunFixture;
	let prepareCalls = 0;
	let parentReconcileCalls = 0;
	let publishCalls = 0;
	let itemReconcileCalls = 0;
	let runnerCalls = 0;
	const statesSeenByReconciliation: string[] = [];
	const lifecycle: TestOpikLifecycle = {
		kind: "opik",
		target,
		preparer: {
			prepare: async () => {
				prepareCalls++;
				return { kind: "prepared", experimentId: uuid("expired-after-write-experiment") };
			},
			reconcile: async ({ runId }) => {
				parentReconcileCalls++;
				const view = await fixture.runStore.read(runId);
				assert.equal(view.kind, "recovery_required");
				if (view.kind !== "recovery_required") assert.fail("expired reconciliation must hold the run lease");
				statesSeenByReconciliation.push(view.record.state.kind);
				return { kind: "awaiting_explicit_prepare" };
			},
		},
		publisher: {
			publish: async () => {
				publishCalls++;
				return {
					kind: "confirmed",
					traceId: uuid("expired-after-write-trace"),
					experimentItemId: uuid("expired-after-write-item"),
				};
			},
			reconcile: async () => {
				itemReconcileCalls++;
				return {
					kind: "confirmed",
					traceId: uuid("expired-after-write-trace"),
					experimentItemId: uuid("expired-after-write-item"),
				};
			},
		},
	};
	fixture = await createOpikFixture(
		agentDir,
		{
			run: async () => {
				runnerCalls++;
				return { kind: "result", output: "unexpected" };
			},
		},
		[manualSample(uuid("expired-after-write-terminal"), "already scored", "prediction")],
		lifecycle,
	);
	const deadlineAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
	const startedAt = new Date(Date.now() - 1_000).toISOString();
	const seedLease = await fixture.runStore.acquireLease(fixture.run.runId);
	await fixture.runStore.update(
		{
			...fixture.run,
			deadlineAt,
			state: { kind: "interrupted", reason: "remote_results_unresolved" },
			items: [
				{
					sampleId: fixture.run.items[0]!.sampleId,
					state: { kind: "scored", output: "prediction", score: 1, durationMs: 4, startedAt },
				},
			],
		},
		seedLease,
	);
	await seedLease.release();
	const transitionPersisted = deferred<void>();
	const finishTransition = deferred<void>();
	const originalUpdate = fixture.runStore.update.bind(fixture.runStore);
	let pauseTransition = true;
	fixture.runStore.update = async (record, lease) => {
		await originalUpdate(record, lease);
		if (pauseTransition && record.state.kind === "running") {
			pauseTransition = false;
			transitionPersisted.resolve();
			await finishTransition.promise;
		}
	};
	try {
		const resume = fixture.controller.resume(fixture.run.runId);
		await transitionPersisted.promise;
		t.mock.timers.tick(10 * 60 * 1000);
		finishTransition.resolve();
		const handle = await resume;
		const completed = await handle.completion;
		assert.equal(statesSeenByReconciliation.length, 1);
		assert.notEqual(statesSeenByReconciliation[0], "completed");
		assert.equal(parentReconcileCalls, 1);
		assert.equal(prepareCalls, 0);
		assert.equal(publishCalls, 0);
		assert.equal(itemReconcileCalls, 0);
		assert.equal(runnerCalls, 0);
		assert.equal(completed.deadlineAt, deadlineAt);
		assert.deepEqual(completed.state, { kind: "interrupted", reason: "remote_results_unresolved" });
		assert.deepEqual(completed.items[0]?.state, {
			kind: "scored",
			output: "prediction",
			score: 1,
			durationMs: 4,
			startedAt,
		});
	} finally {
		finishTransition.resolve();
		fixture.runStore.update = originalUpdate;
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("expired Opik resume stays resumable when reconciliation throws before confirming terminal results", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-opik-expired-terminal-recovery-"));
	let fixture!: RunFixture;
	let prepareCalls = 0;
	let parentReconcileCalls = 0;
	let publishCalls = 0;
	let itemReconcileCalls = 0;
	let runnerCalls = 0;
	const statesSeenByReconciliation: string[] = [];
	const lifecycle: TestOpikLifecycle = {
		kind: "opik",
		target,
		preparer: {
			prepare: async () => {
				prepareCalls++;
				return { kind: "prepared", experimentId: uuid("expired-terminal-experiment") };
			},
			reconcile: async ({ runId }) => {
				parentReconcileCalls++;
				const view = await fixture.runStore.read(runId);
				assert.equal(view.kind, "recovery_required");
				if (view.kind !== "recovery_required") assert.fail("expired reconciliation must hold the run lease");
				statesSeenByReconciliation.push(view.record.state.kind);
				if (parentReconcileCalls === 1) throw new Error("injected parent reconciliation failure");
				return {
					kind: "confirmed",
					experimentId: uuid("expired-terminal-experiment"),
					status: "running",
				};
			},
		},
		publisher: {
			publish: async () => {
				publishCalls++;
				return {
					kind: "confirmed",
					traceId: uuid("expired-terminal-trace"),
					experimentItemId: uuid("expired-terminal-item"),
				};
			},
			reconcile: async () => {
				itemReconcileCalls++;
				return {
					kind: "confirmed",
					traceId: uuid("expired-terminal-trace"),
					experimentItemId: uuid("expired-terminal-item"),
				};
			},
		},
	};
	const runner: EvaluationRunner = {
		run: async () => {
			runnerCalls++;
			return { kind: "result", output: "unexpected" };
		},
	};
	fixture = await createOpikFixture(
		agentDir,
		runner,
		[manualSample(uuid("expired-terminal-result"), "already scored", "prediction")],
		lifecycle,
	);
	const createdAt = new Date(Date.now() - 180_000).toISOString();
	const deadlineAt = new Date(Date.now() - 60_000).toISOString();
	const startedAt = new Date(Date.now() - 120_000).toISOString();
	const runPath = join(agentDir, "platforms", "opik", "evaluations", `${fixture.run.runId}.json`);
	const agedRecord = { ...fixture.run, createdAt };
	await writeFile(runPath, JSON.stringify(agedRecord), { mode: 0o600 });
	const leasePath = join(agentDir, "platforms", "opik", "evaluations", `${fixture.run.runId}.lease`);
	const seedLease = await fixture.runStore.acquireLease(fixture.run.runId);
	await fixture.runStore.update(
		{
			...agedRecord,
			deadlineAt,
			state: { kind: "interrupted", reason: "remote_results_unresolved" },
			items: [
				{
					sampleId: fixture.run.items[0]!.sampleId,
					state: { kind: "scored", output: "prediction", score: 1, durationMs: 4, startedAt },
				},
			],
		},
		seedLease,
	);
	await seedLease.release();
	try {
		const failed = await fixture.controller.resume(fixture.run.runId);
		await assert.rejects(failed.completion, /injected parent reconciliation failure/i);
		assert.equal(statesSeenByReconciliation[0] === "completed", false);
		const inspection = await fixture.runStore.read(fixture.run.runId);
		assert.equal(inspection.kind, "recovery_required");
		if (inspection.kind !== "recovery_required") assert.fail("failed remote read must retain its lease");
		assert.equal(inspection.leasePath, leasePath);
		assert.notEqual(inspection.record.state.kind, "completed");
		assert.equal(inspection.record.deadlineAt, deadlineAt);
		assert.deepEqual(inspection.record.items[0]?.state, {
			kind: "scored",
			output: "prediction",
			score: 1,
			durationMs: 4,
			startedAt,
		});
		assert.equal(prepareCalls, 0);
		assert.equal(parentReconcileCalls, 1);
		assert.equal(publishCalls, 0);
		assert.equal(itemReconcileCalls, 0);
		assert.equal(runnerCalls, 0);
		await unlink(inspection.leasePath);
		const recovered = new LocalRunController(
			fixture.runStore,
			fixture.snapshotStore,
			runner,
			withTestFinalizer(lifecycle, fixture.runStore),
		);
		try {
			const completed = await (await recovered.resume(fixture.run.runId)).completion;
			assert.deepEqual(completed.state, { kind: "interrupted", reason: "remote_results_unresolved" });
			assert.equal(statesSeenByReconciliation.length, 2);
			assert.equal(
				statesSeenByReconciliation.every((state) => state !== "completed"),
				true,
			);
			assert.equal(completed.deadlineAt, deadlineAt);
			assert.equal(completed.items[0]?.state.kind, "scored");
			assert.equal(prepareCalls, 0);
			assert.equal(parentReconcileCalls, 2);
			assert.equal(publishCalls, 0);
			assert.equal(itemReconcileCalls, 1);
			assert.equal(runnerCalls, 0);
		} finally {
			await recovered.settle().catch(() => undefined);
		}
	} finally {
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("expired Opik resume reconciles only and keeps unpublishable terminal results unresolved", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-opik-expired-reconcile-"));
	let fixture!: RunFixture;
	let prepareCalls = 0;
	let parentReconcileCalls = 0;
	let publishCalls = 0;
	let itemReconcileCalls = 0;
	let runnerCalls = 0;
	const lifecycle: TestOpikLifecycle = {
		kind: "opik",
		target,
		preparer: {
			prepare: async () => {
				prepareCalls++;
				return { kind: "prepared", experimentId: uuid("expired-experiment") };
			},
			reconcile: async () => {
				parentReconcileCalls++;
				return { kind: "confirmed", experimentId: uuid("expired-experiment"), status: "running" };
			},
		},
		publisher: {
			publish: async () => {
				publishCalls++;
				return {
					kind: "confirmed",
					traceId: uuid("expired-trace"),
					experimentItemId: uuid("expired-item"),
				};
			},
			reconcile: async ({ sampleId }) => {
				itemReconcileCalls++;
				const view = await fixture.runStore.read(fixture.run.runId);
				assert.equal(view.kind, "recovery_required");
				if (view.kind !== "recovery_required") assert.fail("expired item reconciliation must hold the run lease");
				const item = view.record.items.find((entry) => entry.sampleId === sampleId);
				assert.equal(item?.state.kind, "scored");
				return { kind: "not_publishable", reason: "missing_started_at" };
			},
		},
	};
	fixture = await createOpikFixture(
		agentDir,
		{
			run: async () => {
				runnerCalls++;
				return { kind: "result", output: "unexpected" };
			},
		},
		[
			manualSample(uuid("expired-reconcile-1"), "was running", "one"),
			manualSample(uuid("expired-reconcile-2"), "old result", "two"),
		],
		lifecycle,
	);
	const runPath = join(agentDir, "platforms", "opik", "evaluations", `${fixture.run.runId}.json`);
	const agedRecord = { ...fixture.run, createdAt: new Date(Date.now() - 60_000).toISOString() };
	await writeFile(runPath, JSON.stringify(agedRecord), { mode: 0o600 });
	const lease = await fixture.runStore.acquireLease(fixture.run.runId);
	const deadlineAt = new Date(Date.now() - 1_000).toISOString();
	const startedAt = new Date(Date.now() - 10_000).toISOString();
	await fixture.runStore.update(
		{
			...agedRecord,
			deadlineAt,
			state: { kind: "running" },
			items: [
				{ sampleId: fixture.run.items[0]!.sampleId, state: { kind: "running", startedAt } },
				{
					sampleId: fixture.run.items[1]!.sampleId,
					state: { kind: "scored", output: "old output", score: 1, durationMs: 9 },
				},
			],
		},
		lease,
	);
	await lease.release();
	try {
		const completed = await (await fixture.controller.resume(fixture.run.runId)).completion;
		assert.equal(prepareCalls, 0);
		assert.equal(parentReconcileCalls, 1);
		assert.equal(publishCalls, 0);
		assert.equal(itemReconcileCalls, 1);
		assert.equal(runnerCalls, 0);
		assert.equal(completed.deadlineAt, deadlineAt);
		assert.deepEqual(completed.items[0]?.state, { kind: "interrupted", reason: "deadline_exceeded", startedAt });
		assert.deepEqual(completed.items[1]?.state, {
			kind: "scored",
			output: "old output",
			score: 1,
			durationMs: 9,
		});
		assert.deepEqual(completed.state, { kind: "interrupted", reason: "remote_results_unresolved" });
	} finally {
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("expired Opik resume reconciles even when no item is pending", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-opik-expired-no-pending-"));
	let fixture!: RunFixture;
	let prepareCalls = 0;
	let parentReconcileCalls = 0;
	let publishCalls = 0;
	let itemReconcileCalls = 0;
	let runnerCalls = 0;
	const lifecycle: TestOpikLifecycle = {
		kind: "opik",
		target,
		preparer: {
			prepare: async () => {
				prepareCalls++;
				return { kind: "prepared", experimentId: uuid("expired-empty-experiment") };
			},
			reconcile: async () => {
				parentReconcileCalls++;
				return {
					kind: "confirmed",
					experimentId: uuid("expired-empty-experiment"),
					status: "running",
				};
			},
		},
		publisher: {
			publish: async () => {
				publishCalls++;
				return {
					kind: "confirmed",
					traceId: uuid("expired-empty-trace"),
					experimentItemId: uuid("expired-empty-item"),
				};
			},
			reconcile: async () => {
				itemReconcileCalls++;
				return {
					kind: "confirmed",
					traceId: uuid("expired-empty-trace"),
					experimentItemId: uuid("expired-empty-item"),
				};
			},
		},
	};
	fixture = await createOpikFixture(
		agentDir,
		{
			run: async () => {
				runnerCalls++;
				return { kind: "result", output: "unexpected" };
			},
		},
		[manualSample(uuid("expired-no-pending"), "already scored", "prediction")],
		lifecycle,
	);
	const path = join(agentDir, "platforms", "opik", "evaluations", `${fixture.run.runId}.json`);
	const createdAt = new Date(Date.now() - 60_000).toISOString();
	const deadlineAt = new Date(Date.now() - 1_000).toISOString();
	const startedAt = new Date(Date.now() - 10_000).toISOString();
	await writeFile(
		path,
		JSON.stringify({
			...fixture.run,
			createdAt,
			deadlineAt,
			state: { kind: "interrupted", reason: "remote_results_unresolved" },
			items: [
				{
					sampleId: fixture.run.items[0]!.sampleId,
					state: { kind: "scored", output: "prediction", score: 1, durationMs: 5, startedAt },
				},
			],
		}),
		{ mode: 0o600 },
	);
	try {
		const completed = await (await fixture.controller.resume(fixture.run.runId)).completion;
		assert.equal(prepareCalls, 0);
		assert.equal(parentReconcileCalls, 1);
		assert.equal(publishCalls, 0);
		assert.equal(itemReconcileCalls, 1);
		assert.equal(runnerCalls, 0);
		assert.equal(completed.deadlineAt, deadlineAt);
		assert.deepEqual(completed.state, { kind: "interrupted", reason: "remote_results_unresolved" });
	} finally {
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("expired Opik resume stays unresolved when the parent experiment cannot be confirmed", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-opik-expired-parent-unresolved-"));
	let fixture!: RunFixture;
	let prepareCalls = 0;
	let parentReconcileCalls = 0;
	let publishCalls = 0;
	let itemReconcileCalls = 0;
	let runnerCalls = 0;
	const lifecycle: TestOpikLifecycle = {
		kind: "opik",
		target,
		preparer: {
			prepare: async () => {
				prepareCalls++;
				return { kind: "prepared", experimentId: uuid("expired-parent-prepare") };
			},
			reconcile: async () => {
				parentReconcileCalls++;
				return { kind: "awaiting_explicit_prepare" };
			},
		},
		publisher: {
			publish: async () => {
				publishCalls++;
				return {
					kind: "confirmed",
					traceId: uuid("expired-parent-trace"),
					experimentItemId: uuid("expired-parent-item"),
				};
			},
			reconcile: async () => {
				itemReconcileCalls++;
				return {
					kind: "confirmed",
					traceId: uuid("expired-parent-trace"),
					experimentItemId: uuid("expired-parent-item"),
				};
			},
		},
	};
	fixture = await createOpikFixture(
		agentDir,
		{
			run: async () => {
				runnerCalls++;
				return { kind: "result", output: "unexpected" };
			},
		},
		[manualSample(uuid("expired-parent-pending"), "pending", "gold")],
		lifecycle,
	);
	const createdAt = new Date(Date.now() - 60_000).toISOString();
	const deadlineAt = new Date(Date.now() - 1_000).toISOString();
	const path = join(agentDir, "platforms", "opik", "evaluations", `${fixture.run.runId}.json`);
	await writeFile(
		path,
		JSON.stringify({
			...fixture.run,
			createdAt,
			deadlineAt,
			state: { kind: "interrupted", reason: "remote_results_unresolved" },
		}),
		{ mode: 0o600 },
	);
	try {
		const completed = await (await fixture.controller.resume(fixture.run.runId)).completion;
		assert.equal(prepareCalls, 0);
		assert.equal(parentReconcileCalls, 1);
		assert.equal(publishCalls, 0);
		assert.equal(itemReconcileCalls, 0);
		assert.equal(runnerCalls, 0);
		assert.equal(completed.deadlineAt, deadlineAt);
		assert.deepEqual(completed.state, { kind: "interrupted", reason: "remote_results_unresolved" });
	} finally {
		await fixture.controller.settle().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});

interface RunFixture {
	runStore: EvaluationRunStore;
	snapshotStore: EvaluationSnapshotStore;
	snapshot: Awaited<ReturnType<typeof publishSnapshot>>;
	run: Awaited<ReturnType<LocalRunController["create"]>>;
	controller: LocalRunController;
}

interface TestOpikLifecycle {
	kind: "opik";
	target: typeof target;
	preparer: {
		prepare(input: ExperimentPreparationInput): Promise<EvaluationExperimentPreparationResult>;
		reconcile(input: ExperimentPreparationInput): Promise<EvaluationExperimentReconciliationResult>;
	};
	publisher: {
		publish(input: EvaluationRunItemResultInput): Promise<EvaluationRunItemResult>;
		reconcile(input: EvaluationRunItemResultInput): Promise<EvaluationRunItemResult>;
	};
}

async function readRunningStartedAt(runStore: EvaluationRunStore, runId: string, index: number): Promise<string> {
	const view = await runStore.read(runId);
	if (view.kind !== "recovery_required") assert.fail("runner should observe its durable active lease");
	const state = view.record.items[index]?.state;
	if (state?.kind !== "running") assert.fail("runner should only start after running state is persisted");
	return state.startedAt;
}

type SnapshotSeed =
	| { kind: "manual_sample"; sampleId: string; input: string; expectedOutput: string }
	| { kind: "snapshot_item"; item: EvaluationSnapshotItem };

async function createFixture(agentDir: string, runner: EvaluationRunner, items: SnapshotSeed[]): Promise<RunFixture> {
	const snapshotStore = new EvaluationSnapshotStore(join(agentDir, "snapshots"));
	const runStore = new EvaluationRunStore(agentDir);
	const controller = new LocalRunController(runStore, snapshotStore, runner, { kind: "local" });
	const snapshot = await publishSnapshot(snapshotStore, items);
	const run = await controller.create(snapshot.snapshotId);
	return { runStore, snapshotStore, snapshot, run, controller };
}

async function createOpikFixture(
	agentDir: string,
	runner: EvaluationRunner,
	items: SnapshotSeed[],
	lifecycle: TestOpikLifecycle,
): Promise<RunFixture> {
	const snapshotStore = new EvaluationSnapshotStore(join(agentDir, "snapshots"));
	const runStore = new EvaluationRunStore(agentDir);
	const controller = new LocalRunController(runStore, snapshotStore, runner, withTestFinalizer(lifecycle, runStore));
	const snapshot = await publishSnapshot(snapshotStore, items);
	const run = await controller.create(snapshot.snapshotId);
	return { runStore, snapshotStore, snapshot, run, controller };
}

function withTestFinalizer(
	lifecycle: TestOpikLifecycle,
	runStore: EvaluationRunStore,
): TestOpikLifecycle & {
	finalizer: {
		reconcile(input: ExperimentFinalizationInput): Promise<EvaluationExperimentFinalizationResult>;
		finalize(input: ExperimentFinalizationInput): Promise<EvaluationExperimentFinalizationResult>;
	};
} {
	return {
		...lifecycle,
		finalizer: {
			reconcile: async () => ({ kind: "awaiting_explicit_finalize" }),
			finalize: async (input) => {
				const record = await runStore.readOwned(input.runId, input.lease);
				if (!record) throw new Error("Test finalizer cannot read the lease-owned run");
				let status: "completed" | "failed" | "cancelled";
				switch (record.state.kind) {
					case "completed":
						status = "completed";
						break;
					case "failed":
						status = "failed";
						break;
					case "cancelled":
						status = "cancelled";
						break;
					case "pending":
					case "running":
					case "interrupted":
						throw new Error("Test finalizer only confirms a terminal aggregate");
				}
				return { kind: "confirmed", experimentId: uuid("test-finalization"), status };
			},
		},
	};
}

function pauseNextSnapshotRead(
	store: EvaluationSnapshotStore,
	paused: { resolve(): void },
	resume: { promise: Promise<void> },
): void {
	const read = store.read.bind(store);
	let shouldPause = true;
	store.read = async (snapshotId) => {
		if (shouldPause) {
			shouldPause = false;
			paused.resolve();
			await resume.promise;
		}
		return read(snapshotId);
	};
}

async function publishSnapshot(store: EvaluationSnapshotStore, items: SnapshotSeed[]) {
	const snapshotItems: EvaluationSnapshotItem[] = items.map((item) => {
		if (item.kind === "snapshot_item") return item.item;
		return {
			id: item.sampleId,
			data: { input: item.input, expected_output: item.expectedOutput },
			validation: { kind: "valid", input: item.input, expectedOutput: item.expectedOutput },
		};
	});
	const draft: EvaluationDatasetSnapshotDraft = {
		schemaVersion: 1,
		target,
		datasetId: uuid("dataset"),
		datasetName: "Evaluation fixture",
		projectId: uuid("project"),
		projectName: "Project fixture",
		versionId: uuid("version"),
		versionHash: "fixed-version",
		itemsTotal: snapshotItems.length,
		itemIds: snapshotItems.map((item) => item.id),
		items: snapshotItems,
	};
	return store.publish(draft);
}

function manualSample(sampleId: string, input: string, expectedOutput: string): SnapshotSeed {
	return { kind: "manual_sample", sampleId, input, expectedOutput };
}

function uuid(value: string): string {
	const suffix = createHash("sha256").update(value).digest("hex").slice(0, 12);
	return `00000000-0000-7000-8000-${suffix}`;
}

function deferred<T = void>() {
	let resolve: (value: T | PromiseLike<T>) => void = () => {};
	let reject: (error: unknown) => void = () => {};
	const promise = new Promise<T>((resolvePromise, rejectPromise) => {
		resolve = resolvePromise;
		reject = rejectPromise;
	});
	return { promise, resolve, reject };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
