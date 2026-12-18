import assert from "node:assert/strict";
import { lstat, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EvaluationRunStore } from "../src/evaluation/run-store.ts";
import type { EvaluationRunRecord } from "../src/evaluation/types.ts";

const runId = "00000000-0000-7000-8000-000000000001";
const snapshotId = "a".repeat(64);
const contentHash = "b".repeat(64);
const recordPath = (agentDir: string) => join(agentDir, "platforms", "opik", "evaluations", `${runId}.json`);
const leasePath = (agentDir: string) => join(agentDir, "platforms", "opik", "evaluations", `${runId}.lease`);

function pendingRecord(): EvaluationRunRecord {
	return {
		schemaVersion: 1,
		runId,
		snapshotId,
		contentHash,
		target: { url: "http://127.0.0.1:5173", workspace: "fixture" },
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

function activeRecord(items: EvaluationRunRecord["items"], state: EvaluationRunRecord["state"]): EvaluationRunRecord {
	return {
		...pendingRecord(),
		deadlineAt: "2026-12-03T00:10:00.000Z",
		state,
		items,
	};
}

async function storeAndRead(agentDir: string, record: EvaluationRunRecord) {
	const store = new EvaluationRunStore(agentDir);
	await store.create(pendingRecord());
	await writeFile(recordPath(agentDir), JSON.stringify(record), { mode: 0o600 });
	return store.read(runId);
}

async function storeAndReadRaw(agentDir: string, record: unknown) {
	const store = new EvaluationRunStore(agentDir);
	await store.create(pendingRecord());
	await writeFile(recordPath(agentDir), JSON.stringify(record) ?? "", { mode: 0o600 });
	return store.read(runId);
}

test("run store creates exclusively and atomically updates without changing snapshot identity", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-store-"));
	try {
		const store = new EvaluationRunStore(agentDir);
		const pending = pendingRecord();
		await store.create(pending);
		await assert.rejects(store.create(pending), /already exists|exists|created/i);
		const lease = await store.acquireLease(runId);
		const completed: EvaluationRunRecord = {
			...pending,
			deadlineAt: "2026-12-03T00:10:00.000Z",
			state: { kind: "completed" },
			items: [
				{
					sampleId: pending.items[0]!.sampleId,
					state: { kind: "scored", output: "answer", score: 1, durationMs: 25 },
				},
			],
		};
		await store.update(completed, lease);
		const legacyRead = await store.readOwned(runId, lease);
		assert.deepEqual(legacyRead, completed);
		if (!legacyRead) assert.fail("completed run should be readable");
		assert.equal(Object.hasOwn(legacyRead.items[0]!.state, "startedAt"), false);
		await assert.rejects(store.update({ ...completed, contentHash: "c".repeat(64) }, lease), /identity|snapshot/i);
		await lease.release();
		assert.deepEqual(await store.read(runId), { kind: "ready", record: completed });
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("run lease uses exclusive creation and only one concurrent caller wins", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-lease-"));
	try {
		const store = new EvaluationRunStore(agentDir);
		await store.create(pendingRecord());
		const outcomes = await Promise.allSettled([store.acquireLease(runId), store.acquireLease(runId)]);
		const acquired = outcomes.filter((outcome) => outcome.status === "fulfilled");
		assert.equal(acquired.length, 1);
		assert.equal(outcomes.filter((outcome) => outcome.status === "rejected").length, 1);
		if (acquired[0]?.status !== "fulfilled") assert.fail("one run lease should be acquired");
		await acquired[0].value.release();
		const nextLease = await store.acquireLease(runId);
		await nextLease.release();
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("run inspection fails closed on an unknown lease and returns its exact path", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-stale-lease-"));
	try {
		const store = new EvaluationRunStore(agentDir);
		await store.create(pendingRecord());
		await writeFile(leasePath(agentDir), "", { flag: "wx", mode: 0o600 });
		const blocked = await store.read(runId);
		assert.equal(blocked.kind, "recovery_required");
		if (blocked.kind !== "recovery_required") assert.fail("existing lease must be surfaced");
		assert.equal(blocked.leasePath, leasePath(agentDir));
		assert.equal((await lstat(leasePath(agentDir))).isFile(), true);
		await unlink(blocked.leasePath);
		assert.equal((await store.read(runId)).kind, "ready");
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("run store rejects malformed and oversized records rather than replacing them", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-corrupt-"));
	try {
		const store = new EvaluationRunStore(agentDir);
		await store.create(pendingRecord());
		await writeFile(recordPath(agentDir), '{"schemaVersion":1}', { mode: 0o600 });
		await assert.rejects(store.read(runId), /invalid|corrupt/i);
		await assert.rejects(store.create(pendingRecord()), /already exists|exists|created/i);
		await writeFile(recordPath(agentDir), Buffer.alloc(4 * 1024 * 1024 + 1), { mode: 0o600 });
		await assert.rejects(store.read(runId), /invalid|corrupt|size/i);
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("run record remains unchanged if an update exceeds the persisted size limit", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-overflow-"));
	try {
		const store = new EvaluationRunStore(agentDir);
		const pending = pendingRecord();
		await store.create(pending);
		const original = await readFile(recordPath(agentDir), "utf8");
		const lease = await store.acquireLease(runId);
		const tooLarge: EvaluationRunRecord = {
			...pending,
			items: [
				{
					sampleId: pending.items[0]!.sampleId,
					state: { kind: "scored", output: "x".repeat(4 * 1024 * 1024), score: 1, durationMs: 0 },
				},
			],
		};
		await assert.rejects(store.update(tooLarge, lease), /4 MiB|size/i);
		assert.equal(await readFile(recordPath(agentDir), "utf8"), original);
		await lease.release();
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("run record rejects a stored prediction beyond the 8 KiB field limit", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-output-limit-"));
	try {
		const store = new EvaluationRunStore(agentDir);
		const pending = pendingRecord();
		await store.create(pending);
		const oversized: EvaluationRunRecord = {
			...pending,
			deadlineAt: "2026-12-03T00:10:00.000Z",
			state: { kind: "completed" },
			items: [
				{
					sampleId: pending.items[0]!.sampleId,
					state: { kind: "scored", output: "x".repeat(8 * 1024 + 1), score: 1, durationMs: 1 },
				},
			],
		};
		await writeFile(recordPath(agentDir), JSON.stringify(oversized), { mode: 0o600 });
		await assert.rejects(store.read(runId), /invalid|corrupt/i);
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("run record rejects a stored sample ID outside the fixed Opik snapshot schema", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-sample-id-"));
	try {
		const store = new EvaluationRunStore(agentDir);
		const pending = pendingRecord();
		await store.create(pending);
		const malformed: EvaluationRunRecord = {
			...pending,
			items: [{ sampleId: "manual-task-id", state: { kind: "pending" } }],
		};
		await writeFile(recordPath(agentDir), JSON.stringify(malformed), { mode: 0o600 });
		await assert.rejects(store.read(runId), /invalid|corrupt/i);
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("run store rejects cancelled aggregate state masking an interrupted item", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-invalid-cancelled-interrupted-"));
	const firstSampleId = pendingRecord().items[0]!.sampleId;
	try {
		await assert.rejects(
			storeAndRead(
				agentDir,
				activeRecord(
					[
						{ sampleId: firstSampleId, state: { kind: "interrupted", reason: "process_restarted" } },
						{ sampleId: "00000000-0000-7000-8000-000000000006", state: { kind: "pending" } },
					],
					{ kind: "cancelled" },
				),
			),
			/invalid|corrupt/i,
		);
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("run store rejects failed aggregate state masking an interrupted item", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-invalid-failed-interrupted-"));
	const firstSampleId = pendingRecord().items[0]!.sampleId;
	try {
		await assert.rejects(
			storeAndRead(
				agentDir,
				activeRecord(
					[
						{ sampleId: firstSampleId, state: { kind: "infrastructure_failed", code: "provider_failed" } },
						{
							sampleId: "00000000-0000-7000-8000-000000000006",
							state: { kind: "interrupted", reason: "process_restarted" },
						},
					],
					{ kind: "failed", code: "provider_failed" },
				),
			),
			/invalid|corrupt/i,
		);
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("run store rejects cancelled aggregate state masking infrastructure failure", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-invalid-cancelled-infra-"));
	const firstSampleId = pendingRecord().items[0]!.sampleId;
	try {
		await assert.rejects(
			storeAndRead(
				agentDir,
				activeRecord(
					[
						{ sampleId: firstSampleId, state: { kind: "infrastructure_failed", code: "provider_failed" } },
						{ sampleId: "00000000-0000-7000-8000-000000000006", state: { kind: "pending" } },
					],
					{ kind: "cancelled" },
				),
			),
			/invalid|corrupt/i,
		);
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("run store matches interrupted aggregate reason to the first interrupted item", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-invalid-interruption-reason-"));
	const firstSampleId = pendingRecord().items[0]!.sampleId;
	try {
		await assert.rejects(
			storeAndRead(
				agentDir,
				activeRecord(
					[
						{ sampleId: firstSampleId, state: { kind: "interrupted", reason: "process_restarted" } },
						{
							sampleId: "00000000-0000-7000-8000-000000000006",
							state: { kind: "interrupted", reason: "deadline_exceeded" },
						},
					],
					{ kind: "interrupted", reason: "deadline_exceeded" },
				),
			),
			/invalid|corrupt/i,
		);
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("run store matches failed aggregate code to the first infrastructure failure", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-invalid-infra-code-"));
	const firstSampleId = pendingRecord().items[0]!.sampleId;
	try {
		await assert.rejects(
			storeAndRead(
				agentDir,
				activeRecord(
					[
						{ sampleId: firstSampleId, state: { kind: "infrastructure_failed", code: "provider_failed" } },
						{
							sampleId: "00000000-0000-7000-8000-000000000006",
							state: { kind: "infrastructure_failed", code: "cleanup_failed" },
						},
					],
					{ kind: "failed", code: "cleanup_failed" },
				),
			),
			/invalid|corrupt/i,
		);
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("run store rejects process-restarted aggregate state without an interrupted item", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-invalid-process-restarted-pending-"));
	const firstSampleId = pendingRecord().items[0]!.sampleId;
	try {
		await assert.rejects(
			storeAndRead(
				agentDir,
				activeRecord([{ sampleId: firstSampleId, state: { kind: "pending" } }], {
					kind: "interrupted",
					reason: "process_restarted",
				}),
			),
			/invalid|corrupt/i,
		);
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("run store allows pending-only cancelled and deadline-interrupted terminal records", async () => {
	const cancelledAgentDir = await mkdtemp(join(tmpdir(), "evaluation-run-pending-cancelled-"));
	const interruptedAgentDir = await mkdtemp(join(tmpdir(), "evaluation-run-pending-deadline-"));
	const pending = pendingRecord().items;
	try {
		const cancelled = activeRecord(pending, { kind: "cancelled" });
		const cancelledRead = await storeAndRead(cancelledAgentDir, cancelled);
		assert.deepEqual(cancelledRead, { kind: "ready", record: cancelled });
		const interrupted = activeRecord(pending, { kind: "interrupted", reason: "deadline_exceeded" });
		const interruptedRead = await storeAndRead(interruptedAgentDir, interrupted);
		assert.deepEqual(interruptedRead, { kind: "ready", record: interrupted });
	} finally {
		await Promise.all([
			rm(cancelledAgentDir, { recursive: true, force: true }),
			rm(interruptedAgentDir, { recursive: true, force: true }),
		]);
	}
});

test("run store accepts a running resume transition with interrupted and infrastructure items", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-resume-intermediate-state-"));
	const firstSampleId = pendingRecord().items[0]!.sampleId;
	const resuming = activeRecord(
		[
			{ sampleId: firstSampleId, state: { kind: "interrupted", reason: "process_restarted" } },
			{
				sampleId: "00000000-0000-7000-8000-000000000006",
				state: { kind: "infrastructure_failed", code: "provider_failed" },
			},
			{ sampleId: "00000000-0000-7000-8000-000000000007", state: { kind: "pending" } },
		],
		{ kind: "running" },
	);
	try {
		assert.deepEqual(await storeAndRead(agentDir, resuming), { kind: "ready", record: resuming });
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("run store accepts remote-unresolved aggregates over historical item states", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-remote-unresolved-mixed-"));
	const firstSampleId = pendingRecord().items[0]!.sampleId;
	const record = {
		...activeRecord(
			[
				{ sampleId: firstSampleId, state: { kind: "interrupted", reason: "process_restarted" } },
				{
					sampleId: "00000000-0000-7000-8000-000000000006",
					state: { kind: "infrastructure_failed", code: "provider_failed" },
				},
				{ sampleId: "00000000-0000-7000-8000-000000000007", state: { kind: "cancelled" } },
				{ sampleId: "00000000-0000-7000-8000-000000000008", state: { kind: "pending" } },
			],
			{ kind: "running" },
		),
		state: { kind: "interrupted", reason: "remote_results_unresolved" },
	};
	try {
		const read = await storeAndReadRaw(agentDir, record);
		assert.equal(read.kind, "ready");
		if (read.kind !== "ready") assert.fail("remote-unresolved aggregate should preserve historical item states");
		assert.deepEqual(read.record.state, record.state);
		assert.deepEqual(read.record.items, record.items);
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("run store accepts remote-unresolved aggregates with all-pending and all-terminal items", async () => {
	const pendingAgentDir = await mkdtemp(join(tmpdir(), "evaluation-run-remote-unresolved-pending-"));
	const terminalAgentDir = await mkdtemp(join(tmpdir(), "evaluation-run-remote-unresolved-terminal-"));
	const pendingId = pendingRecord().items[0]!.sampleId;
	const records = [
		{
			...activeRecord([{ sampleId: pendingId, state: { kind: "pending" } }], { kind: "running" }),
			state: { kind: "interrupted", reason: "remote_results_unresolved" },
		},
		{
			...activeRecord(
				[
					{ sampleId: pendingId, state: { kind: "scored", output: "prediction", score: 1, durationMs: 0 } },
					{
						sampleId: "00000000-0000-7000-8000-000000000006",
						state: { kind: "task_failed", code: "invalid_input" },
					},
				],
				{ kind: "running" },
			),
			state: { kind: "interrupted", reason: "remote_results_unresolved" },
		},
	];
	try {
		for (const [index, record] of records.entries()) {
			const read = await storeAndReadRaw(index === 0 ? pendingAgentDir : terminalAgentDir, record);
			assert.equal(read.kind, "ready");
			if (read.kind !== "ready")
				assert.fail("remote-unresolved aggregate should allow all-pending or terminal items");
			assert.deepEqual(read.record.state, record.state);
		}
	} finally {
		await Promise.all([
			rm(pendingAgentDir, { recursive: true, force: true }),
			rm(terminalAgentDir, { recursive: true, force: true }),
		]);
	}
});

test("run store rejects remote-unresolved aggregates without a deadline or with a running item", async () => {
	const missingDeadlineDir = await mkdtemp(join(tmpdir(), "evaluation-run-remote-unresolved-no-deadline-"));
	const runningItemDir = await mkdtemp(join(tmpdir(), "evaluation-run-remote-unresolved-running-item-"));
	const sampleId = pendingRecord().items[0]!.sampleId;
	const base = {
		...activeRecord([{ sampleId, state: { kind: "pending" } }], { kind: "running" }),
		state: { kind: "interrupted", reason: "remote_results_unresolved" },
	};
	try {
		await assert.rejects(storeAndReadRaw(missingDeadlineDir, { ...base, deadlineAt: null }), /invalid|corrupt/i);
		await assert.rejects(
			storeAndReadRaw(runningItemDir, {
				...base,
				items: [{ sampleId, state: { kind: "running", startedAt: "2026-12-03T00:01:00.000Z" } }],
			}),
			/invalid|corrupt/i,
		);
	} finally {
		await Promise.all([
			rm(missingDeadlineDir, { recursive: true, force: true }),
			rm(runningItemDir, { recursive: true, force: true }),
		]);
	}
});

test("run store rejects remote-unresolved as an item interruption reason", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-item-remote-unresolved-"));
	const sampleId = pendingRecord().items[0]!.sampleId;
	try {
		await assert.rejects(
			storeAndReadRaw(agentDir, {
				...activeRecord([{ sampleId, state: { kind: "pending" } }], {
					kind: "running",
				}),
				items: [{ sampleId, state: { kind: "interrupted", reason: "remote_results_unresolved" } }],
				state: { kind: "interrupted", reason: "remote_results_unresolved" },
			}),
			/invalid|corrupt/i,
		);
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("run store reads a canonical startedAt from a terminal item in a fresh store", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-started-at-readback-"));
	const startedAt = "2026-12-04T12:34:56.789Z";
	try {
		const record = {
			...pendingRecord(),
			deadlineAt: "2026-12-03T00:10:00.000Z",
			state: { kind: "completed" as const },
			items: [
				{
					sampleId: pendingRecord().items[0]!.sampleId,
					state: { kind: "scored" as const, output: "answer", score: 1 as const, durationMs: 0, startedAt },
				},
			],
		};
		await new EvaluationRunStore(agentDir).create(pendingRecord());
		await writeFile(recordPath(agentDir), JSON.stringify(record), { mode: 0o600 });
		assert.deepEqual(await new EvaluationRunStore(agentDir).read(runId), { kind: "ready", record });
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("run store rejects invalid startedAt values, extra state fields, and a timestamp on pending", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-invalid-started-at-"));
	const sampleId = pendingRecord().items[0]!.sampleId;
	const store = new EvaluationRunStore(agentDir);
	try {
		await store.create(pendingRecord());
		const base = {
			...pendingRecord(),
			deadlineAt: "2026-12-03T00:10:00.000Z",
			state: { kind: "completed" },
		};
		for (const startedAt of [null, 123, "", "not-iso", "2026-12-04T12:34:56Z"]) {
			const record = {
				...base,
				items: [
					{
						sampleId,
						state: { kind: "scored", output: "answer", score: 1, durationMs: 0, startedAt },
					},
				],
			};
			const raw = JSON.stringify(record);
			await writeFile(recordPath(agentDir), raw, { mode: 0o600 });
			await assert.rejects(store.read(runId), /invalid|corrupt/i);
			assert.equal(await readFile(recordPath(agentDir), "utf8"), raw);
		}
		const withExtraField = {
			...base,
			items: [
				{
					sampleId,
					state: {
						kind: "scored",
						output: "answer",
						score: 1,
						durationMs: 0,
						startedAt: "2026-12-04T12:34:56.789Z",
						unbound: true,
					},
				},
			],
		};
		await writeFile(recordPath(agentDir), JSON.stringify(withExtraField), { mode: 0o600 });
		await assert.rejects(store.read(runId), /invalid|corrupt/i);
		const pendingWithStartedAt = {
			...pendingRecord(),
			items: [{ sampleId, state: { kind: "pending", startedAt: "2026-12-04T12:34:56.789Z" } }],
		};
		await writeFile(recordPath(agentDir), JSON.stringify(pendingWithStartedAt), { mode: 0o600 });
		await assert.rejects(store.read(runId), /invalid|corrupt/i);
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});
