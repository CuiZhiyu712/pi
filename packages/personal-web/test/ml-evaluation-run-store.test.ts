import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type * as fsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { test } from "node:test";
import { evaluateMlPredictions } from "../src/ml/evaluation/metrics.ts";
import { parseMlEvaluationPredictions } from "../src/ml/evaluation/predictions.ts";
import type { MlEvaluationRunRecord } from "../src/ml/evaluation/run-store.ts";
import { MlEvaluationRunError, MlEvaluationRunStore } from "../src/ml/evaluation/run-store.ts";
import type { MlEvaluationProvenance } from "../src/ml/evaluation/types.ts";
import type { MlAnnotationRow, MlAnnotationVersion } from "../src/ml/integration-types.ts";
import type { MlDataset } from "../src/ml/types.ts";

interface FixtureOptions {
	datasetId?: string;
	annotationVersionId?: string;
	classes?: string[];
	provenance?: MlEvaluationProvenance;
}

function fixture(sampleIds = ["s1", "s2", "s3", "s4"], options: FixtureOptions = {}) {
	const classes = options.classes ?? ["N", "P"];
	const gold = ["N", "N", "P", "P"];
	const predicted = ["N", "P", "P", "P"];
	const dataset: MlDataset = {
		manifest: {
			schemaVersion: 1,
			id: options.datasetId ?? "a".repeat(64),
			name: "local fixture",
			source: { format: "json", sha256: "c".repeat(64), bytes: 1 },
			createdAt: "2026-12-07T00:00:00.000Z",
			sampleCount: 4,
			classes,
			splitCounts: { train: 0, validation: 0, test: 4, unassigned: 0 },
		},
		samples: gold.map((_, index) => ({
			sample_id: sampleIds[index] ?? `s${index + 1}`,
			text: "private fixture text",
			split: "test",
		})),
	};
	const annotationVersion: MlAnnotationVersion = {
		id: options.annotationVersionId ?? "b".repeat(64),
		datasetId: dataset.manifest.id,
		projectId: 1,
		createdAt: "2026-12-07T00:00:00.000Z",
		labeledCount: 4,
		unlabeledCount: 0,
		conflictCount: 0,
		rows: gold.map(
			(label, index): MlAnnotationRow => ({
				sampleId: sampleIds[index] ?? `s${index + 1}`,
				taskId: index + 1,
				split: "test",
				status: "consistent",
				resolvedLabel: label,
				annotations: [{ id: index + 1, label, updatedAt: "2026-12-07T00:00:00.000Z" }],
			}),
		),
	};
	const json = JSON.stringify({
		schemaVersion: 1,
		datasetId: dataset.manifest.id,
		annotationVersionId: annotationVersion.id,
		predictions: predicted.map((label, index) => ({
			sample_id: sampleIds[index] ?? `s${index + 1}`,
			split: "test",
			predicted_label: label,
		})),
	});
	const result = evaluateMlPredictions(
		dataset,
		annotationVersion,
		parseMlEvaluationPredictions(json),
		options.provenance ?? { kind: "unknown" },
	);
	const fileSha256 = createHash("sha256").update(json, "utf8").digest("hex");
	return { result, fileSha256 };
}

test("persists and restores one complete local evaluation", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ml-evaluation-store-"));
	try {
		const { result, fileSha256 } = fixture();
		const runId = randomUUID();
		const created = await new MlEvaluationRunStore(directory).createOrRead(runId, fileSha256, result);
		assert.equal(created.kind, "created");
		assert.equal(created.record.runId, runId);
		assert.deepEqual(created.record.result.confusionMatrix, [
			[1, 1],
			[0, 2],
		]);
		assert.equal(created.record.result.accuracy, 0.75);
		assert.ok(Math.abs(created.record.result.macroF1 - 11 / 15) < Number.EPSILON);
		assert.equal(Object.hasOwn(created.record.result.rows[0] ?? {}, "text"), false);
		assert.deepEqual(await new MlEvaluationRunStore(directory).read(runId), created.record);
		assert.equal(created.record.contentHash, expectedContentHash(created.record));
		assert.deepEqual(Object.keys(created.record), [
			"schemaVersion",
			"runId",
			"createdAt",
			"predictionFileSha256",
			"result",
			"contentHash",
		]);
	} finally {
		await removeTemporaryDirectory(directory);
	}
});

