import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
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
import { LocalRunController } from "../src/evaluation/run-controller.ts";
import type { EvaluationRunItemResult, EvaluationRunItemResultInput } from "../src/evaluation/run-item-results.ts";
import type { EvaluationRunLifecycle } from "../src/evaluation/run-lifecycle.ts";
import { EvaluationRunStore } from "../src/evaluation/run-store.ts";
import type { EvaluationRunner } from "../src/evaluation/runner.ts";
import { EvaluationSnapshotStore } from "../src/evaluation/snapshot-store.ts";
import type {
	EvaluationDatasetSnapshotDraft,
	EvaluationRunItemState,
	EvaluationRunRecord,
	EvaluationRunState,
} from "../src/evaluation/types.ts";

const target = { url: "http://127.0.0.1:5173", workspace: "controller-finalization-test" };

test("controller exposes an explicit finalization recovery entry point", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-controller-finalization-"));
	const snapshotStore = new EvaluationSnapshotStore(join(agentDir, "snapshots"));
	const controller = new LocalRunController(
		new EvaluationRunStore(agentDir),
		snapshotStore,
		{ run: async () => ({ kind: "result", output: "unused" }) },
		{ kind: "local" },
	);
	try {
		const snapshot = await snapshotStore.publish(makeDraft());
		const run = await controller.create(snapshot.snapshotId);
		await assert.rejects(controller.finalize(run.runId), /local|Opik/i);
		const completed = await (await controller.start(run.runId)).completion;
		assert.deepEqual(completed.state, { kind: "completed" });
		assert.deepEqual(await (await controller.start(run.runId)).completion, completed);
		await assert.rejects(controller.resume(run.runId), /completed/i);
	} finally {
		await controller.settle();
		const ownedDirectory = resolve(agentDir);
		assert.equal(dirname(ownedDirectory), tmpdir());
		assert.ok(basename(ownedDirectory).startsWith("evaluation-controller-finalization-"));
		await rm(ownedDirectory, { recursive: true, force: true });
	}
});

test("explicit finalization persists terminal item facts before the first write hook", async () => {
	const fixture = await createFixture({
		finalizer: {
			reconcile: async (input, runStore) => {
				const record = await runStore.readOwned(input.runId, input.lease);
				assert.equal(record?.state.kind, "running");
				return { kind: "awaiting_explicit_finalize" };
			},
			finalize: async (input, runStore) => {
				assert.equal(input.signal.aborted, false);
				const record = await runStore.readOwned(input.runId, input.lease);
				assert.equal(record?.state.kind, "completed");
				return confirmed("completed");
			},
		},
	});
	try {
		const seeded = await seedRecord(fixture, { state: { kind: "running" } });
		const originalUpdate = fixture.runStore.update.bind(fixture.runStore);
		fixture.runStore.update = async (record, lease) => {
			fixture.events.push(`store:${record.state.kind}`);
			await originalUpdate(record, lease);
		};
		const completion = fixture.controller.finalize(seeded.runId);
		const handle = await completion;
		assert.deepEqual(handle.run.state, { kind: "running" });
		assert.deepEqual(await handle.completion, { ...seeded, state: { kind: "completed" } });
		assert.deepEqual(fixture.events, [
			"finalizer.reconcile",
			"store:completed",
			"finalizer.finalize",
			"store:completed",
		]);
		assert.deepEqual(fixture.calls, {
			prepare: 0,
			preparationReconcile: 0,
			publish: 0,
			publishReconcile: 0,
			reconcile: 1,
			finalize: 1,
			runner: 0,
		});
		assert.equal((await fixture.runStore.read(seeded.runId)).kind, "ready");
	} finally {
		await fixture.dispose();
	}
});

test("an existing confirmed intent is reconciled without another finalize call", async () => {
	const fixture = await createFixture({
		finalizer: {
			reconcile: async () => confirmed("completed"),
			finalize: async () => {
				throw new Error("an existing intent must never be finalized again");
			},
		},
	});
	try {
		const seeded = await seedRecord(fixture, {
			state: { kind: "interrupted", reason: "remote_results_unresolved" },
		});
		const handle = await fixture.controller.finalize(seeded.runId);
		assert.deepEqual(await handle.completion, { ...seeded, state: { kind: "completed" } });
		assert.equal(fixture.calls.reconcile, 1);
		assert.equal(fixture.calls.finalize, 0);
		assert.equal(fixture.calls.prepare + fixture.calls.publish + fixture.calls.runner, 0);
	} finally {
		await fixture.dispose();
	}
});

