import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EvaluationTaskSetPublicationStore } from "../src/evaluation/publication-store.ts";
import { EvaluationSnapshotStore } from "../src/evaluation/snapshot-store.ts";
import { EvaluationTaskSetStore } from "../src/evaluation/task-set.ts";
import type { EvaluationTarget } from "../src/evaluation/types.ts";

const target: EvaluationTarget = { url: "http://127.0.0.1:43821", workspace: "publication-test" };
const project = { id: "019a1234-5678-7000-8000-000000000001", name: "evaluation-project" };

async function temporaryAgentDir(): Promise<{ agentDir: string; dispose: () => Promise<void> }> {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-publication-store-"));
	return { agentDir, dispose: () => rm(agentDir, { recursive: true, force: true }) };
}

function publicationDirectory(agentDir: string): string {
	return join(agentDir, "platforms", "opik", "evaluations", "publications");
}

test("racing stores keep one immutable intent and its sample-order UUIDv7 mapping", async () => {
	const temporary = await temporaryAgentDir();
	try {
		const taskSet = await new EvaluationTaskSetStore(temporary.agentDir).create({
			schemaVersion: 1,
			name: "private local task-set name",
			samples: [
				{ sampleId: "private-sample-a", input: "first question", expectedOutput: "first gold" },
				{ sampleId: "private-sample-b", input: "second question", expectedOutput: "second gold" },
			],
		});
		const [left, right] = await Promise.all([
			new EvaluationTaskSetPublicationStore(temporary.agentDir).createIntent(taskSet, target, project),
			new EvaluationTaskSetPublicationStore(temporary.agentDir).createIntent(taskSet, target, project),
		]);
		assert.deepEqual([left.kind, right.kind].sort(), ["created", "existing"]);
		assert.deepEqual(left.intent, right.intent);
		assert.equal(left.intent.taskSetId, taskSet.taskSetId);
		assert.equal(left.intent.contentHash, taskSet.contentHash);
		assert.equal(left.intent.rowIds.length, taskSet.samples.length);
		assert.ok(
			left.intent.rowIds.every((id) =>
				/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id),
			),
		);
		assert.equal(new Set(left.intent.rowIds).size, taskSet.samples.length);
		assert.deepEqual(
			await new EvaluationTaskSetPublicationStore(temporary.agentDir).readIntent(taskSet),
			left.intent,
		);
		const raw = await readFile(
			join(publicationDirectory(temporary.agentDir), `${taskSet.taskSetId}.intent.json`),
			"utf8",
		);
		if (process.platform !== "win32") {
			assert.equal((await stat(publicationDirectory(temporary.agentDir))).mode & 0o777, 0o700);
			assert.equal(
				(await stat(join(publicationDirectory(temporary.agentDir), `${taskSet.taskSetId}.intent.json`))).mode &
					0o777,
				0o600,
			);
		}
		assert.equal(raw.includes("private-sample-a"), false);
		assert.equal(raw.includes("first gold"), false);
		assert.equal(raw.includes("private local task-set name"), false);
		assert.deepEqual((await readdir(publicationDirectory(temporary.agentDir))).sort(), [
			`${taskSet.taskSetId}.intent.json`,
		]);
	} finally {
		await temporary.dispose();
	}
});