test("reuses one run ID only for the same file binding and keeps new IDs distinct", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ml-evaluation-store-"));
	try {
		const { result, fileSha256 } = fixture();
		const store = new MlEvaluationRunStore(directory);
		const runId = randomUUID();
		const created = await store.createOrRead(runId, fileSha256, result);
		const existing = await new MlEvaluationRunStore(directory).createOrRead(runId, fileSha256, result);
		assert.equal(existing.kind, "existing");
		assert.equal(existing.record.createdAt, created.record.createdAt);
		assert.equal(existing.record.contentHash, created.record.contentHash);
		const path = runPath(directory, runId);
		const beforeConflict = await readFile(path, "utf8");
		await assertStatus(store.createOrRead(runId, "d".repeat(64), result), 409);
		assert.equal(await readFile(path, "utf8"), beforeConflict);
		const independent = await store.createOrRead(randomUUID(), fileSha256, result);
		assert.equal(independent.kind, "created");
		assert.notEqual(independent.record.runId, created.record.runId);
		assert.notEqual(independent.record.contentHash, created.record.contentHash);
	} finally {
		await removeTemporaryDirectory(directory);
	}
});

test("rejects changed dataset, annotation, class-order, and provenance bindings", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ml-evaluation-store-"));
	try {
		const original = fixture();
		const store = new MlEvaluationRunStore(directory);
		const changedResults = [
			fixture(undefined, { datasetId: "d".repeat(64) }).result,
			fixture(undefined, { annotationVersionId: "e".repeat(64) }).result,
			fixture(undefined, { classes: ["P", "N"] }).result,
			fixture(undefined, { provenance: { kind: "synthetic" } }).result,
		];
		for (const changedResult of changedResults) {
			const runId = randomUUID();
			const saved = await store.createOrRead(runId, original.fileSha256, original.result);
			await assertStatus(store.createOrRead(runId, original.fileSha256, changedResult), 409);
			assert.deepEqual(await store.read(runId), saved.record);
		}
	} finally {
		await removeTemporaryDirectory(directory);
	}
});

test("two store instances publish one complete winner for a concurrent same-ID retry", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ml-evaluation-store-"));
	try {
		const { result, fileSha256 } = fixture();
		const runId = randomUUID();
		const outcomes = await Promise.all([
			new MlEvaluationRunStore(directory).createOrRead(runId, fileSha256, result),
			new MlEvaluationRunStore(directory).createOrRead(runId, fileSha256, result),
		]);
		assert.deepEqual(outcomes.map((outcome) => outcome.kind).sort(), ["created", "existing"]);
		assert.deepEqual(outcomes[0]?.record, outcomes[1]?.record);
		assert.deepEqual(await new MlEvaluationRunStore(directory).read(runId), outcomes[0]?.record);
		const files = await readdir(join(directory, "ml", "evaluation", "runs"));
		assert.deepEqual(files, [`${runId}.json`]);
	} finally {
		await removeTemporaryDirectory(directory);
	}
});

test("two store instances preserve one winner when concurrent bindings conflict", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ml-evaluation-store-"));
	try {
		const { result, fileSha256 } = fixture();
		const runId = randomUUID();
		const outcomes = await Promise.allSettled([
			new MlEvaluationRunStore(directory).createOrRead(runId, fileSha256, result),
			new MlEvaluationRunStore(directory).createOrRead(runId, "d".repeat(64), result),
		]);
		const created = outcomes.filter(
			(outcome): outcome is PromiseFulfilledResult<Awaited<ReturnType<MlEvaluationRunStore["createOrRead"]>>> =>
				outcome.status === "fulfilled",
		);
		const rejected = outcomes.filter((outcome) => outcome.status === "rejected");
		assert.equal(created.length, 1);
		assert.equal(rejected.length, 1);
		assert.ok(
			rejected[0]?.status === "rejected" &&
				rejected[0].reason instanceof MlEvaluationRunError &&
				rejected[0].reason.status === 409,
		);
		assert.equal(
			(await new MlEvaluationRunStore(directory).read(runId))?.predictionFileSha256,
			created[0]?.value.record.predictionFileSha256,
		);
	} finally {
		await removeTemporaryDirectory(directory);
	}
});

