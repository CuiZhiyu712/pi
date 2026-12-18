import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EvaluationRemoteRunStore } from "../src/evaluation/remote-run-store.ts";
import type { EvaluationDatasetSnapshot, EvaluationRunRecord, EvaluationTarget } from "../src/evaluation/types.ts";

const target: EvaluationTarget = { url: "http://127.0.0.1:43822", workspace: "remote-run-store-test" };
const canonicalDate = "2026-12-04T12:00:00.000Z";

function uuidV7(label: string): string {
	const suffix = createHash("sha256").update(label).digest("hex").slice(0, 12);
	return `00000000-0000-7000-8000-${suffix}`;
}

function snapshot(itemCount = 2): EvaluationDatasetSnapshot {
	const itemIds = Array.from({ length: itemCount }, (_, index) => uuidV7(`dataset-item-${index}`));
	return {
		schemaVersion: 1,
		snapshotId: "a".repeat(64),
		contentHash: "b".repeat(64),
		target,
		datasetId: uuidV7("dataset"),
		datasetName: "fixed dataset",
		projectId: uuidV7("project"),
		projectName: "fixed project",
		versionId: uuidV7("version"),
		versionHash: "opaque-version-hash",
		itemsTotal: itemCount,
		itemIds,
		items: itemIds.map((id) => ({
			id,
			data: { input: "private input", expected_output: "private gold" },
			validation: { kind: "valid", input: "private input", expectedOutput: "private gold" },
		})),
	};
}

function runRecord(
	savedSnapshot: EvaluationDatasetSnapshot,
	runId = "10000000-0000-4000-8000-000000000001",
	deadlineAt: string | null = "2026-12-04T12:10:00.000Z",
): EvaluationRunRecord {
	return {
		schemaVersion: 1,
		runId,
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
		createdAt: canonicalDate,
		deadlineAt,
		state: { kind: "running" },
		items: savedSnapshot.itemIds.map((sampleId) => ({ sampleId, state: { kind: "pending" } })),
	};
}

function remoteRunDirectory(agentDir: string): string {
	return join(agentDir, "platforms", "opik", "evaluations", "remote-runs");
}

function intentPath(agentDir: string, runId: string): string {
	return join(remoteRunDirectory(agentDir), `${runId.toLowerCase()}.json`);
}

async function temporaryAgentDir(): Promise<{ agentDir: string; dispose: () => Promise<void> }> {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-remote-run-store-"));
	return { agentDir, dispose: () => rm(agentDir, { recursive: true, force: true }) };
}

test("competing stores reuse one immutable UUIDv7 mapping without copying sample data", async () => {
	const temporary = await temporaryAgentDir();
	const savedSnapshot = snapshot();
	const run = runRecord(savedSnapshot);
	try {
		const leftStore = new EvaluationRemoteRunStore(temporary.agentDir);
		const rightStore = new EvaluationRemoteRunStore(temporary.agentDir);
		const [left, right] = await Promise.all([
			leftStore.createIntent(run, savedSnapshot, target),
			rightStore.createIntent(run, savedSnapshot, target),
		]);
		assert.deepEqual([left.kind, right.kind].sort(), ["created", "existing"]);
		assert.deepEqual(left.intent, right.intent);
		assert.equal(left.intent.runId, run.runId);
		assert.equal(left.intent.runCreatedAt, run.createdAt);
		assert.equal(left.intent.deadlineAt, run.deadlineAt);
		assert.equal(left.intent.snapshotId, savedSnapshot.snapshotId);
		assert.equal(left.intent.snapshotContentHash, savedSnapshot.contentHash);
		assert.equal(left.intent.experimentName, `pa-eval-${run.runId}`);
		assert.deepEqual(
			left.intent.items.map((entry) => entry.datasetItemId),
			savedSnapshot.itemIds,
		);

		const ids = [
			left.intent.experimentId,
			...left.intent.items.flatMap((entry) => [entry.datasetItemId, entry.traceId, entry.experimentItemId]),
		];
		assert.equal(new Set(ids.map((id) => id.toLowerCase())).size, ids.length);
		assert.ok(
			[
				left.intent.experimentId,
				...left.intent.items.flatMap((entry) => [entry.traceId, entry.experimentItemId]),
			].every((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)),
		);
		assert.equal(
			await leftStore.readIntent(run, savedSnapshot, target).then((intent) => intent?.experimentId),
			left.intent.experimentId,
		);

		const path = intentPath(temporary.agentDir, run.runId);
		const raw = await readFile(path, "utf8");
		assert.equal(raw.includes("private input"), false);
		assert.equal(raw.includes("private gold"), false);
		assert.equal(raw.includes("expected_output"), false);
		assert.deepEqual(await readdir(remoteRunDirectory(temporary.agentDir)), [`${run.runId}.json`]);
		if (process.platform !== "win32") {
			assert.equal((await stat(remoteRunDirectory(temporary.agentDir))).mode & 0o777, 0o700);
			assert.equal((await stat(path)).mode & 0o777, 0o600);
		}
	} finally {
		await temporary.dispose();
	}
});