test("Opik completed start remains idempotent and resume remains rejected", async () => {
	const fixture = await createFixture();
	try {
		const seeded = await seedRecord(fixture, { state: { kind: "completed" } });
		const repeated = await fixture.controller.start(seeded.runId);
		assert.deepEqual(repeated.run, seeded);
		assert.deepEqual(await repeated.completion, seeded);
		await assert.rejects(fixture.controller.resume(seeded.runId), /completed/i);
		assert.equal(fixture.calls.reconcile + fixture.calls.finalize, 0);
	} finally {
		await fixture.dispose();
	}
});

test("an unknown intent remains unresolved and is not finalized a second time", async () => {
	const fixture = await createFixture({
		finalizer: {
			reconcile: async () => ({
				kind: "outcome_unknown",
				experimentId: uuidV7("controller-finalization-experiment"),
				status: "completed",
			}),
			finalize: async () => {
				throw new Error("an unknown intent must not be retried");
			},
		},
	});
	try {
		const seeded = await seedRecord(fixture, { state: { kind: "running" } });
		const handle = await fixture.controller.finalize(seeded.runId);
		const completion = await handle.completion;
		assert.deepEqual(completion.state, { kind: "interrupted", reason: "remote_results_unresolved" });
		assert.equal(fixture.calls.finalize, 0);
		assert.equal((await fixture.runStore.read(seeded.runId)).kind, "ready");
	} finally {
		await fixture.dispose();
	}
});

test("a confirmed status that conflicts with item facts preserves the lease", async () => {
	const fixture = await createFixture({
		finalizer: {
			reconcile: async () => confirmed("failed"),
			finalize: async () => {
				throw new Error("the conflicting intent must not be written again");
			},
		},
	});
	try {
		const seeded = await seedRecord(fixture, { state: { kind: "running" } });
		const handle = await fixture.controller.finalize(seeded.runId);
		await assert.rejects(handle.completion, /conflict|item facts|status/i);
		const inspection = await fixture.runStore.read(seeded.runId);
		assert.equal(inspection.kind, "recovery_required");
		if (inspection.kind !== "recovery_required") assert.fail("a conflicting confirmed intent must retain its lease");
		assert.deepEqual(inspection.record.state, { kind: "running" });
		assert.equal(fixture.calls.finalize, 0);
	} finally {
		await fixture.dispose();
	}
});

test("a new finalization response that conflicts with item facts preserves the lease", async () => {
	const fixture = await createFixture({
		finalizer: {
			reconcile: async () => ({ kind: "awaiting_explicit_finalize" }),
			finalize: async () => confirmed("failed"),
		},
	});
	try {
		const seeded = await seedRecord(fixture, { state: { kind: "running" } });
		const handle = await fixture.controller.finalize(seeded.runId);
		await assert.rejects(handle.completion, /conflict|item facts|status/i);
		const inspection = await fixture.runStore.read(seeded.runId);
		assert.equal(inspection.kind, "recovery_required");
		if (inspection.kind !== "recovery_required") assert.fail("a conflicting new finalization must retain its lease");
		assert.equal(fixture.calls.finalize, 1);
	} finally {
		await fixture.dispose();
	}
});

test("finalization rejects pending or running item facts before calling hooks", async () => {
	for (const itemState of [{ kind: "pending" }, { kind: "running", startedAt: new Date().toISOString() }] as const) {
		const fixture = await createFixture({
			finalizer: {
				reconcile: async () => {
					throw new Error("incomplete item facts must be rejected before reconciliation");
				},
			},
		});
		try {
			const seeded = await seedRecord(fixture, { state: { kind: "running" }, itemStates: [itemState] });
			await assert.rejects(fixture.controller.finalize(seeded.runId), /pending|running|incomplete/i);
			assert.equal(fixture.calls.reconcile + fixture.calls.finalize, 0);
			const inspection = await fixture.runStore.read(seeded.runId);
			assert.equal(inspection.kind, "ready");
			if (inspection.kind !== "ready") assert.fail("rejected incomplete finalization must not retain a lease");
			assert.equal(inspection.record.items[0]?.state.kind, itemState.kind);
		} finally {
			await fixture.dispose();
		}
	}
});

test("finalization refuses an existing lease without contacting hooks", async () => {
	const fixture = await createFixture();
	const leasePath = fixture.runPath.replace(/\.json$/, ".lease");
	try {
		const seeded = await seedRecord(fixture, { state: { kind: "completed" } });
		await writeFile(leasePath, "", { flag: "wx", mode: 0o600 });
		await assert.rejects(fixture.controller.finalize(seeded.runId), /lease|recovery/i);
		assert.equal(fixture.calls.reconcile + fixture.calls.finalize, 0);
	} finally {
		await removeOwnedLease(fixture);
		await fixture.dispose();
	}
});