test("preserves nonempty whitespace sample IDs without trimming them", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ml-evaluation-store-"));
	try {
		const { result, fileSha256 } = fixture(["  s1  ", "s2", "s3", "s4"]);
		const runId = randomUUID();
		const saved = await new MlEvaluationRunStore(directory).createOrRead(runId, fileSha256, result);
		assert.equal(saved.record.result.rows[0]?.sample_id, "  s1  ");
		assert.equal((await new MlEvaluationRunStore(directory).read(runId))?.result.rows[0]?.sample_id, "  s1  ");
	} finally {
		await removeTemporaryDirectory(directory);
	}
});

test("validates run IDs and input hashes before touching the run directory", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ml-evaluation-store-"));
	try {
		const { result, fileSha256 } = fixture();
		const store = new MlEvaluationRunStore(directory);
		await assertStatus(store.read("../outside"), 400);
		await assertStatus(store.createOrRead("11111111-1111-1111-8111-111111111111", fileSha256, result), 400);
		await assertStatus(store.createOrRead(randomUUID(), "D".repeat(64), result), 400);
		assert.equal(await store.read(randomUUID()), null);
	} finally {
		await removeTemporaryDirectory(directory);
	}
});

test("rejects nonfiles, malformed JSON, invalid UTF-8, and unknown schema keys", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ml-evaluation-store-"));
	try {
		const store = new MlEvaluationRunStore(directory);
		const directoryId = randomUUID();
		await mkdir(runPath(directory, directoryId), { recursive: true });
		await assertStatus(store.read(directoryId), 500);
		const invalidUtf8Id = randomUUID();
		await writeFile(runPath(directory, invalidUtf8Id), Buffer.from([0xff]));
		await assertStatus(store.read(invalidUtf8Id), 500);
		const invalidJsonId = randomUUID();
		await writeFile(runPath(directory, invalidJsonId), "{");
		await assertStatus(store.read(invalidJsonId), 500);
		const { result, fileSha256 } = fixture();
		const validId = randomUUID();
		await store.createOrRead(validId, fileSha256, result);
		const path = runPath(directory, validId);
		const content = await readFile(path, "utf8");
		await writeFile(
			path,
			rewriteStoredRecord(content, (record) => {
				record.extra = "unknown";
			}),
		);
		await assertStatus(store.read(validId), 500);
		const invalidSchemaId = randomUUID();
		await store.createOrRead(invalidSchemaId, fileSha256, result);
		const invalidSchemaPath = runPath(directory, invalidSchemaId);
		const validSchemaContent = await readFile(invalidSchemaPath, "utf8");
		await writeFile(
			invalidSchemaPath,
			rewriteStoredRecord(validSchemaContent, (record) => {
				record.schemaVersion = 2;
			}),
		);
		await assertStatus(store.read(invalidSchemaId), 500);
		const invalidHashId = randomUUID();
		await store.createOrRead(invalidHashId, fileSha256, result);
		const invalidHashPath = runPath(directory, invalidHashId);
		const validHashContent = await readFile(invalidHashPath, "utf8");
		const invalidHashContent = rewriteStoredRecord(validHashContent, () => {});
		const invalidHashValue: unknown = JSON.parse(invalidHashContent);
		recordValue(invalidHashValue).contentHash = "0".repeat(64);
		await writeFile(invalidHashPath, JSON.stringify(invalidHashValue));
		await assertStatus(store.read(invalidHashId), 500);
		const blockedPath = join(directory, "not-a-directory");
		await writeFile(blockedPath, "file");
		const blockedStore = new MlEvaluationRunStore(blockedPath);
		await assertStatus(blockedStore.read(randomUUID()), 500);
		await assertStatus(blockedStore.createOrRead(randomUUID(), fileSha256, result), 500);
	} finally {
		await removeTemporaryDirectory(directory);
	}
});