test("a fresh store reads a receipt only after the snapshot has been published", async () => {
	const temporary = await temporaryAgentDir();
	try {
		const taskSet = await new EvaluationTaskSetStore(temporary.agentDir).create({
			schemaVersion: 1,
			name: "manual",
			samples: [{ sampleId: "local-a", input: "question", expectedOutput: "answer" }],
		});
		const publicationStore = new EvaluationTaskSetPublicationStore(temporary.agentDir);
		const { intent } = await publicationStore.createIntent(taskSet, target, project);
		const rowId = intent.rowIds[0];
		assert.ok(rowId);
		const snapshot = await new EvaluationSnapshotStore(join(temporary.agentDir, "snapshots")).publish({
			schemaVersion: 1,
			target,
			datasetId: intent.datasetId,
			datasetName: intent.datasetName,
			projectId: intent.projectId,
			projectName: intent.projectName,
			versionId: "019a1234-5678-7000-8000-000000000002",
			versionHash: "publication-version-hash",
			itemsTotal: 1,
			itemIds: [rowId],
			items: [
				{
					id: rowId,
					data: { input: "question", expected_output: "answer" },
					validation: { kind: "valid", input: "question", expectedOutput: "answer" },
				},
			],
		});
		const written = await publicationStore.createReceipt(intent, snapshot);
		const restarted = new EvaluationTaskSetPublicationStore(temporary.agentDir);
		const read = await restarted.readReceipt(taskSet);
		assert.deepEqual(read, written);
		assert.equal(read?.kind, "receipt");
		assert.equal(read?.versionId, snapshot.versionId);
		assert.equal(read?.versionHash, snapshot.versionHash);
		assert.equal(read?.snapshotId, snapshot.snapshotId);
		assert.equal(read?.snapshotContentHash, snapshot.contentHash);
		assert.deepEqual(read?.rowIds, intent.rowIds);
	} finally {
		await temporary.dispose();
	}
});

test("concurrent receipt writers preserve one immutable completion record", async () => {
	const temporary = await temporaryAgentDir();
	try {
		const taskSet = await new EvaluationTaskSetStore(temporary.agentDir).create({
			schemaVersion: 1,
			name: "manual",
			samples: [{ sampleId: "local-a", input: "question", expectedOutput: "answer" }],
		});
		const store = new EvaluationTaskSetPublicationStore(temporary.agentDir);
		const { intent } = await store.createIntent(taskSet, target, project);
		const rowId = intent.rowIds[0];
		assert.ok(rowId);
		const snapshot = await new EvaluationSnapshotStore(join(temporary.agentDir, "snapshots")).publish({
			schemaVersion: 1,
			target,
			datasetId: intent.datasetId,
			datasetName: intent.datasetName,
			projectId: intent.projectId,
			projectName: intent.projectName,
			versionId: "019a1234-5678-7000-8000-000000000002",
			versionHash: "publication-version-hash",
			itemsTotal: 1,
			itemIds: [rowId],
			items: [
				{
					id: rowId,
					data: { input: "question", expected_output: "answer" },
					validation: { kind: "valid", input: "question", expectedOutput: "answer" },
				},
			],
		});
		const [left, right] = await Promise.all([
			store.createReceipt(intent, snapshot),
			store.createReceipt(intent, snapshot),
		]);
		assert.deepEqual(left, right);
		assert.deepEqual(await store.readReceipt(taskSet), left);
		assert.deepEqual((await readdir(publicationDirectory(temporary.agentDir))).sort(), [
			`${taskSet.taskSetId}.intent.json`,
			`${taskSet.taskSetId}.receipt.json`,
		]);
	} finally {
		await temporary.dispose();
	}
});

test("an orphaned receipt and a receipt with unknown fields are rejected unchanged", async () => {
	const temporary = await temporaryAgentDir();
	try {
		const taskSet = await new EvaluationTaskSetStore(temporary.agentDir).create({
			schemaVersion: 1,
			name: "manual",
			samples: [{ sampleId: "local-a", input: "question", expectedOutput: "answer" }],
		});
		const store = new EvaluationTaskSetPublicationStore(temporary.agentDir);
		const { intent } = await store.createIntent(taskSet, target, project);
		const rowId = intent.rowIds[0];
		assert.ok(rowId);
		const snapshot = await new EvaluationSnapshotStore(join(temporary.agentDir, "snapshots")).publish({
			schemaVersion: 1,
			target,
			datasetId: intent.datasetId,
			datasetName: intent.datasetName,
			projectId: intent.projectId,
			projectName: intent.projectName,
			versionId: "019a1234-5678-7000-8000-000000000002",
			versionHash: "publication-version-hash",
			itemsTotal: 1,
			itemIds: [rowId],
			items: [
				{
					id: rowId,
					data: { input: "question", expected_output: "answer" },
					validation: { kind: "valid", input: "question", expectedOutput: "answer" },
				},
			],
		});
		await store.createReceipt(intent, snapshot);
		const directory = publicationDirectory(temporary.agentDir);
		const receiptPath = join(directory, `${taskSet.taskSetId}.receipt.json`);
		const intentPath = join(directory, `${taskSet.taskSetId}.intent.json`);
		const original = await readFile(receiptPath, "utf8");
		await rm(intentPath);
		await assert.rejects(store.readReceipt(taskSet), /orphan/i);
		await writeFile(intentPath, JSON.stringify(intent), { mode: 0o600 });
		const tampered = `${original.slice(0, -1)},"unbound":true}`;
		await writeFile(receiptPath, tampered, { mode: 0o600 });
		await assert.rejects(store.readReceipt(taskSet), /invalid|corrupt/i);
		assert.equal(await readFile(receiptPath, "utf8"), tampered);
	} finally {
		await temporary.dispose();
	}
});