test("finalization revalidates item eligibility after acquiring its lease", async () => {
	const fixture = await createFixture({
		finalizer: {
			reconcile: async () => {
				throw new Error("the changed pending item must block reconciliation");
			},
		},
	});
	try {
		const seeded = await seedRecord(fixture, { state: { kind: "completed" } });
		const changed: EvaluationRunRecord = {
			...seeded,
			state: { kind: "running" },
			items: [{ sampleId: seeded.items[0]!.sampleId, state: { kind: "pending" } }],
		};
		const originalAcquireLease = fixture.runStore.acquireLease.bind(fixture.runStore);
		fixture.runStore.acquireLease = async (runId) => {
			await writeFile(fixture.runPath, JSON.stringify(changed), { mode: 0o600 });
			return originalAcquireLease(runId);
		};
		await assert.rejects(fixture.controller.finalize(seeded.runId), /pending|running|incomplete/i);
		assert.equal(fixture.calls.reconcile + fixture.calls.finalize, 0);
		const inspection = await fixture.runStore.read(seeded.runId);
		assert.equal(inspection.kind, "ready");
		if (inspection.kind !== "ready") assert.fail("revalidation failure must release its newly acquired lease");
		assert.equal(inspection.record.items[0]?.state.kind, "pending");
	} finally {
		await fixture.dispose();
	}
});

test("same-mode finalization shares one gate and cancellation waits for its hook", async () => {
	const hookStarted = deferred();
	const releaseHook = deferred();
	const fixture = await createFixture({
		finalizer: {
			reconcile: async (input) => {
				assert.equal(input.signal.aborted, false);
				hookStarted.resolve();
				await releaseHook.promise;
				return {
					kind: "outcome_unknown",
					experimentId: uuidV7("controller-finalization-experiment"),
					status: "completed",
				};
			},
		},
	});
	try {
		const seeded = await seedRecord(fixture, { state: { kind: "completed" } });
		const first = fixture.controller.finalize(seeded.runId);
		assert.strictEqual(fixture.controller.finalize(seeded.runId), first);
		const handle = await first;
		await hookStarted.promise;
		await assert.rejects(fixture.controller.start(seeded.runId), /another.*active|already active/i);
		await assert.rejects(fixture.controller.resume(seeded.runId), /another.*active|already active/i);
		let cancelReturned = false;
		const cancellation = fixture.controller.cancel(seeded.runId).then((record) => {
			cancelReturned = true;
			return record;
		});
		await Promise.resolve();
		assert.equal(cancelReturned, false);
		const inspection = await fixture.runStore.read(seeded.runId);
		assert.equal(inspection.kind, "recovery_required");
		releaseHook.resolve();
		const cancelled = await cancellation;
		assert.deepEqual(await handle.completion, cancelled);
		assert.deepEqual(cancelled.state, { kind: "interrupted", reason: "remote_results_unresolved" });
		assert.equal(fixture.calls.reconcile, 1);
		assert.equal(fixture.calls.finalize, 0);
		assert.equal((await fixture.runStore.read(seeded.runId)).kind, "ready");
	} finally {
		releaseHook.resolve();
		await fixture.dispose();
	}
});

test("settle waits for a finalization hook before releasing the lease", async () => {
	const hookStarted = deferred();
	const releaseHook = deferred();
	const fixture = await createFixture({
		finalizer: {
			reconcile: async () => {
				hookStarted.resolve();
				await releaseHook.promise;
				return { kind: "awaiting_explicit_finalize" };
			},
		},
	});
	try {
		const seeded = await seedRecord(fixture, { state: { kind: "completed" } });
		const handle = await fixture.controller.finalize(seeded.runId);
		await hookStarted.promise;
		let settled = false;
		const settling = fixture.controller.settle().then(() => {
			settled = true;
		});
		await Promise.resolve();
		assert.equal(settled, false);
		assert.equal((await fixture.runStore.read(seeded.runId)).kind, "recovery_required");
		releaseHook.resolve();
		await settling;
		assert.equal(settled, true);
		assert.deepEqual((await handle.completion).state, { kind: "interrupted", reason: "remote_results_unresolved" });
		assert.equal((await fixture.runStore.read(seeded.runId)).kind, "ready");
	} finally {
		releaseHook.resolve();
		await fixture.dispose();
	}
});