test("separate runs over one snapshot receive independent remote identities", async () => {
	const temporary = await temporaryAgentDir();
	const savedSnapshot = snapshot(1);
	const leftRun = runRecord(savedSnapshot);
	const rightRun = runRecord(savedSnapshot, "10000000-0000-4000-8000-000000000002");
	try {
		const store = new EvaluationRemoteRunStore(temporary.agentDir);
		const left = await store.createIntent(leftRun, savedSnapshot, target);
		const right = await store.createIntent(rightRun, savedSnapshot, target);
		assert.notEqual(left.intent.experimentId, right.intent.experimentId);
		assert.notEqual(left.intent.items[0]?.traceId, right.intent.items[0]?.traceId);
		assert.notEqual(left.intent.items[0]?.experimentItemId, right.intent.items[0]?.experimentItemId);
		assert.deepEqual((await readdir(remoteRunDirectory(temporary.agentDir))).sort(), [
			`${leftRun.runId}.json`,
			`${rightRun.runId}.json`,
		]);
	} finally {
		await temporary.dispose();
	}
});

test("intent binds the target, original deadline, snapshot and ordered item IDs", async () => {
	const temporary = await temporaryAgentDir();
	const savedSnapshot = snapshot();
	const run = runRecord(savedSnapshot);
	try {
		const store = new EvaluationRemoteRunStore(temporary.agentDir);
		const { intent } = await store.createIntent(run, savedSnapshot, target);
		const original = await readFile(intentPath(temporary.agentDir, run.runId), "utf8");
		await assert.rejects(
			store.createIntent(run, savedSnapshot, { ...target, workspace: "other" }),
			/binding|conflict/i,
		);
		await assert.rejects(
			store.createIntent({ ...run, deadlineAt: "2026-12-04T12:11:00.000Z" }, savedSnapshot, target),
			/binding|conflict/i,
		);
		await assert.rejects(
			store.createIntent(run, { ...savedSnapshot, versionHash: "different-version" }, target),
			/binding|conflict/i,
		);
		assert.equal(await readFile(intentPath(temporary.agentDir, run.runId), "utf8"), original);
		assert.equal(intent.deadlineAt, run.deadlineAt);
	} finally {
		await temporary.dispose();
	}
});

test("known experiment DTO identifiers must be UUIDv7 before an intent is stored", async () => {
	for (const invalid of ["project", "version", "dataset item"] as const) {
		const temporary = await temporaryAgentDir();
		const savedSnapshot = snapshot(1);
		const alteredSnapshot: EvaluationDatasetSnapshot = {
			...savedSnapshot,
			...(invalid === "project" ? { projectId: "00000000-0000-4000-8000-000000000001" } : {}),
			...(invalid === "version" ? { versionId: "00000000-0000-4000-8000-000000000002" } : {}),
			...(invalid === "dataset item"
				? {
						itemIds: ["00000000-0000-4000-8000-000000000003"],
						items: [
							{
								id: "00000000-0000-4000-8000-000000000003",
								data: { input: "private input", expected_output: "private gold" },
								validation: { kind: "valid", input: "private input", expectedOutput: "private gold" },
							},
						],
					}
				: {}),
		};
		const run = runRecord(alteredSnapshot);
		try {
			const store = new EvaluationRemoteRunStore(temporary.agentDir);
			await assert.rejects(store.createIntent(run, alteredSnapshot, target), /UUIDv7|identifier/i);
			await assert.rejects(readdir(remoteRunDirectory(temporary.agentDir)), /ENOENT/);
		} finally {
			await temporary.dispose();
		}
	}
});