test("an intent cannot be rebound to another target or project", async () => {
	const temporary = await temporaryAgentDir();
	try {
		const taskSet = await new EvaluationTaskSetStore(temporary.agentDir).create({
			schemaVersion: 1,
			name: "manual",
			samples: [{ sampleId: "local-a", input: "question", expectedOutput: "answer" }],
		});
		const store = new EvaluationTaskSetPublicationStore(temporary.agentDir);
		const { intent } = await store.createIntent(taskSet, target, project);
		await assert.rejects(
			store.createIntent(taskSet, { ...target, workspace: "other-workspace" }, project),
			/conflict|binding/i,
		);
		await assert.rejects(
			store.createIntent(taskSet, target, { ...project, name: "other-project" }),
			/conflict|binding/i,
		);
		assert.deepEqual(await store.readIntent(taskSet), intent);
	} finally {
		await temporary.dispose();
	}
});

test("malformed and oversized publication records are rejected without replacement", async () => {
	const temporary = await temporaryAgentDir();
	try {
		const taskSet = await new EvaluationTaskSetStore(temporary.agentDir).create({
			schemaVersion: 1,
			name: "manual",
			samples: [{ sampleId: "local-a", input: "question", expectedOutput: "answer" }],
		});
		const store = new EvaluationTaskSetPublicationStore(temporary.agentDir);
		const directory = publicationDirectory(temporary.agentDir);
		await mkdir(directory, { recursive: true, mode: 0o700 });
		const path = join(directory, `${taskSet.taskSetId}.intent.json`);
		for (const raw of ['{"schemaVersion":1}', Buffer.alloc(256 * 1024 + 1, 0x78)]) {
			await writeFile(path, raw, { mode: 0o600 });
			await assert.rejects(store.readIntent(taskSet), /invalid|corrupt|size/i);
			await assert.rejects(store.createIntent(taskSet, target, project), /invalid|corrupt|size/i);
			assert.deepEqual(await readFile(path), Buffer.isBuffer(raw) ? raw : Buffer.from(raw));
			await rm(path);
		}
	} finally {
		await temporary.dispose();
	}
});

test("publication reads reject a non-file record path and task-set path traversal", async () => {
	const temporary = await temporaryAgentDir();
	try {
		const taskSet = await new EvaluationTaskSetStore(temporary.agentDir).create({
			schemaVersion: 1,
			name: "manual",
			samples: [{ sampleId: "local-a", input: "question", expectedOutput: "answer" }],
		});
		const store = new EvaluationTaskSetPublicationStore(temporary.agentDir);
		const path = join(publicationDirectory(temporary.agentDir), `${taskSet.taskSetId}.intent.json`);
		await mkdir(path, { recursive: true });
		await assert.rejects(store.readIntent(taskSet), /invalid|corrupt/i);
		const escaped = { ...taskSet, taskSetId: "../outside", contentHash: "../outside" };
		await assert.rejects(store.readIntent(escaped), /binding|invalid/i);
		assert.deepEqual((await readdir(join(temporary.agentDir, "platforms", "opik", "evaluations"))).sort(), [
			"publications",
			"task-sets",
		]);
	} finally {
		await temporary.dispose();
	}
});