test("resume reconciles a saved intent before preparation, publication, or runner work", async () => {
	const fixture = await createFixture({
		finalizer: {
			reconcile: async () => confirmed("completed"),
			finalize: async () => {
				throw new Error("resume must not send a second finalization");
			},
		},
	});
	try {
		const seeded = await seedRecord(fixture, {
			state: { kind: "interrupted", reason: "remote_results_unresolved" },
		});
		const handle = await fixture.controller.resume(seeded.runId);
		const completed = await handle.completion;
		assert.deepEqual(completed.state, { kind: "completed" });
		assert.equal(fixture.calls.reconcile, 1);
		assert.equal(fixture.calls.finalize, 0);
		assert.equal(fixture.calls.prepare + fixture.calls.publish + fixture.calls.runner, 0);
	} finally {
		await fixture.dispose();
	}
});

test("an expired explicit finalize performs GET-only reconciliation without an aborted signal", async () => {
	const expiredAt = new Date(Date.now() - 60_000).toISOString();
	const createdAt = new Date(Date.now() - 120_000).toISOString();
	const fixture = await createFixture({
		finalizer: {
			reconcile: async (input) => {
				assert.equal(input.signal.aborted, false);
				return confirmed("completed");
			},
			finalize: async () => {
				throw new Error("expired finalization must not create an intent");
			},
		},
	});
	try {
		const seeded = await seedRecord(fixture, {
			createdAt,
			deadlineAt: expiredAt,
			state: { kind: "interrupted", reason: "remote_results_unresolved" },
		});
		const handle = await fixture.controller.finalize(seeded.runId);
		const completed = await handle.completion;
		assert.deepEqual(completed.state, { kind: "completed" });
		assert.equal(completed.deadlineAt, expiredAt);
		assert.equal(fixture.calls.reconcile, 1);
		assert.equal(fixture.calls.finalize, 0);
	} finally {
		await fixture.dispose();
	}
});

test("an expired run without an intent stays unresolved and does not start finalization", async () => {
	const expiredAt = new Date(Date.now() - 60_000).toISOString();
	const createdAt = new Date(Date.now() - 120_000).toISOString();
	const fixture = await createFixture({
		finalizer: {
			reconcile: async (input) => {
				assert.equal(input.signal.aborted, false);
				return { kind: "awaiting_explicit_finalize" };
			},
			finalize: async () => {
				throw new Error("expired finalization must not create an intent");
			},
		},
	});
	try {
		const seeded = await seedRecord(fixture, {
			createdAt,
			deadlineAt: expiredAt,
			state: { kind: "completed" },
		});
		const handle = await fixture.controller.finalize(seeded.runId);
		const unresolved = await handle.completion;
		assert.deepEqual(unresolved.state, { kind: "interrupted", reason: "remote_results_unresolved" });
		assert.equal(unresolved.deadlineAt, expiredAt);
		assert.equal(fixture.calls.reconcile, 1);
		assert.equal(fixture.calls.finalize, 0);
	} finally {
		await fixture.dispose();
	}
});

test("failed aggregate code is derived from the first infrastructure-failed item", async () => {
	const fixture = await createFixture({
		itemCount: 2,
		finalizer: {
			reconcile: async () => ({ kind: "awaiting_explicit_finalize" }),
			finalize: async (input, runStore) => {
				const run = await runStore.readOwned(input.runId, input.lease);
				assert.equal(run?.state.kind, "failed");
				return confirmed("failed");
			},
		},
	});
	try {
		const seeded = await seedRecord(fixture, {
			state: { kind: "running" },
			itemStates: [
				{ kind: "infrastructure_failed", code: "provider_failed" },
				{ kind: "infrastructure_failed", code: "cleanup_failed" },
			],
		});
		const handle = await fixture.controller.finalize(seeded.runId);
		assert.deepEqual(await handle.completion, { ...seeded, state: { kind: "failed", code: "provider_failed" } });
	} finally {
		await fixture.dispose();
	}
});

test("normal Opik execution saves terminal results before finalization", async () => {
	const fixture = await createFixture({
		finalizer: {
			reconcile: async (input, runStore) => {
				const record = await runStore.readOwned(input.runId, input.lease);
				assert.deepEqual(record?.state, { kind: "completed" });
				assert.equal(record?.items[0]?.state.kind, "scored");
				return { kind: "awaiting_explicit_finalize" };
			},
			finalize: async (input, runStore) => {
				const record = await runStore.readOwned(input.runId, input.lease);
				assert.deepEqual(record?.state, { kind: "completed" });
				return confirmed("completed");
			},
		},
	});
	try {
		const handle = await fixture.controller.start(fixture.run.runId);
		const completed = await handle.completion;
		assert.deepEqual(completed.state, { kind: "completed" });
		assert.deepEqual(fixture.events, [
			"preparer.prepare",
			"runner",
			"publisher.publish",
			"finalizer.reconcile",
			"finalizer.finalize",
		]);
		assert.equal(fixture.calls.finalize, 1);
	} finally {
		await fixture.dispose();
	}
});