test("rejects an altered confusion matrix even when the outer content hash is recomputed", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ml-evaluation-store-"));
	try {
		const { result, fileSha256 } = fixture();
		const store = new MlEvaluationRunStore(directory);
		const runId = randomUUID();
		await store.createOrRead(runId, fileSha256, result);
		const path = runPath(directory, runId);
		const content = await readFile(path, "utf8");
		await writeFile(
			path,
			rewriteStoredRecord(content, (record) => {
				const storedResult = recordValue(record.result);
				const matrix = unknownArray(storedResult.confusionMatrix);
				const firstRow = unknownArray(matrix[0]);
				firstRow[0] = 99;
			}),
		);
		await assertStatus(store.read(runId), 500);
	} finally {
		await removeTemporaryDirectory(directory);
	}
});

test("rejects an invalid Unicode row ID at the disk trust boundary", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ml-evaluation-store-"));
	try {
		const { result, fileSha256 } = fixture();
		const store = new MlEvaluationRunStore(directory);
		const runId = randomUUID();
		await store.createOrRead(runId, fileSha256, result);
		const path = runPath(directory, runId);
		const content = await readFile(path, "utf8");
		await writeFile(
			path,
			rewriteStoredRecord(content, (record) => {
				const storedResult = recordValue(record.result);
				const rows = unknownArray(storedResult.rows);
				const firstRow = recordValue(rows[0]);
				firstRow.sample_id = "\ud800";
			}),
		);
		await assertStatus(store.read(runId), 500);
	} finally {
		await removeTemporaryDirectory(directory);
	}
});

test("rejects actual oversized file bytes and an oversized typed result before publishing", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ml-evaluation-store-"));
	try {
		const store = new MlEvaluationRunStore(directory);
		const oversizedId = randomUUID();
		await mkdir(join(directory, "ml", "evaluation", "runs"), { recursive: true });
		await writeFile(runPath(directory, oversizedId), Buffer.alloc(2 * 1024 * 1024 + 1));
		await assertStatus(store.read(oversizedId), 500);
		const { result, fileSha256 } = fixture();
		result.rows[0]!.sample_id = "x".repeat(1024 * 1024);
		await assertStatus(store.createOrRead(randomUUID(), fileSha256, result), 413);
		assert.deepEqual((await readdir(join(directory, "ml", "evaluation", "runs"))).sort(), [`${oversizedId}.json`]);
	} finally {
		await removeTemporaryDirectory(directory);
	}
});

test("stores the inclusive 100-class and 2,000-row evaluator bounds", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ml-evaluation-store-"));
	try {
		const classes = Array.from({ length: 100 }, (_, index) => `c${index}`);
		const count = 2000;
		const dataset: MlDataset = {
			manifest: {
				schemaVersion: 1,
				id: "a".repeat(64),
				name: "boundary fixture",
				source: { format: "json", sha256: "c".repeat(64), bytes: 1 },
				createdAt: "2026-12-07T00:00:00.000Z",
				sampleCount: count,
				classes,
				splitCounts: { train: 0, validation: 0, test: count, unassigned: 0 },
			},
			samples: Array.from({ length: count }, (_, index) => ({ sample_id: `s${index}`, text: "x", split: "test" })),
		};
		const annotationVersion: MlAnnotationVersion = {
			id: "b".repeat(64),
			datasetId: dataset.manifest.id,
			projectId: 1,
			createdAt: "2026-12-07T00:00:00.000Z",
			labeledCount: count,
			unlabeledCount: 0,
			conflictCount: 0,
			rows: dataset.samples.map(
				(sample, index): MlAnnotationRow => ({
					sampleId: sample.sample_id,
					taskId: index + 1,
					split: "test",
					status: "consistent",
					resolvedLabel: "c0",
					annotations: [{ id: index + 1, label: "c0", updatedAt: "2026-12-07T00:00:00.000Z" }],
				}),
			),
		};
		const json = JSON.stringify({
			schemaVersion: 1,
			datasetId: dataset.manifest.id,
			annotationVersionId: annotationVersion.id,
			predictions: dataset.samples.map((sample) => ({
				sample_id: sample.sample_id,
				split: "test",
				predicted_label: "c0",
			})),
		});
		const result = evaluateMlPredictions(dataset, annotationVersion, parseMlEvaluationPredictions(json), {
			kind: "unknown",
		});
		const fileSha256 = createHash("sha256").update(json, "utf8").digest("hex");
		const runId = randomUUID();
		const stored = await new MlEvaluationRunStore(directory).createOrRead(runId, fileSha256, result);
		assert.equal(stored.record.result.testCount, 2000);
		assert.equal(stored.record.result.classes.length, 100);
		assert.equal((await new MlEvaluationRunStore(directory).read(runId))?.result.rows.length, 2000);
	} finally {
		await removeTemporaryDirectory(directory);
	}
});

