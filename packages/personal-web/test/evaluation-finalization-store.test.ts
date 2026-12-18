import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { EvaluationFinalizationStore } from "../src/evaluation/finalization-store.ts";
import { type EvaluationRemoteRunIntent, EvaluationRemoteRunStore } from "../src/evaluation/remote-run-store.ts";
import type { EvaluationDatasetSnapshot, EvaluationRunRecord, EvaluationTarget } from "../src/evaluation/types.ts";

const target: EvaluationTarget = { url: "http://127.0.0.1:43824", workspace: "finalization-store-test" };
const statusValues = ["completed", "failed", "cancelled"] as const;
type FinalizationStatus = (typeof statusValues)[number];

interface StoreFixture {
	agentDir: string;
	snapshot: EvaluationDatasetSnapshot;
	runningRun: EvaluationRunRecord;
	remoteIntent: EvaluationRemoteRunIntent;
	store: EvaluationFinalizationStore;
	dispose(): Promise<void>;
}

function uuidV7(label: string): string {
	const suffix = createHash("sha256").update(label).digest("hex").slice(0, 12);
	return `00000000-0000-7000-8000-${suffix}`;
}

function uuidV4(label: string): string {
	const suffix = createHash("sha256").update(label).digest("hex").slice(0, 12);
	return `10000000-0000-4000-8000-${suffix}`;
}

function snapshot(): EvaluationDatasetSnapshot {
	const itemId = uuidV7("finalization-dataset-item");
	return {
		schemaVersion: 1,
		snapshotId: "a".repeat(64),
		contentHash: "b".repeat(64),
		target,
		datasetId: uuidV7("finalization-dataset"),
		datasetName: "fixed evaluation dataset",
		projectId: uuidV7("finalization-project"),
		projectName: "fixed evaluation project",
		versionId: uuidV7("finalization-version"),
		versionHash: "fixed-finalization-version",
		itemsTotal: 1,
		itemIds: [itemId],
		items: [
			{
				id: itemId,
				data: { input: "private input", expected_output: "private expected" },
				validation: { kind: "valid", input: "private input", expectedOutput: "private expected" },
			},
		],
	};
}

function runRecord(savedSnapshot: EvaluationDatasetSnapshot): EvaluationRunRecord {
	const createdAt = new Date(Date.now() - 60_000).toISOString();
	return {
		schemaVersion: 1,
		runId: uuidV4("finalization-run"),
		snapshotId: savedSnapshot.snapshotId,
		contentHash: savedSnapshot.contentHash,
		target: savedSnapshot.target,
		datasetId: savedSnapshot.datasetId,
		datasetName: savedSnapshot.datasetName,
		projectId: savedSnapshot.projectId,
		projectName: savedSnapshot.projectName,
		versionId: savedSnapshot.versionId,
		versionHash: savedSnapshot.versionHash,
		runner: { kind: "pi-sdk-faux", version: 1 },
		evaluator: { kind: "exact_match", version: 1 },
		createdAt,
		deadlineAt: new Date(Date.now() + 10 * 60_000).toISOString(),
		state: { kind: "running" },
		items: savedSnapshot.itemIds.map((sampleId) => ({ sampleId, state: { kind: "pending" } })),
	};
}

function terminalRun(run: EvaluationRunRecord, status: FinalizationStatus): EvaluationRunRecord {
	const first = run.items[0];
	assert.ok(first);
	const itemState =
		status === "completed"
			? { kind: "task_failed" as const, code: "output_too_large" as const, durationMs: 8, startedAt: run.createdAt }
			: status === "failed"
				? { kind: "infrastructure_failed" as const, code: "provider_failed" as const, startedAt: run.createdAt }
				: { kind: "cancelled" as const, startedAt: run.createdAt };
	const state =
		status === "failed"
			? { kind: "failed" as const, code: "provider_failed" as const }
			: status === "cancelled"
				? { kind: "cancelled" as const }
				: { kind: "completed" as const };
	return { ...run, state, items: [{ sampleId: first.sampleId, state: itemState }] };
}

async function createFixture(): Promise<StoreFixture> {
	const prefix = "evaluation-finalization-store-";
	const agentDir = await mkdtemp(join(tmpdir(), prefix));
	try {
		const savedSnapshot = snapshot();
		const runningRun = runRecord(savedSnapshot);
		const remoteIntent = (
			await new EvaluationRemoteRunStore(agentDir).createIntent(runningRun, savedSnapshot, target)
		).intent;
		return {
			agentDir,
			snapshot: savedSnapshot,
			runningRun,
			remoteIntent,
			store: new EvaluationFinalizationStore(agentDir),
			async dispose() {
				if (dirname(agentDir) !== tmpdir() || !basename(agentDir).startsWith(prefix))
					throw new Error("Refusing to remove a directory not owned by this test");
				await rm(agentDir, { recursive: true, force: true });
			},
		};
	} catch (error) {
		if (dirname(agentDir) === tmpdir() && basename(agentDir).startsWith(prefix))
			await rm(agentDir, { recursive: true, force: true });
		throw error;
	}
}