test("an empty run stays unresolved until explicit resume prepares the remote experiment", async () => {
	let finalizationCalls = 0;
	const fixture = await createFixture({
		itemCount: 0,
		finalizer: {
			reconcile: async () => ({ kind: "awaiting_explicit_finalize" }),
			finalize: async () => {
				finalizationCalls++;
				return finalizationCalls === 1
					? { kind: "not_ready", reason: "preparation_unconfirmed" }
					: confirmed("completed");
			},
		},
	});
	try {
		const seeded = await seedRecord(fixture, { state: { kind: "running" }, itemStates: [] });
		const first = await fixture.controller.finalize(seeded.runId);
		assert.deepEqual((await first.completion).state, { kind: "interrupted", reason: "remote_results_unresolved" });
		assert.equal(fixture.calls.prepare, 0);
		assert.equal(fixture.calls.runner, 0);
		const resumed = await fixture.controller.resume(seeded.runId);
		assert.deepEqual((await resumed.completion).state, { kind: "completed" });
		assert.equal(fixture.calls.prepare, 1);
		assert.equal(fixture.calls.runner, 0);
		assert.equal(fixture.calls.publish, 0);
		assert.equal(finalizationCalls, 2);
	} finally {
		await fixture.dispose();
	}
});

test("a terminal write failure prevents finalization and preserves the lease", async () => {
	const fixture = await createFixture({
		finalizer: {
			reconcile: async () => ({ kind: "awaiting_explicit_finalize" }),
		},
	});
	const originalUpdate = fixture.runStore.update.bind(fixture.runStore);
	fixture.runStore.update = async (record, lease) => {
		if (record.state.kind === "completed") throw new Error("injected terminal aggregate failure");
		await originalUpdate(record, lease);
	};
	try {
		const seeded = await seedRecord(fixture, { state: { kind: "running" } });
		const handle = await fixture.controller.finalize(seeded.runId);
		await assert.rejects(handle.completion, /terminal aggregate failure/i);
		const inspection = await fixture.runStore.read(seeded.runId);
		assert.equal(inspection.kind, "recovery_required");
		if (inspection.kind !== "recovery_required") assert.fail("failed terminal persistence must retain the lease");
		assert.equal(fixture.calls.reconcile, 1);
		assert.equal(fixture.calls.finalize, 0);
	} finally {
		fixture.runStore.update = originalUpdate;
		await fixture.dispose();
	}
});

test("the exact finalizer cancellation error is saved as unresolved after the hook settles", async () => {
	const hookStarted = deferred();
	const releaseHook = deferred();
	const fixture = await createFixture({
		finalizer: {
			reconcile: async () => ({ kind: "awaiting_explicit_finalize" }),
			finalize: async () => {
				hookStarted.resolve();
				await releaseHook.promise;
				throw new Error("Evaluation experiment finalization was cancelled");
			},
		},
	});
	try {
		const seeded = await seedRecord(fixture, { state: { kind: "completed" } });
		const handle = await fixture.controller.finalize(seeded.runId);
		await hookStarted.promise;
		const cancellation = fixture.controller.cancel(seeded.runId);
		releaseHook.resolve();
		const cancelled = await cancellation;
		assert.deepEqual(await handle.completion, cancelled);
		assert.deepEqual(cancelled.state, { kind: "interrupted", reason: "remote_results_unresolved" });
		assert.equal((await fixture.runStore.read(seeded.runId)).kind, "ready");
	} finally {
		releaseHook.resolve();
		await fixture.dispose();
	}
});

