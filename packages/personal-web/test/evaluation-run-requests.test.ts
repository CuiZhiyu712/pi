import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { LocalRunController } from "../src/evaluation/run-controller.ts";
import type { EvaluationRunCreateResult } from "../src/evaluation/run-store.ts";
import { EvaluationRunStore } from "../src/evaluation/run-store.ts";
import type { EvaluationRunner, EvaluationRunnerOutcome } from "../src/evaluation/runner.ts";
import { EvaluationSnapshotStore } from "../src/evaluation/snapshot-store.ts";
import type {
	EvaluationDatasetSnapshot,
	EvaluationDatasetSnapshotDraft,
	EvaluationRunItemState,
	EvaluationRunRecord,
} from "../src/evaluation/types.ts";

const requestId = "abcdefab-cdef-4abc-8def-abcdefabcdef";
const target = { url: "http://127.0.0.1:5173", workspace: "run-request-test" };

function pendingRecord(runId = requestId): EvaluationRunRecord {
	return {
		schemaVersion: 1,
		runId,
		snapshotId: "a".repeat(64),
		contentHash: "b".repeat(64),
		target: { url: "http://127.0.0.1:5173", workspace: "run-request-test" },
		datasetId: "00000000-0000-7000-8000-000000000002",
		datasetName: "dataset",
		projectId: "00000000-0000-7000-8000-000000000003",
		projectName: "project",
		versionId: "00000000-0000-7000-8000-000000000004",
		versionHash: "fixed-version",
		runner: { kind: "pi-sdk-faux", version: 1 },
		evaluator: { kind: "exact_match", version: 1 },
		createdAt: "2026-12-03T00:00:00.000Z",
		deadlineAt: null,
		state: { kind: "pending" },
		items: [{ sampleId: "00000000-0000-7000-8000-000000000005", state: { kind: "pending" } }],
	};
}

function makeDraft(label: string, itemCount = 1): EvaluationDatasetSnapshotDraft {
	const itemIds = Array.from({ length: itemCount }, (_, index) => uuidV7(`${label}-sample-${index}`));
	return {
		schemaVersion: 1,
		target,
		datasetId: uuidV7(`${label}-dataset`),
		datasetName: `dataset-${label}`,
		projectId: uuidV7(`${label}-project`),
		projectName: `project-${label}`,
		versionId: uuidV7(`${label}-version`),
		versionHash: `fixed-${label}-version`,
		itemsTotal: itemIds.length,
		itemIds,
		items: itemIds.map((id, index) => ({
			id,
			data: { input: `input-${label}-${index}`, expected_output: "answer" },
			validation: { kind: "valid", input: `input-${label}-${index}`, expectedOutput: "answer" },
		})),
	};
}

function makeController(
	agentDir: string,
	runner: EvaluationRunner = { run: async () => ({ kind: "result", output: "unused" }) },
) {
	return new LocalRunController(
		new EvaluationRunStore(agentDir),
		new EvaluationSnapshotStore(join(agentDir, "snapshots")),
		runner,
		{ kind: "local" },
	);
}

async function publishSnapshot(agentDir: string, draft = makeDraft("request")): Promise<EvaluationDatasetSnapshot> {
	return new EvaluationSnapshotStore(join(agentDir, "snapshots")).publish(draft);
}

async function removeOwnedTemp(agentDir: string): Promise<void> {
	const ownedDirectory = resolve(agentDir);
	assert.equal(dirname(ownedDirectory), resolve(tmpdir()));
	assert.ok(basename(ownedDirectory).startsWith("evaluation-run-request-"));
	await rm(ownedDirectory, { recursive: true, force: true });
}

function uuidV7(label: string): string {
	const suffix = createHash("sha256").update(label).digest("hex").slice(0, 12);
	return `00000000-0000-7000-8000-${suffix}`;
}

function deferred<T>() {
	let resolvePromise: (value: T) => void = () => undefined;
	const promise = new Promise<T>((resolve) => {
		resolvePromise = resolve;
	});
	return { promise, resolve: resolvePromise };
}

function resultRecord(result: EvaluationRunCreateResult): EvaluationRunRecord {
	switch (result.kind) {
		case "created":
			return result.record;
		case "existing":
			return result.inspection.record;
	}
}

test("run store exposes idempotent create-or-read for one request identity", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-request-store-"));
	try {
		const store = new EvaluationRunStore(agentDir);
		const record = pendingRecord();
		assert.deepEqual(await store.createOrRead(record), { kind: "created", record });
	} finally {
		await removeOwnedTemp(agentDir);
	}
});

test("run store reuses only the first record while legacy create still rejects duplicates", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-request-store-"));
	try {
		const store = new EvaluationRunStore(agentDir);
		const first = pendingRecord();
		const created = await store.createOrRead(first);
		const laterCandidate = { ...first, createdAt: "2026-12-04T00:00:00.000Z", datasetName: "later" };
		const existing = await store.createOrRead(laterCandidate);
		assert.equal(created.kind, "created");
		assert.equal(existing.kind, "existing");
		assert.deepEqual(resultRecord(existing), first);
		await assert.rejects(store.create(laterCandidate), /already exists|exists|created/i);
		const otherId = "22222222-2222-4222-8222-222222222222";
		assert.equal((await store.createOrRead({ ...first, runId: otherId })).kind, "created");
		assert.equal((await store.read(otherId)).kind, "ready");
	} finally {
		await removeOwnedTemp(agentDir);
	}
});