function finalizationDirectory(agentDir: string): string {
	return join(agentDir, "platforms", "opik", "evaluations", "finalizations");
}

function intentPath(fixture: StoreFixture): string {
	return join(finalizationDirectory(fixture.agentDir), `${fixture.runningRun.runId}.json`);
}

test("stores and rereads each terminal status without copying task content", async () => {
	for (const status of statusValues) {
		const fixture = await createFixture();
		try {
			const run = terminalRun(fixture.runningRun, status);
			const created = await fixture.store.createIntent(run, fixture.snapshot, fixture.remoteIntent, status);
			assert.equal(created.kind, "created");
			assert.equal(created.intent.status, status);
			assert.equal(created.intent.runId, run.runId);
			assert.equal(created.intent.runCreatedAt, run.createdAt);
			assert.equal(created.intent.deadlineAt, run.deadlineAt);
			assert.equal(created.intent.snapshotId, fixture.snapshot.snapshotId);
			assert.equal(created.intent.contentHash, fixture.snapshot.contentHash);
			assert.equal(created.intent.experimentId, fixture.remoteIntent.experimentId);
			const read = await new EvaluationFinalizationStore(fixture.agentDir).readIntent(
				run,
				fixture.snapshot,
				fixture.remoteIntent,
			);
			assert.deepEqual(read, created.intent);
			const raw = await readFile(intentPath(fixture), "utf8");
			assert.equal(raw.includes("private input"), false);
			assert.equal(raw.includes("private expected"), false);
			assert.equal(raw.includes("authorization"), false);
			assert.deepEqual(
				Object.keys(JSON.parse(raw) as Record<string, unknown>).sort(),
				[
					"contentHash",
					"createdAt",
					"datasetId",
					"deadlineAt",
					"experimentId",
					"kind",
					"projectId",
					"runCreatedAt",
					"runId",
					"schemaVersion",
					"snapshotId",
					"status",
					"target",
					"versionHash",
					"versionId",
				].sort(),
			);
			if (process.platform !== "win32") {
				assert.equal((await stat(finalizationDirectory(fixture.agentDir))).mode & 0o777, 0o700);
				assert.equal((await stat(intentPath(fixture))).mode & 0o777, 0o600);
			}
		} finally {
			await fixture.dispose();
		}
	}
});

test("an identical intent is idempotent across fresh store instances", async () => {
	const fixture = await createFixture();
	try {
		const run = terminalRun(fixture.runningRun, "completed");
		const first = await fixture.store.createIntent(run, fixture.snapshot, fixture.remoteIntent, "completed");
		const second = await new EvaluationFinalizationStore(fixture.agentDir).createIntent(
			run,
			fixture.snapshot,
			fixture.remoteIntent,
			"completed",
		);
		assert.equal(first.kind, "created");
		assert.equal(second.kind, "existing");
		assert.deepEqual(second.intent, first.intent);
	} finally {
		await fixture.dispose();
	}
});

test("concurrent same-status creators share the first immutable intent", async () => {
	const fixture = await createFixture();
	try {
		const run = terminalRun(fixture.runningRun, "completed");
		const [left, right] = await Promise.all([
			new EvaluationFinalizationStore(fixture.agentDir).createIntent(
				run,
				fixture.snapshot,
				fixture.remoteIntent,
				"completed",
			),
			new EvaluationFinalizationStore(fixture.agentDir).createIntent(
				run,
				fixture.snapshot,
				fixture.remoteIntent,
				"completed",
			),
		]);
		assert.deepEqual([left.kind, right.kind].sort(), ["created", "existing"]);
		assert.deepEqual(left.intent, right.intent);
	} finally {
		await fixture.dispose();
	}
});

test("concurrent status changes leave one winner and never replace it", async () => {
	const fixture = await createFixture();
	try {
		const completed = terminalRun(fixture.runningRun, "completed");
		const cancelled = terminalRun(fixture.runningRun, "cancelled");
		const outcomes = await Promise.allSettled([
			new EvaluationFinalizationStore(fixture.agentDir).createIntent(
				completed,
				fixture.snapshot,
				fixture.remoteIntent,
				"completed",
			),
			new EvaluationFinalizationStore(fixture.agentDir).createIntent(
				cancelled,
				fixture.snapshot,
				fixture.remoteIntent,
				"cancelled",
			),
		]);
		assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
		assert.equal(outcomes.filter((outcome) => outcome.status === "rejected").length, 1);
		const raw = await readFile(intentPath(fixture), "utf8");
		const storedStatus = (JSON.parse(raw) as { status: FinalizationStatus }).status;
		assert.ok(statusValues.includes(storedStatus));
		assert.equal(
			(
				await fixture.store.readIntent(
					storedStatus === "completed" ? completed : cancelled,
					fixture.snapshot,
					fixture.remoteIntent,
				)
			)?.status,
			storedStatus,
		);
	} finally {
		await fixture.dispose();
	}
});