test("a persisted terminal aggregate can be finalized after controller reconstruction", async () => {
	let finalizeAttempts = 0;
	const fixture = await createFixture({
		finalizer: {
			reconcile: async () => ({ kind: "awaiting_explicit_finalize" }),
			finalize: async () => {
				finalizeAttempts++;
				if (finalizeAttempts === 1) throw new Error("simulated exit before finalization intent");
				return confirmed("completed");
			},
		},
	});
	let restarted: LocalRunController | undefined;
	try {
		const seeded = await seedRecord(fixture, { state: { kind: "completed" } });
		const handle = await fixture.controller.finalize(seeded.runId);
		await assert.rejects(handle.completion, /simulated exit/i);
		const inspection = await fixture.runStore.read(seeded.runId);
		assert.equal(inspection.kind, "recovery_required");
		if (inspection.kind !== "recovery_required") assert.fail("an interrupted hook must retain the run lease");
		assert.deepEqual(inspection.record.state, { kind: "completed" });
		await removeOwnedLease(fixture);
		restarted = fixture.createController();
		const recovered = await restarted.finalize(seeded.runId);
		assert.deepEqual(await recovered.completion, inspection.record);
		assert.equal(finalizeAttempts, 2);
		assert.equal(fixture.calls.runner, 0);
	} finally {
		if (restarted) await restarted.settle().catch(() => undefined);
		await fixture.dispose();
	}
});

test("a local unresolved-state write failure is preserved after simultaneous cancellation", async () => {
	const hookStarted = deferred();
	const releaseHook = deferred();
	const fixture = await createFixture({
		finalizer: {
			reconcile: async () => ({ kind: "awaiting_explicit_finalize" }),
			finalize: async () => {
				hookStarted.resolve();
				await releaseHook.promise;
				return confirmed("completed");
			},
		},
	});
	const localError = new Error("injected local aggregate write error");
	const originalUpdate = fixture.runStore.update.bind(fixture.runStore);
	try {
		const seeded = await seedRecord(fixture, { state: { kind: "completed" } });
		const handle = await fixture.controller.finalize(seeded.runId);
		await hookStarted.promise;
		fixture.runStore.update = async (record, lease) => {
			if (record.state.kind === "interrupted" && record.state.reason === "remote_results_unresolved") {
				throw localError;
			}
			await originalUpdate(record, lease);
		};
		const cancellation = fixture.controller.cancel(seeded.runId);
		releaseHook.resolve();
		await assert.rejects(handle.completion, (error: unknown) => error === localError);
		await assert.rejects(cancellation, (error: unknown) => error === localError);
		const inspection = await fixture.runStore.read(seeded.runId);
		assert.equal(inspection.kind, "recovery_required");
	} finally {
		releaseHook.resolve();
		fixture.runStore.update = originalUpdate;
		await fixture.dispose();
	}
});

test("the original deadline aborts an active finalization hook", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
	const hookStarted = deferred();
	const releaseHook = deferred();
	let observedSignal: AbortSignal | undefined;
	const fixture = await createFixture({
		finalizer: {
			reconcile: async (input) => {
				observedSignal = input.signal;
				hookStarted.resolve();
				await releaseHook.promise;
				return { kind: "awaiting_explicit_finalize" };
			},
			finalize: async () => {
				throw new Error("deadline expiration must prevent a new finalizer call");
			},
		},
	});
	try {
		const deadlineAt = new Date(Date.now() + 1_000).toISOString();
		const seeded = await seedRecord(fixture, { state: { kind: "completed" }, deadlineAt });
		const handle = await fixture.controller.finalize(seeded.runId);
		await hookStarted.promise;
		t.mock.timers.tick(1_000);
		assert.equal(observedSignal?.aborted, true);
		releaseHook.resolve();
		const unresolved = await handle.completion;
		assert.deepEqual(unresolved.state, { kind: "interrupted", reason: "remote_results_unresolved" });
		assert.equal(unresolved.deadlineAt, deadlineAt);
		assert.equal(fixture.calls.finalize, 0);
	} finally {
		releaseHook.resolve();
		await fixture.dispose();
	}
});

test("a confirmed intent remains leased when its final local write fails", async () => {
	const fixture = await createFixture({
		finalizer: {
			reconcile: async () => ({ kind: "awaiting_explicit_finalize" }),
			finalize: async () => confirmed("completed"),
		},
	});
	const localError = new Error("injected final confirmed write error");
	const originalUpdate = fixture.runStore.update.bind(fixture.runStore);
	let terminalWrites = 0;
	try {
		const seeded = await seedRecord(fixture, { state: { kind: "running" } });
		fixture.runStore.update = async (record, lease) => {
			if (record.state.kind === "completed" && ++terminalWrites === 2) throw localError;
			await originalUpdate(record, lease);
		};
		const handle = await fixture.controller.finalize(seeded.runId);
		await assert.rejects(handle.completion, (error: unknown) => error === localError);
		const inspection = await fixture.runStore.read(seeded.runId);
		assert.equal(inspection.kind, "recovery_required");
		if (inspection.kind !== "recovery_required") assert.fail("failed confirmed-state write must retain the lease");
		assert.deepEqual(inspection.record.state, { kind: "completed" });
		assert.equal(fixture.calls.reconcile, 1);
	} finally {
		fixture.runStore.update = originalUpdate;
		await fixture.dispose();
	}
});