test("independent stores publish one same-request winner atomically", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-request-store-"));
	try {
		const records = [pendingRecord(), { ...pendingRecord(), createdAt: "2026-12-04T00:00:00.000Z" }];
		const outcomes = await Promise.all(
			records.map((record) => new EvaluationRunStore(agentDir).createOrRead(record)),
		);
		const created = outcomes.filter((outcome) => outcome.kind === "created");
		const existing = outcomes.filter((outcome) => outcome.kind === "existing");
		assert.equal(created.length, 1);
		assert.equal(existing.length, 1);
		const winner = created[0];
		const reused = existing[0];
		if (!winner || !reused) assert.fail("one creator and one reader must observe the same publication");
		assert.deepEqual(resultRecord(reused), winner.record);
		const listed = await new EvaluationRunStore(agentDir).list();
		assert.equal(listed.length, 1);
	} finally {
		await removeOwnedTemp(agentDir);
	}
});

test("store create-or-read fails closed on corrupt or disappeared collision records", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-request-store-"));
	try {
		const record = pendingRecord();
		const store = new EvaluationRunStore(agentDir);
		await store.create(record);
		const path = join(agentDir, "platforms", "opik", "evaluations", `${requestId}.json`);
		await writeFile(path, "{", { mode: 0o600 });
		await assert.rejects(store.createOrRead(record), /invalid|corrupt/i);
		assert.equal(await readFile(path, "utf8"), "{");

		await writeFile(path, JSON.stringify(record), { mode: 0o600 });
		const originalRead = store.read.bind(store);
		let removed = false;
		store.read = async (runId) => {
			if (!removed) {
				removed = true;
				await unlink(path);
			}
			return originalRead(runId);
		};
		await assert.rejects(store.createOrRead(record), /disappeared|missing/i);
		assert.equal((await originalRead(requestId)).kind, "missing");
	} finally {
		await removeOwnedTemp(agentDir);
	}
});

test("controller retries the same request after reconstruction without changing its pending record", async (t) => {
	const mockNow = Date.parse("2026-12-06T00:00:00.000Z");
	t.mock.timers.enable({ apis: ["Date"], now: mockNow });
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-request-controller-"));
	let runnerCalls = 0;
	const runner: EvaluationRunner = {
		run: async () => {
			runnerCalls++;
			return { kind: "result", output: "unexpected" };
		},
	};
	try {
		const snapshot = await publishSnapshot(agentDir);
		const firstController = makeController(agentDir, runner);
		const first = await firstController.createForRequest(snapshot.snapshotId, requestId);
		if (first.kind !== "ready") assert.fail("new request must return its persisted run");
		t.mock.timers.setTime(mockNow + 1_000);
		assert.equal(new Date().toISOString(), new Date(mockNow + 1_000).toISOString());
		const restartedController = makeController(agentDir, runner);
		const repeated = await restartedController.createForRequest(snapshot.snapshotId, requestId);
		assert.deepEqual(repeated, first);
		assert.equal(runnerCalls, 0);
		await restartedController.settle();
	} finally {
		await removeOwnedTemp(agentDir);
	}
});

test("same-snapshot concurrent controllers return one request record", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-request-controller-"));
	let runnerCalls = 0;
	const runner: EvaluationRunner = {
		run: async () => {
			runnerCalls++;
			return { kind: "result", output: "unexpected" };
		},
	};
	try {
		const snapshot = await publishSnapshot(agentDir);
		const controllers = [makeController(agentDir, runner), makeController(agentDir, runner)];
		const inspections = await Promise.all(
			controllers.map((controller) => controller.createForRequest(snapshot.snapshotId, requestId)),
		);
		assert.deepEqual(inspections[0], inspections[1]);
		assert.equal(inspections[0]?.kind, "ready");
		assert.equal(runnerCalls, 0);
		await Promise.all(controllers.map((controller) => controller.settle()));
	} finally {
		await removeOwnedTemp(agentDir);
	}
});

test("different snapshots cannot bind the same concurrent request ID", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-request-controller-"));
	try {
		const [firstSnapshot, secondSnapshot] = await Promise.all([
			publishSnapshot(agentDir, makeDraft("first")),
			publishSnapshot(agentDir, makeDraft("second")),
		]);
		const firstController = makeController(agentDir);
		const secondController = makeController(agentDir);
		const outcomes = await Promise.allSettled([
			firstController.createForRequest(firstSnapshot.snapshotId, requestId),
			secondController.createForRequest(secondSnapshot.snapshotId, requestId),
		]);
		const fulfilled = outcomes.filter((outcome) => outcome.status === "fulfilled");
		const rejected = outcomes.filter((outcome) => outcome.status === "rejected");
		assert.equal(fulfilled.length, 1);
		assert.equal(rejected.length, 1);
		const winner = fulfilled[0];
		if (!winner || winner.status !== "fulfilled") assert.fail("one snapshot must own the request ID");
		const persisted = await new EvaluationRunStore(agentDir).read(requestId);
		assert.equal(persisted.kind, "ready");
		if (persisted.kind !== "ready") assert.fail("the winning request record must remain readable");
		switch (winner.value.kind) {
			case "missing":
				throw new Error("a fulfilled request must return a persisted record");
			case "ready":
			case "recovery_required":
				assert.equal(persisted.record.snapshotId, winner.value.record.snapshotId);
				break;
		}
		await Promise.all([firstController.settle(), secondController.settle()]);
	} finally {
		await removeOwnedTemp(agentDir);
	}
});