test("target, experiment, snapshot, deadline, and status conflicts cannot replace an intent", async () => {
	const fixture = await createFixture();
	try {
		const run = terminalRun(fixture.runningRun, "completed");
		const created = await fixture.store.createIntent(run, fixture.snapshot, fixture.remoteIntent, "completed");
		const original = await readFile(intentPath(fixture), "utf8");
		await assert.rejects(
			fixture.store.createIntent(
				{ ...run, target: { ...run.target, workspace: "another-workspace" } },
				fixture.snapshot,
				fixture.remoteIntent,
				"completed",
			),
			/binding|conflict/i,
		);
		await assert.rejects(
			fixture.store.createIntent(
				run,
				fixture.snapshot,
				{ ...fixture.remoteIntent, experimentId: uuidV7("changed-experiment") },
				"completed",
			),
			/binding|conflict/i,
		);
		await assert.rejects(
			fixture.store.createIntent(
				{ ...run, deadlineAt: new Date(Date.parse(run.deadlineAt ?? "") + 1000).toISOString() },
				fixture.snapshot,
				fixture.remoteIntent,
				"completed",
			),
			/binding|conflict/i,
		);
		await assert.rejects(
			fixture.store.createIntent(
				{ ...run, snapshotId: "c".repeat(64) },
				fixture.snapshot,
				fixture.remoteIntent,
				"completed",
			),
			/binding|conflict/i,
		);
		await assert.rejects(
			fixture.store.createIntent(run, fixture.snapshot, fixture.remoteIntent, "failed"),
			/status|terminal|conflict/i,
		);
		assert.equal(await readFile(intentPath(fixture), "utf8"), original);
		assert.equal(created.intent.status, "completed");
	} finally {
		await fixture.dispose();
	}
});

test("first publication rejects missing deadline, nonterminal run, and incomplete items", async () => {
	const fixture = await createFixture();
	try {
		const completed = terminalRun(fixture.runningRun, "completed");
		await assert.rejects(
			fixture.store.createIntent(
				{ ...completed, deadlineAt: null },
				fixture.snapshot,
				fixture.remoteIntent,
				"completed",
			),
			/deadline|terminal|binding/i,
		);
		await assert.rejects(
			fixture.store.createIntent(fixture.runningRun, fixture.snapshot, fixture.remoteIntent, "completed"),
			/terminal|status/i,
		);
		for (const itemState of [
			{ kind: "pending" as const },
			{ kind: "running" as const, startedAt: fixture.runningRun.createdAt },
		]) {
			const incomplete: EvaluationRunRecord = {
				...completed,
				state: { kind: "cancelled" },
				items: [{ sampleId: completed.items[0]!.sampleId, state: itemState }],
			};
			await assert.rejects(
				fixture.store.createIntent(incomplete, fixture.snapshot, fixture.remoteIntent, "cancelled"),
				/item|incomplete|terminal/i,
			);
		}
		await assert.rejects(
			fixture.store.createIntent(
				{ ...completed, state: { kind: "interrupted", reason: "remote_results_unresolved" } },
				fixture.snapshot,
				fixture.remoteIntent,
				"completed",
			),
			/terminal|status/i,
		);
		await assert.rejects(stat(finalizationDirectory(fixture.agentDir)), /ENOENT/);
	} finally {
		await fixture.dispose();
	}
});

test("a malformed, unknown-field, or oversized file is rejected without replacement", async () => {
	const fixture = await createFixture();
	try {
		const run = terminalRun(fixture.runningRun, "completed");
		const created = await fixture.store.createIntent(run, fixture.snapshot, fixture.remoteIntent, "completed");
		const path = intentPath(fixture);
		const valid = await readFile(path, "utf8");
		for (const invalid of [
			'{"kind":"experiment_finalization_intent"}',
			`${valid.slice(0, -1)},"unexpected":true}`,
			Buffer.alloc(16 * 1024 + 1, 0x78),
		]) {
			await writeFile(path, invalid, { mode: 0o600 });
			await assert.rejects(
				new EvaluationFinalizationStore(fixture.agentDir).readIntent(run, fixture.snapshot, fixture.remoteIntent),
				/invalid|corrupt|size/i,
			);
			await assert.rejects(
				fixture.store.createIntent(run, fixture.snapshot, fixture.remoteIntent, "completed"),
				/invalid|corrupt|size/i,
			);
			assert.deepEqual(await readFile(path), Buffer.isBuffer(invalid) ? invalid : Buffer.from(invalid));
		}
		assert.equal(created.intent.status, "completed");
	} finally {
		await fixture.dispose();
	}
});

test("reads reject a non-file path and orphaned finalization records", async () => {
	const fixture = await createFixture();
	try {
		const path = intentPath(fixture);
		await mkdir(path, { recursive: true });
		await assert.rejects(
			fixture.store.readIntent(terminalRun(fixture.runningRun, "completed"), fixture.snapshot, fixture.remoteIntent),
			/invalid|corrupt/i,
		);
	} finally {
		await fixture.dispose();
	}
});