type FinalizerHooks = {
	reconcile?: (
		input: ExperimentFinalizationInput,
		runStore: EvaluationRunStore,
	) => Promise<EvaluationExperimentFinalizationResult>;
	finalize?: (
		input: ExperimentFinalizationInput,
		runStore: EvaluationRunStore,
	) => Promise<EvaluationExperimentFinalizationResult>;
};

interface FixtureOptions {
	itemCount?: number;
	runner?: EvaluationRunner;
	prepare?: (input: ExperimentPreparationInput) => Promise<EvaluationExperimentPreparationResult>;
	preparationReconcile?: (input: ExperimentPreparationInput) => Promise<EvaluationExperimentReconciliationResult>;
	publish?: (input: EvaluationRunItemResultInput) => Promise<EvaluationRunItemResult>;
	publishReconcile?: (input: EvaluationRunItemResultInput) => Promise<EvaluationRunItemResult>;
	finalizer?: FinalizerHooks;
}

interface ControllerFixture {
	agentDir: string;
	runPath: string;
	runStore: EvaluationRunStore;
	snapshotStore: EvaluationSnapshotStore;
	run: EvaluationRunRecord;
	controller: LocalRunController;
	createController(): LocalRunController;
	events: string[];
	calls: {
		prepare: number;
		preparationReconcile: number;
		publish: number;
		publishReconcile: number;
		reconcile: number;
		finalize: number;
		runner: number;
	};
	dispose(): Promise<void>;
}

async function createFixture(options: FixtureOptions = {}): Promise<ControllerFixture> {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-controller-finalization-"));
	try {
		const runStore = new EvaluationRunStore(agentDir);
		const snapshotStore = new EvaluationSnapshotStore(join(agentDir, "snapshots"));
		const events: string[] = [];
		const calls = {
			prepare: 0,
			preparationReconcile: 0,
			publish: 0,
			publishReconcile: 0,
			reconcile: 0,
			finalize: 0,
			runner: 0,
		};
		const configuredRunner = options.runner;
		const finalizer = {
			reconcile: async (input: ExperimentFinalizationInput): Promise<EvaluationExperimentFinalizationResult> => {
				calls.reconcile++;
				events.push("finalizer.reconcile");
				if (options.finalizer?.reconcile) return options.finalizer.reconcile(input, runStore);
				return { kind: "awaiting_explicit_finalize" };
			},
			finalize: async (input: ExperimentFinalizationInput): Promise<EvaluationExperimentFinalizationResult> => {
				calls.finalize++;
				events.push("finalizer.finalize");
				if (!options.finalizer?.finalize) throw new Error("unexpected finalizer.finalize call");
				return options.finalizer.finalize(input, runStore);
			},
		};
		const runner: EvaluationRunner = configuredRunner
			? {
					run: async (input) => {
						calls.runner++;
						events.push("runner");
						return configuredRunner.run(input);
					},
				}
			: {
					run: async () => {
						calls.runner++;
						events.push("runner");
						return { kind: "result", output: "prediction" };
					},
				};
		const lifecycle: EvaluationRunLifecycle = {
			kind: "opik",
			target,
			preparer: {
				prepare: async (input) => {
					calls.prepare++;
					events.push("preparer.prepare");
					return options.prepare
						? options.prepare(input)
						: { kind: "prepared", experimentId: uuidV7("controller-finalization-experiment") };
				},
				reconcile: async (input) => {
					calls.preparationReconcile++;
					events.push("preparer.reconcile");
					return options.preparationReconcile
						? options.preparationReconcile(input)
						: { kind: "awaiting_explicit_prepare" };
				},
			},
			publisher: {
				publish: async (input) => {
					calls.publish++;
					events.push("publisher.publish");
					return options.publish
						? options.publish(input)
						: {
								kind: "confirmed",
								traceId: uuidV7(`controller-finalization-trace-${input.sampleId}`),
								experimentItemId: uuidV7(`controller-finalization-item-${input.sampleId}`),
							};
				},
				reconcile: async (input) => {
					calls.publishReconcile++;
					events.push("publisher.reconcile");
					return options.publishReconcile
						? options.publishReconcile(input)
						: { kind: "awaiting_explicit_publish", stage: "preparation" };
				},
			},
			finalizer,
		};
		const createController = () => new LocalRunController(runStore, snapshotStore, runner, lifecycle);
		const controller = createController();
		const itemCount = options.itemCount ?? 1;
		const snapshot = await snapshotStore.publish(makeDraft(itemCount));
		const run = await controller.create(snapshot.snapshotId);
		return {
			agentDir,
			runPath: join(agentDir, "platforms", "opik", "evaluations", `${run.runId}.json`),
			runStore,
			snapshotStore,
			run,
			controller,
			createController,
			events,
			calls,
			async dispose() {
				await controller.settle().catch(() => undefined);
				await removeOwnedTemp(agentDir);
			},
		};
	} catch (error) {
		await removeOwnedTemp(agentDir);
		throw error;
	}
}