test("controller returns non-pending request records without rewriting their outcomes", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-request-controller-"));
	const controller = makeController(agentDir);
	const runStore = new EvaluationRunStore(agentDir);
	try {
		const snapshot = await publishSnapshot(agentDir);
		const sampleId = snapshot.itemIds[0];
		if (!sampleId) assert.fail("fixture snapshot must contain one item");
		const cases: Array<{ id: string; state: EvaluationRunRecord["state"]; itemState: EvaluationRunItemState }> = [
			{
				id: "33333333-3333-4333-8333-333333333333",
				state: { kind: "completed" },
				itemState: { kind: "scored", output: "answer", score: 1, durationMs: 12 },
			},
			{
				id: "44444444-4444-4444-8444-444444444444",
				state: { kind: "failed", code: "provider_failed" },
				itemState: { kind: "infrastructure_failed", code: "provider_failed" },
			},
			{
				id: "55555555-5555-4555-8555-555555555555",
				state: { kind: "interrupted", reason: "process_restarted" },
				itemState: { kind: "interrupted", reason: "process_restarted" },
			},
		];
		for (const item of cases) {
			const created = await controller.createForRequest(snapshot.snapshotId, item.id);
			if (created.kind !== "ready") assert.fail("seed request must be ready before state transition");
			const record: EvaluationRunRecord = {
				...created.record,
				deadlineAt: new Date(Date.parse(created.record.createdAt) + 60_000).toISOString(),
				state: item.state,
				items: [{ sampleId, state: item.itemState }],
			};
			const lease = await runStore.acquireLease(item.id);
			try {
				await runStore.update(record, lease);
			} finally {
				await lease.release();
			}
			const inspection = await controller.createForRequest(snapshot.snapshotId, item.id);
			assert.deepEqual(inspection, { kind: "ready", record });
		}
		await controller.settle();
	} finally {
		await removeOwnedTemp(agentDir);
	}
});

test("request creation preserves unknown leases and returns the active owner's read", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-request-controller-"));
	const runnerStarted = deferred<void>();
	const runner: EvaluationRunner = {
		run: async ({ signal }) => {
			runnerStarted.resolve();
			return new Promise<EvaluationRunnerOutcome>((resolve) => {
				signal.addEventListener("abort", () => resolve({ kind: "cancelled" }), { once: true });
			});
		},
	};
	const owner = makeController(agentDir, runner);
	const other = makeController(agentDir, runner);
	try {
		const snapshot = await publishSnapshot(agentDir);
		await owner.createForRequest(snapshot.snapshotId, requestId);
		const started = await owner.start(requestId);
		await runnerStarted.promise;
		const owned = await owner.createForRequest(snapshot.snapshotId, requestId);
		assert.equal(owned.kind, "ready");
		if (owned.kind !== "ready") assert.fail("the active owner must use its lease-aware read");
		assert.equal(owned.record.state.kind, "running");
		const unknown = await other.createForRequest(snapshot.snapshotId, requestId);
		assert.equal(unknown.kind, "recovery_required");
		if (unknown.kind !== "recovery_required") assert.fail("another controller must not claim the active lease");
		assert.equal((await lstat(unknown.leasePath)).isFile(), true);
		assert.equal((await owner.cancel(requestId)).state.kind, "cancelled");
		await started.completion;
	} finally {
		await owner.settle().catch(() => undefined);
		await other.settle().catch(() => undefined);
		await removeOwnedTemp(agentDir);
	}
});

test("request ID validation rejects noncanonical UUIDs and absent snapshots before creation", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-request-controller-"));
	const controller = makeController(agentDir);
	try {
		const snapshot = await publishSnapshot(agentDir);
		for (const invalidId of [
			requestId.toUpperCase(),
			"11111111-1111-3111-8111-111111111111",
			"not-a-uuid",
			`../${requestId}`,
		]) {
			await assert.rejects(controller.createForRequest(snapshot.snapshotId, invalidId), /invalid|UUIDv4/i);
		}
		await assert.rejects(controller.createForRequest("c".repeat(64), requestId), /snapshot/i);
		assert.deepEqual(await new EvaluationRunStore(agentDir).list(), []);
		await controller.settle();
		await assert.rejects(controller.createForRequest(snapshot.snapshotId, requestId), /settled/i);
	} finally {
		await removeOwnedTemp(agentDir);
	}
});