test("does not recreate an EEXIST winner that disappears or becomes corrupt", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "ml-evaluation-store-"));
	const mutableFsPromises = createRequire(import.meta.url)("node:fs/promises") as { link: typeof fsPromises.link };
	const originalLink = mutableFsPromises.link;
	let tamperWinner: (path: Parameters<typeof fsPromises.rm>[0]) => Promise<void> = async (path) => {
		await rm(path, { force: true });
	};
	let nativeEexistWitnesses = 0;
	try {
		const interceptLink = async (
			temporary: Parameters<typeof fsPromises.link>[0],
			destination: Parameters<typeof fsPromises.link>[1],
		): Promise<void> => {
			try {
				await originalLink(temporary, destination);
			} catch (error) {
				if (!isNodeError(error, "EEXIST")) throw error;
				nativeEexistWitnesses++;
				await tamperWinner(destination);
				throw error;
			}
		};
		t.mock.method(mutableFsPromises, "link", interceptLink);
		syncBuiltinESMExports();
		const { result, fileSha256 } = fixture();
		const store = new MlEvaluationRunStore(directory);
		const missingWinnerId = randomUUID();
		await store.createOrRead(missingWinnerId, fileSha256, result);
		await assertStatus(store.createOrRead(missingWinnerId, fileSha256, result), 500);
		tamperWinner = async (path) => writeFile(path, "{");
		const corruptWinnerId = randomUUID();
		await store.createOrRead(corruptWinnerId, fileSha256, result);
		await assertStatus(store.createOrRead(corruptWinnerId, fileSha256, result), 500);
		assert.equal(nativeEexistWitnesses, 2);
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
		await removeTemporaryDirectory(directory);
	}
});

function runPath(directory: string, runId: string): string {
	return join(directory, "ml", "evaluation", "runs", `${runId}.json`);
}

async function assertStatus(operation: Promise<unknown>, status: number): Promise<void> {
	await assert.rejects(
		operation,
		(error: unknown) => error instanceof MlEvaluationRunError && error.status === status,
	);
}

function expectedContentHash(record: MlEvaluationRunRecord): string {
	const payload = {
		schemaVersion: record.schemaVersion,
		runId: record.runId,
		createdAt: record.createdAt,
		predictionFileSha256: record.predictionFileSha256,
		result: record.result,
	};
	return createHash("sha256")
		.update(JSON.stringify(["personal-agent:ml-evaluation-run", 1, payload]), "utf8")
		.digest("hex");
}

function rewriteStoredRecord(content: string, mutate: (record: Record<string, unknown>) => void): string {
	const value: unknown = JSON.parse(content);
	const record = recordValue(value);
	mutate(record);
	const payload = {
		schemaVersion: record.schemaVersion,
		runId: record.runId,
		createdAt: record.createdAt,
		predictionFileSha256: record.predictionFileSha256,
		result: record.result,
	};
	record.contentHash = createHash("sha256")
		.update(JSON.stringify(["personal-agent:ml-evaluation-run", 1, payload]), "utf8")
		.digest("hex");
	return JSON.stringify(record);
}

function removeTemporaryDirectory(directory: string): Promise<void> {
	assert.ok(resolve(directory).startsWith(`${resolve(tmpdir())}${sep}`));
	return rm(directory, { recursive: true, force: true });
}

function recordValue(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object");
	return value as Record<string, unknown>;
}

function unknownArray(value: unknown): unknown[] {
	if (!Array.isArray(value)) throw new Error("Expected an array");
	return value;
}

function isNodeError(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}