async function seedRecord(
	fixture: ControllerFixture,
	options: {
		state: EvaluationRunState;
		itemStates?: EvaluationRunItemState[];
		createdAt?: string;
		deadlineAt?: string;
	},
): Promise<EvaluationRunRecord> {
	const createdAt = options.createdAt ?? fixture.run.createdAt;
	if (createdAt !== fixture.run.createdAt) {
		await writeFile(fixture.runPath, JSON.stringify({ ...fixture.run, createdAt }), { mode: 0o600 });
	}
	const itemStates = options.itemStates ?? fixture.run.items.map((_, index) => scoredState(index));
	assert.equal(itemStates.length, fixture.run.items.length);
	const deadlineAt = options.deadlineAt ?? new Date(Date.now() + 60_000).toISOString();
	const record: EvaluationRunRecord = {
		...fixture.run,
		createdAt,
		deadlineAt,
		state: options.state,
		items: fixture.run.items.map((item, index) => ({ sampleId: item.sampleId, state: itemStates[index]! })),
	};
	const lease = await fixture.runStore.acquireLease(record.runId);
	try {
		await fixture.runStore.update(record, lease);
	} finally {
		await lease.release();
	}
	return record;
}

function makeDraft(itemCount = 0): EvaluationDatasetSnapshotDraft {
	const itemIds = Array.from({ length: itemCount }, (_, index) => uuidV7(`controller-finalization-sample-${index}`));
	return {
		schemaVersion: 1,
		target,
		datasetId: uuidV7("controller-finalization-dataset"),
		datasetName: "Controller finalization dataset",
		projectId: uuidV7("controller-finalization-project"),
		projectName: "Controller finalization project",
		versionId: uuidV7("controller-finalization-version"),
		versionHash: "fixed-controller-finalization-version",
		itemsTotal: itemIds.length,
		itemIds,
		items: itemIds.map((id, index) => ({
			id,
			data: { input: `input-${index}`, expected_output: "prediction" },
			validation: { kind: "valid", input: `input-${index}`, expectedOutput: "prediction" },
		})),
	};
}

function scoredState(index: number): EvaluationRunItemState {
	return {
		kind: "scored",
		output: "prediction",
		score: 1,
		durationMs: 12,
		startedAt: new Date(Date.now() - 1_000 - index).toISOString(),
	};
}

function uuidV7(label: string): string {
	const suffix = createHash("sha256").update(label).digest("hex").slice(0, 12);
	return `00000000-0000-7000-8000-${suffix}`;
}

function confirmed(status: "completed" | "failed" | "cancelled"): EvaluationExperimentFinalizationResult {
	return { kind: "confirmed", experimentId: uuidV7("controller-finalization-experiment"), status };
}

async function removeOwnedTemp(agentDir: string): Promise<void> {
	const ownedDirectory = resolve(agentDir);
	assert.equal(dirname(ownedDirectory), tmpdir());
	assert.ok(basename(ownedDirectory).startsWith("evaluation-controller-finalization-"));
	await rm(ownedDirectory, { recursive: true, force: true });
}

async function removeOwnedLease(fixture: ControllerFixture): Promise<void> {
	const leasePath = fixture.runPath.replace(/\.json$/, ".lease");
	const expectedLeasePath = join(fixture.agentDir, "platforms", "opik", "evaluations", `${fixture.run.runId}.lease`);
	assert.equal(resolve(leasePath), resolve(expectedLeasePath));
	await rm(leasePath, { force: true });
}

function deferred(): { promise: Promise<void>; resolve(): void } {
	let resolvePromise: () => void = () => undefined;
	const promise = new Promise<void>((resolve) => {
		resolvePromise = resolve;
	});
	return { promise, resolve: resolvePromise };
}