test("store accepts zero and 200 ordered rows but rejects 201", async () => {
	for (const count of [0, 200]) {
		const temporary = await temporaryAgentDir();
		const savedSnapshot = snapshot(count);
		const run = runRecord(savedSnapshot);
		try {
			const store = new EvaluationRemoteRunStore(temporary.agentDir);
			const { intent } = await store.createIntent(run, savedSnapshot, target);
			assert.equal(intent.items.length, count);
			assert.equal((await store.readIntent(run, savedSnapshot, target))?.items.length, count);
		} finally {
			await temporary.dispose();
		}
	}

	const temporary = await temporaryAgentDir();
	const savedSnapshot = snapshot(201);
	try {
		const store = new EvaluationRemoteRunStore(temporary.agentDir);
		await assert.rejects(store.createIntent(runRecord(savedSnapshot), savedSnapshot, target), /200|limit/i);
		await assert.rejects(readdir(remoteRunDirectory(temporary.agentDir)), /ENOENT/);
	} finally {
		await temporary.dispose();
	}
});

test("corrupt, oversized and unknown-field intent files are rejected without replacement", async () => {
	const temporary = await temporaryAgentDir();
	const savedSnapshot = snapshot(0);
	const run = runRecord(savedSnapshot);
	const store = new EvaluationRemoteRunStore(temporary.agentDir);
	const path = intentPath(temporary.agentDir, run.runId);
	try {
		await mkdir(remoteRunDirectory(temporary.agentDir), { recursive: true, mode: 0o700 });
		for (const raw of ['{"kind":"remote_run_intent"}', Buffer.alloc(256 * 1024 + 1, 0x78)]) {
			await writeFile(path, raw, { mode: 0o600 });
			await assert.rejects(store.readIntent(run, savedSnapshot, target), /invalid|corrupt|size/i);
			await assert.rejects(store.createIntent(run, savedSnapshot, target), /invalid|corrupt|size/i);
			assert.deepEqual(await readFile(path), Buffer.isBuffer(raw) ? raw : Buffer.from(raw));
			await rm(path);
		}

		const { intent } = await store.createIntent(run, savedSnapshot, target);
		const raw = await readFile(path, "utf8");
		const missingDeadline = raw.replace('"deadlineAt":"2026-12-04T12:10:00.000Z"', '"deadlineAt":null');
		assert.notEqual(missingDeadline, raw);
		await writeFile(path, missingDeadline, { mode: 0o600 });
		await assert.rejects(store.readIntent(run, savedSnapshot, target), /invalid|corrupt/i);
		assert.equal(await readFile(path, "utf8"), missingDeadline);
		await writeFile(path, raw, { mode: 0o600 });
		const tampered = `${raw.slice(0, -1)},"unbound":true}`;
		await writeFile(path, tampered, { mode: 0o600 });
		await assert.rejects(store.readIntent(run, savedSnapshot, target), /invalid|corrupt/i);
		assert.equal(await readFile(path, "utf8"), tampered);
		assert.notEqual(intent.experimentId, "");
	} finally {
		await temporary.dispose();
	}
});

test("intent reads reject non-file paths and run IDs cannot escape the remote-run directory", async () => {
	const temporary = await temporaryAgentDir();
	const savedSnapshot = snapshot(0);
	const run = runRecord(savedSnapshot);
	const store = new EvaluationRemoteRunStore(temporary.agentDir);
	try {
		await mkdir(intentPath(temporary.agentDir, run.runId), { recursive: true });
		await assert.rejects(store.readIntent(run, savedSnapshot, target), /invalid|corrupt/i);
		await assert.rejects(
			store.readIntent({ ...run, runId: "../../outside" }, savedSnapshot, target),
			/run ID|binding|invalid/i,
		);
		await assert.rejects(
			store.createIntent({ ...run, runId: "../../outside" }, savedSnapshot, target),
			/run ID|binding|invalid/i,
		);
		assert.equal(
			await readFile(join(temporary.agentDir, "outside.json")).then(
				() => true,
				() => false,
			),
			false,
		);
	} finally {
		await temporary.dispose();
	}
});
