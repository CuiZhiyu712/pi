import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type * as fsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { type TestContext, test } from "node:test";
import { MlflowPublicationStore, MlflowPublicationStoreError } from "../src/ml/evaluation/mlflow-publication-store.ts";
import { type MlEvaluationRunRecord, MlEvaluationRunStore } from "../src/ml/evaluation/run-store.ts";
import type { MlEvaluationResult } from "../src/ml/evaluation/types.ts";

const datasetId = "a".repeat(64);
const annotationVersionId = "b".repeat(64);

test("creates an intent bound to the stored evaluation winner", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-publication-store-"));
	try {
		const { evaluationId, record } = await seedEvaluation(agentDir);
		const store = new MlflowPublicationStore(agentDir);
		const published = await store.createIntent(evaluationId, "http://127.0.0.1:5000");

		assert.equal(published.kind, "created");
		assert.equal(published.intent.evaluationId, evaluationId);
		assert.equal(published.intent.localRunContentHash, record.contentHash);
		assert.equal(published.intent.startTime, Date.parse(record.createdAt));
		assert.equal(published.intent.runName, `personal-agent-eval-${evaluationId}`);
		assert.equal(
			published.intent.intentHash,
			sha256(
				JSON.stringify([
					"personal-agent:mlflow-publication-intent",
					1,
					evaluationId,
					record.contentHash,
					"http://127.0.0.1:5000",
					"personal-agent-ml-evaluation-v1",
					`personal-agent-eval-${evaluationId}`,
					Date.parse(record.createdAt),
				]),
			),
		);
		assert.deepEqual(await new MlflowPublicationStore(agentDir).readIntent(evaluationId), published.intent);
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("reuses one intent only for its original source and origin binding", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-publication-store-"));
	try {
		const { evaluationId } = await seedEvaluation(agentDir);
		const store = new MlflowPublicationStore(agentDir);
		const created = await store.createIntent(evaluationId, "http://127.0.0.1:5000");
		const existing = await new MlflowPublicationStore(agentDir).createIntent(evaluationId, "http://127.0.0.1:5000");
		assert.equal(existing.kind, "existing");
		assert.deepEqual(existing.intent, created.intent);
		const path = intentPath(agentDir, evaluationId);
		const beforeConflict = await readFile(path, "utf8");
		await assertStoreStatus(store.createIntent(evaluationId, "http://localhost:5000"), 409);
		assert.equal(await readFile(path, "utf8"), beforeConflict);
		const updatedRecord = await rewriteEvaluationCreatedAt(agentDir, evaluationId, "2026-12-07T00:00:00.000Z");
		assert.notEqual(updatedRecord.contentHash, created.intent.localRunContentHash);
		await assertStoreStatus(store.readIntent(evaluationId), 409);
		await assertStoreStatus(store.createIntent(evaluationId, "http://127.0.0.1:5000"), 409);

		const independent = await seedEvaluation(agentDir);
		const separate = await store.createIntent(independent.evaluationId, "http://127.0.0.1:5000");
		assert.equal(separate.kind, "created");
		assert.notEqual(separate.intent.evaluationId, created.intent.evaluationId);
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("rejects missing sources and invalid IDs or origins before creating publication storage", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-publication-store-"));
	try {
		const missingId = randomUUID();
		const store = new MlflowPublicationStore(agentDir);
		await assertStoreStatus(store.createIntent(missingId, "http://127.0.0.1:5000"), 404);
		const seeded = await seedEvaluation(agentDir);
		await assertStoreStatus(store.createIntent("../outside", "http://127.0.0.1:5000"), 400);
		const invalidOrigins = [
			"http://127.0.0.1:80",
			"http://localhost:08080",
			"http://localhost:65536",
			"http://LOCALHOST:5000",
			"http://localhost/",
			"http://localhost/path",
			"http://localhost?query",
			"http://localhost#fragment",
			"http://user@localhost:5000",
			"https://localhost:5000",
			"http://localhost:5000\\path",
			" http://localhost:5000",
		];
		for (const origin of invalidOrigins)
			await assertStoreStatus(store.createIntent(seeded.evaluationId, origin), 400);
		assert.equal(await pathExists(join(agentDir, "ml", "evaluation", "mlflow-publications")), false);
		for (const [id, origin] of [
			[randomUUID(), "http://127.0.0.1"],
			[randomUUID(), "http://localhost:1"],
			[randomUUID(), "http://localhost:65535"],
		] as const) {
			await seedEvaluation(agentDir, id);
			assert.equal((await store.createIntent(id, origin)).kind, "created");
		}
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("accepts epoch zero and rejects a legal pre-epoch source time as storage corruption", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-publication-store-"));
	try {
		const epoch = await seedEvaluation(agentDir);
		await rewriteEvaluationCreatedAt(agentDir, epoch.evaluationId, "1970-01-01T00:00:00.000Z");
		const store = new MlflowPublicationStore(agentDir);
		assert.equal((await store.createIntent(epoch.evaluationId, "http://127.0.0.1")).intent.startTime, 0);

		const preEpoch = await seedEvaluation(agentDir);
		await rewriteEvaluationCreatedAt(agentDir, preEpoch.evaluationId, "1969-12-31T23:59:59.999Z");
		await assertStoreStatus(store.createIntent(preEpoch.evaluationId, "http://127.0.0.1"), 500);
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("shares experiment claims by canonical origin and links one immutable remote ID", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-publication-store-"));
	try {
		const first = await seedEvaluation(agentDir);
		const second = await seedEvaluation(agentDir);
		const otherOrigin = await seedEvaluation(agentDir);
		const noClaim = await seedEvaluation(agentDir);
		const store = new MlflowPublicationStore(agentDir);
		await store.createIntent(first.evaluationId, "http://127.0.0.1:5000");
		await store.createIntent(second.evaluationId, "http://127.0.0.1:5000");
		await store.createIntent(otherOrigin.evaluationId, "http://localhost:5000");
		await store.createIntent(noClaim.evaluationId, "http://localhost:6000");

		assert.deepEqual(await store.readExperiment(first.evaluationId), { kind: "missing" });
		const firstClaim = await store.claimExperiment(first.evaluationId);
		assert.equal(firstClaim.kind, "first_claim");
		if (firstClaim.kind !== "first_claim") throw new Error("Expected the first experiment claim");
		assert.equal(firstClaim.operationId, expectedExperimentOperationId("http://127.0.0.1:5000"));
		const experimentClaim = recordValue(
			JSON.parse(await readFile(experimentClaimPath(agentDir, firstClaim.operationId), "utf8")),
		);
		const experimentDescriptor = recordValue(experimentClaim.descriptor);
		assert.deepEqual(
			Object.keys(experimentDescriptor).sort(),
			["experimentName", "kind", "origin", "payloadHash"].sort(),
		);
		assert.equal(experimentDescriptor.origin, "http://127.0.0.1:5000");
		assert.equal(
			experimentDescriptor.payloadHash,
			sha256(
				JSON.stringify([
					"personal-agent:mlflow-experiment-create",
					1,
					"personal-agent-ml-evaluation-v1",
					"classification_evaluation",
					"1",
				]),
			),
		);
		assert.deepEqual(await store.readExperiment(first.evaluationId), {
			kind: "outcome_unknown",
			operationId: firstClaim.operationId,
		});
		const sharedClaim = await new MlflowPublicationStore(agentDir).claimExperiment(second.evaluationId);
		assert.deepEqual(sharedClaim, {
			kind: "existing",
			state: { kind: "outcome_unknown", operationId: firstClaim.operationId },
		});
		await assertStoreStatus(store.linkExperiment(noClaim.evaluationId, "experiment-1"), 409);

		const linked = await store.linkExperiment(first.evaluationId, "experiment-1");
		assert.deepEqual(linked, {
			kind: "linked",
			operationId: firstClaim.operationId,
			experimentId: "experiment-1",
		});
		assert.deepEqual(await new MlflowPublicationStore(agentDir).readExperiment(second.evaluationId), linked);
		assert.deepEqual(await store.linkExperiment(second.evaluationId, "experiment-1"), linked);
		assert.deepEqual(await store.claimExperiment(second.evaluationId), { kind: "existing", state: linked });
		await assertStoreStatus(store.linkExperiment(second.evaluationId, "experiment-2"), 409);

		const separateClaim = await store.claimExperiment(otherOrigin.evaluationId);
		assert.equal(separateClaim.kind, "first_claim");
		if (separateClaim.kind !== "first_claim") throw new Error("Expected a different-origin claim");
		assert.notEqual(separateClaim.operationId, firstClaim.operationId);
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("requires a linked parent experiment before claiming and linking one run", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-publication-store-"));
	try {
		const first = await seedEvaluation(agentDir);
		const second = await seedEvaluation(agentDir);
		const store = new MlflowPublicationStore(agentDir);
		const firstIntent = await store.createIntent(first.evaluationId, "http://127.0.0.1:5000");
		await store.createIntent(second.evaluationId, "http://127.0.0.1:5000");
		assert.deepEqual(await store.readRun(first.evaluationId), { kind: "missing" });
		await store.claimExperiment(first.evaluationId);
		await assertStoreStatus(store.claimRun(first.evaluationId), 409);
		await assertStoreStatus(store.linkRun(first.evaluationId, "run-1"), 409);
		assert.equal(await pathExists(runClaimPath(agentDir, first.evaluationId)), false);

		await store.linkExperiment(first.evaluationId, "experiment-1");
		assert.deepEqual(await store.readRun(first.evaluationId), { kind: "missing" });
		const firstClaim = await store.claimRun(first.evaluationId);
		assert.deepEqual(firstClaim, {
			kind: "first_claim",
			operationId: expectedRunOperationId(first.evaluationId),
			experimentId: "experiment-1",
		});
		const runClaim = recordValue(JSON.parse(await readFile(runClaimPath(agentDir, first.evaluationId), "utf8")));
		const runDescriptor = recordValue(runClaim.descriptor);
		assert.deepEqual(
			Object.keys(runDescriptor).sort(),
			["evaluationId", "experimentId", "experimentOperationId", "intentHash", "kind", "payloadHash"].sort(),
		);
		assert.equal(runDescriptor.intentHash, firstIntent.intent.intentHash);
		assert.equal(runDescriptor.experimentOperationId, expectedExperimentOperationId("http://127.0.0.1:5000"));
		assert.equal(
			runDescriptor.payloadHash,
			sha256(
				JSON.stringify([
					"personal-agent:mlflow-run-create",
					1,
					"experiment-1",
					firstIntent.intent.runName,
					firstIntent.intent.startTime,
					first.evaluationId,
					first.record.contentHash,
					"classification_evaluation",
					"1",
				]),
			),
		);
		assert.deepEqual(await store.readRun(first.evaluationId), {
			kind: "outcome_unknown",
			operationId: firstClaim.operationId,
			experimentId: "experiment-1",
		});
		assert.deepEqual(await new MlflowPublicationStore(agentDir).claimRun(first.evaluationId), {
			kind: "existing",
			state: {
				kind: "outcome_unknown",
				operationId: firstClaim.operationId,
				experimentId: "experiment-1",
			},
		});
		await assertStoreStatus(store.linkRun(second.evaluationId, "run-2"), 409);
		const linked = await store.linkRun(first.evaluationId, "run-1");
		assert.deepEqual(linked, {
			kind: "linked",
			operationId: firstClaim.operationId,
			experimentId: "experiment-1",
			remoteRunId: "run-1",
		});
		assert.deepEqual(await new MlflowPublicationStore(agentDir).readRun(first.evaluationId), linked);
		assert.deepEqual(await store.linkRun(first.evaluationId, "run-1"), linked);
		assert.deepEqual(await store.claimRun(first.evaluationId), { kind: "existing", state: linked });
		await assertStoreStatus(store.linkRun(first.evaluationId, "run-2"), 409);
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("checks every evaluation ID before creating publication storage", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-publication-store-"));
	try {
		const store = new MlflowPublicationStore(agentDir);
		const invalidId = "../outside";
		await assertStoreStatus(store.createIntent(invalidId, "http://localhost"), 400);
		await assertStoreStatus(store.readIntent(invalidId), 400);
		await assertStoreStatus(store.claimExperiment(invalidId), 400);
		await assertStoreStatus(store.readExperiment(invalidId), 400);
		await assertStoreStatus(store.linkExperiment(invalidId, "experiment-1"), 400);
		await assertStoreStatus(store.claimRun(invalidId), 400);
		await assertStoreStatus(store.readRun(invalidId), 400);
		await assertStoreStatus(store.linkRun(invalidId, "run-1"), 400);
		assert.equal(await pathExists(join(agentDir, "ml")), false);
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("enforces MLflow experiment and run remote ID length boundaries", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-publication-store-"));
	try {
		const seeded = await seedEvaluation(agentDir);
		const store = new MlflowPublicationStore(agentDir);
		await store.createIntent(seeded.evaluationId, "http://127.0.0.1");
		await assertStoreStatus(store.linkExperiment(seeded.evaluationId, "e"), 409);
		await store.claimExperiment(seeded.evaluationId);
		const experimentId = `e${"x".repeat(63)}`;
		await store.linkExperiment(seeded.evaluationId, experimentId);
		await store.claimRun(seeded.evaluationId);
		await assertStoreStatus(store.linkRun(seeded.evaluationId, `${"x".repeat(129)}`), 400);
		const remoteRunId = `r${"x".repeat(127)}`;
		assert.equal((await store.linkRun(seeded.evaluationId, remoteRunId)).remoteRunId, remoteRunId);
		await assertStoreStatus(store.linkRun(seeded.evaluationId, "-invalid"), 400);
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("two store instances compete for one experiment claim with native EEXIST", async (t) => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-publication-store-"));
	try {
		const first = await seedEvaluation(agentDir);
		const second = await seedEvaluation(agentDir);
		const origin = "http://127.0.0.1:5000";
		const firstStore = new MlflowPublicationStore(agentDir);
		const secondStore = new MlflowPublicationStore(agentDir);
		await firstStore.createIntent(first.evaluationId, origin);
		await firstStore.createIntent(second.evaluationId, origin);
		const operationId = expectedExperimentOperationId(origin);
		const race = await runConcurrentNativeEexist(t, experimentClaimPath(agentDir, operationId), [
			() => firstStore.claimExperiment(first.evaluationId),
			() => secondStore.claimExperiment(second.evaluationId),
		]);
		assert.equal(race.linkAttempts, 2);
		assert.equal(race.bothReachedLink, true);
		assert.equal(race.nativeEexistWitnesses, 1);
		const outcomes = race.outcomes.map((outcome) => {
			assert.equal(outcome.status, "fulfilled");
			return outcome.value;
		});
		assert.deepEqual(outcomes.map((outcome) => outcome.kind).sort(), ["existing", "first_claim"]);
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("two store instances compete for one run claim with native EEXIST", async (t) => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-publication-store-"));
	try {
		const seeded = await seedEvaluation(agentDir);
		const store = new MlflowPublicationStore(agentDir);
		await store.createIntent(seeded.evaluationId, "http://127.0.0.1:5000");
		await store.claimExperiment(seeded.evaluationId);
		await store.linkExperiment(seeded.evaluationId, "experiment-1");
		const operationId = expectedRunOperationId(seeded.evaluationId);
		const race = await runConcurrentNativeEexist(t, runClaimPath(agentDir, seeded.evaluationId), [
			() => new MlflowPublicationStore(agentDir).claimRun(seeded.evaluationId),
			() => new MlflowPublicationStore(agentDir).claimRun(seeded.evaluationId),
		]);
		assert.equal(race.linkAttempts, 2);
		assert.equal(race.bothReachedLink, true);
		assert.equal(race.nativeEexistWitnesses, 1);
		const outcomes = race.outcomes.map((outcome) => {
			assert.equal(outcome.status, "fulfilled");
			return outcome.value;
		});
		assert.deepEqual(outcomes.map((outcome) => outcome.kind).sort(), ["existing", "first_claim"]);
		assert.equal(
			outcomes.every((outcome) =>
				outcome.kind === "first_claim"
					? outcome.operationId === operationId
					: outcome.state.operationId === operationId,
			),
			true,
		);
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("distinguishes missing intents from nonfiles and invalid directory chains", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-publication-store-"));
	try {
		const seeded = await seedEvaluation(agentDir);
		const store = new MlflowPublicationStore(agentDir);
		assert.equal(await store.readIntent(seeded.evaluationId), null);
		const intent = await store.createIntent(seeded.evaluationId, "http://127.0.0.1:5000");
		const path = intentPath(agentDir, seeded.evaluationId);
		await rm(path);
		await mkdir(path);
		await assertStoreStatus(store.readIntent(seeded.evaluationId), 500);

		const intentDirectory = join(agentDir, "ml", "evaluation", "mlflow-publications", "intents");
		await rm(intentDirectory, { recursive: true });
		await writeFile(intentDirectory, "file blocks directory chain");
		await assertStoreStatus(store.readIntent(seeded.evaluationId), 500);
		await assertStoreStatus(store.createIntent(seeded.evaluationId, "http://127.0.0.1:5000"), 500);
		assert.equal(intent.kind, "created");
	} finally {
		await removeTemporaryDirectory(agentDir);
	}

	const operationsAgentDir = await mkdtemp(join(tmpdir(), "mlflow-publication-store-"));
	try {
		const seeded = await seedEvaluation(operationsAgentDir);
		const store = new MlflowPublicationStore(operationsAgentDir);
		await store.createIntent(seeded.evaluationId, "http://127.0.0.1:5000");
		const operationsDirectory = join(operationsAgentDir, "ml", "evaluation", "mlflow-publications", "operations");
		await writeFile(operationsDirectory, "file blocks operation directory");
		await assertStoreStatus(store.readExperiment(seeded.evaluationId), 500);
		await assertStoreStatus(store.claimExperiment(seeded.evaluationId), 500);
	} finally {
		await removeTemporaryDirectory(operationsAgentDir);
	}
});

test("rejects damaged intents and source records without treating them as missing", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-publication-store-"));
	try {
		const store = new MlflowPublicationStore(agentDir);
		const corruptions: Array<(record: Record<string, unknown>) => void> = [
			(record) => {
				record.extra = true;
			},
			(record) => {
				record.schemaVersion = 2;
			},
			(record) => {
				record.startTime = "0";
			},
			(record) => {
				record.intentHash = "0".repeat(64);
			},
			(record) => {
				record.runName = "changed";
			},
		];
		for (const corrupt of corruptions) {
			const seeded = await seedEvaluation(agentDir);
			await store.createIntent(seeded.evaluationId, "http://127.0.0.1:5000");
			const path = intentPath(agentDir, seeded.evaluationId);
			await alterJson(path, corrupt);
			const broken = await readFile(path, "utf8");
			await assertStoreStatus(store.readIntent(seeded.evaluationId), 500);
			await assertStoreStatus(store.createIntent(seeded.evaluationId, "http://127.0.0.1:5000"), 500);
			assert.equal(await readFile(path, "utf8"), broken);
		}

		const invalidUtf8 = await seedEvaluation(agentDir);
		await store.createIntent(invalidUtf8.evaluationId, "http://127.0.0.1:5000");
		const invalidUtf8Path = intentPath(agentDir, invalidUtf8.evaluationId);
		await writeFile(invalidUtf8Path, Buffer.from([0xff]));
		await assertStoreStatus(store.readIntent(invalidUtf8.evaluationId), 500);

		const invalidJson = await seedEvaluation(agentDir);
		await store.createIntent(invalidJson.evaluationId, "http://127.0.0.1:5000");
		await writeFile(intentPath(agentDir, invalidJson.evaluationId), "{");
		await assertStoreStatus(store.readIntent(invalidJson.evaluationId), 500);

		const nullRecord = await seedEvaluation(agentDir);
		await store.createIntent(nullRecord.evaluationId, "http://127.0.0.1:5000");
		await writeFile(intentPath(agentDir, nullRecord.evaluationId), "null");
		await assertStoreStatus(store.readIntent(nullRecord.evaluationId), 500);

		const duplicateKey = await seedEvaluation(agentDir);
		await store.createIntent(duplicateKey.evaluationId, "http://127.0.0.1:5000");
		const duplicatePath = intentPath(agentDir, duplicateKey.evaluationId);
		const validContent = await readFile(duplicatePath, "utf8");
		await writeFile(duplicatePath, validContent.replace('"schemaVersion":1', '"schemaVersion":2,"schemaVersion":1'));
		assert.deepEqual(
			await store.readIntent(duplicateKey.evaluationId),
			(await store.createIntent(duplicateKey.evaluationId, "http://127.0.0.1:5000")).intent,
		);

		const changedSource = await seedEvaluation(agentDir);
		await store.createIntent(changedSource.evaluationId, "http://127.0.0.1:5000");
		await writeFile(runStorePath(agentDir, changedSource.evaluationId), "{");
		await assertStoreStatus(store.readIntent(changedSource.evaluationId), 500);
		const missingSource = await seedEvaluation(agentDir);
		await store.createIntent(missingSource.evaluationId, "http://127.0.0.1:5000");
		await rm(runStorePath(agentDir, missingSource.evaluationId));
		await assertStoreStatus(store.readIntent(missingSource.evaluationId), 404);
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("accepts exactly 16 KiB intent, claim, and receipt files and rejects one byte more", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-publication-store-"));
	try {
		const store = new MlflowPublicationStore(agentDir);
		const intentRun = await seedEvaluation(agentDir);
		await store.createIntent(intentRun.evaluationId, "http://127.0.0.1:5000");
		const intentFile = intentPath(agentDir, intentRun.evaluationId);
		await writeFile(intentFile, padToLimit(await readFile(intentFile, "utf8"), 16 * 1024));
		assert.ok(await store.readIntent(intentRun.evaluationId));
		await writeFile(intentFile, `${await readFile(intentFile, "utf8")} `);
		await assertStoreStatus(store.readIntent(intentRun.evaluationId), 500);

		const claimRun = await seedEvaluation(agentDir);
		const claimOrigin = "http://localhost:5100";
		await store.createIntent(claimRun.evaluationId, claimOrigin);
		await store.claimExperiment(claimRun.evaluationId);
		const claimFile = experimentClaimPath(agentDir, expectedExperimentOperationId(claimOrigin));
		await writeFile(claimFile, padToLimit(await readFile(claimFile, "utf8"), 16 * 1024));
		assert.equal((await store.readExperiment(claimRun.evaluationId)).kind, "outcome_unknown");
		await writeFile(claimFile, `${await readFile(claimFile, "utf8")} `);
		await assertStoreStatus(store.readExperiment(claimRun.evaluationId), 500);

		const receiptRun = await seedEvaluation(agentDir);
		const receiptOrigin = "http://localhost:5200";
		await store.createIntent(receiptRun.evaluationId, receiptOrigin);
		await store.claimExperiment(receiptRun.evaluationId);
		await store.linkExperiment(receiptRun.evaluationId, "experiment-1");
		const receiptFile = experimentReceiptPath(agentDir, expectedExperimentOperationId(receiptOrigin));
		await writeFile(receiptFile, padToLimit(await readFile(receiptFile, "utf8"), 16 * 1024));
		assert.equal((await store.readExperiment(receiptRun.evaluationId)).kind, "linked");
		await writeFile(receiptFile, `${await readFile(receiptFile, "utf8")} `);
		await assertStoreStatus(store.readExperiment(receiptRun.evaluationId), 500);
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("rejects orphaned receipts and run claims whose parent experiment is not linked", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-publication-store-"));
	try {
		const store = new MlflowPublicationStore(agentDir);
		const experimentRun = await seedEvaluation(agentDir);
		const experimentOrigin = "http://127.0.0.1:5300";
		await store.createIntent(experimentRun.evaluationId, experimentOrigin);
		await store.claimExperiment(experimentRun.evaluationId);
		await store.linkExperiment(experimentRun.evaluationId, "experiment-1");
		const experimentOperation = expectedExperimentOperationId(experimentOrigin);
		await rm(experimentClaimPath(agentDir, experimentOperation));
		await assertStoreStatus(store.readExperiment(experimentRun.evaluationId), 500);

		const runParent = await seedEvaluation(agentDir);
		const runOrigin = "http://127.0.0.1:5400";
		await store.createIntent(runParent.evaluationId, runOrigin);
		await store.claimExperiment(runParent.evaluationId);
		await store.linkExperiment(runParent.evaluationId, "experiment-2");
		await store.claimRun(runParent.evaluationId);
		await rm(experimentReceiptPath(agentDir, expectedExperimentOperationId(runOrigin)));
		await assertStoreStatus(store.readRun(runParent.evaluationId), 500);

		const runOrphan = await seedEvaluation(agentDir);
		const runOrphanOrigin = "http://127.0.0.1:5500";
		await store.createIntent(runOrphan.evaluationId, runOrphanOrigin);
		await store.claimExperiment(runOrphan.evaluationId);
		await store.linkExperiment(runOrphan.evaluationId, "experiment-3");
		await store.claimRun(runOrphan.evaluationId);
		await store.linkRun(runOrphan.evaluationId, "run-1");
		await rm(runClaimPath(agentDir, runOrphan.evaluationId));
		await assertStoreStatus(store.readRun(runOrphan.evaluationId), 500);
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("rejects altered claim and receipt schemas, hashes, IDs, and bindings", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-publication-store-"));
	try {
		const store = new MlflowPublicationStore(agentDir);
		const damagedExperimentClaims: Array<(record: Record<string, unknown>) => void> = [
			(record) => {
				record.extra = true;
			},
			(record) => {
				record.operationId = "0".repeat(64);
			},
			(record) => {
				record.claimedAt = "not-a-timestamp";
			},
			(record) => {
				record.descriptor = null;
			},
		];
		for (const corrupt of damagedExperimentClaims) {
			const seeded = await seedEvaluation(agentDir);
			const origin = `http://127.0.0.1:${5900 + damagedExperimentClaims.indexOf(corrupt)}`;
			await store.createIntent(seeded.evaluationId, origin);
			const claim = await store.claimExperiment(seeded.evaluationId);
			assert.equal(claim.kind, "first_claim");
			const path = experimentClaimPath(agentDir, expectedExperimentOperationId(origin));
			await alterJson(path, corrupt);
			await assert.rejects(store.readExperiment(seeded.evaluationId), (error: unknown) => {
				assert.ok(error instanceof MlflowPublicationStoreError);
				assert.equal(error.status, 500);
				assert.equal(error.message, "MLflow publication storage operation failed");
				return true;
			});
		}

		const damagedExperimentReceipts: Array<(record: Record<string, unknown>) => void> = [
			(record) => {
				record.remoteId = "-bad";
			},
			(record) => {
				record.linkedAt = "invalid";
			},
			(record) => {
				record.descriptor = null;
			},
		];
		for (let index = 0; index < damagedExperimentReceipts.length; index++) {
			const seeded = await seedEvaluation(agentDir);
			const origin = `http://localhost:${5910 + index}`;
			await store.createIntent(seeded.evaluationId, origin);
			await store.claimExperiment(seeded.evaluationId);
			await store.linkExperiment(seeded.evaluationId, "experiment-1");
			await alterJson(
				experimentReceiptPath(agentDir, expectedExperimentOperationId(origin)),
				damagedExperimentReceipts[index]!,
			);
			await assertStoreStatus(store.readExperiment(seeded.evaluationId), 500);
		}

		const damagedRunClaims: Array<(record: Record<string, unknown>) => void> = [
			(record) => {
				record.extra = true;
			},
			(record) => {
				const descriptor = recordValue(record.descriptor);
				descriptor.experimentId = "different-parent";
			},
			(record) => {
				const descriptor = recordValue(record.descriptor);
				descriptor.payloadHash = "0".repeat(64);
			},
		];
		for (let index = 0; index < damagedRunClaims.length; index++) {
			const seeded = await seedEvaluation(agentDir);
			const origin = `http://127.0.0.1:${5920 + index}`;
			await store.createIntent(seeded.evaluationId, origin);
			await store.claimExperiment(seeded.evaluationId);
			await store.linkExperiment(seeded.evaluationId, "experiment-1");
			await store.claimRun(seeded.evaluationId);
			await alterJson(runClaimPath(agentDir, seeded.evaluationId), damagedRunClaims[index]!);
			await assertStoreStatus(store.readRun(seeded.evaluationId), 500);
		}

		const damagedRunReceipt = await seedEvaluation(agentDir);
		const runOrigin = "http://localhost:5930";
		await store.createIntent(damagedRunReceipt.evaluationId, runOrigin);
		await store.claimExperiment(damagedRunReceipt.evaluationId);
		await store.linkExperiment(damagedRunReceipt.evaluationId, "experiment-1");
		await store.claimRun(damagedRunReceipt.evaluationId);
		await store.linkRun(damagedRunReceipt.evaluationId, "run-1");
		await alterJson(runReceiptPath(agentDir, damagedRunReceipt.evaluationId), (record) => {
			record.remoteId = "-bad";
		});
		await assertStoreStatus(store.readRun(damagedRunReceipt.evaluationId), 500);
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("keeps unrelated files and removes only its own atomic-write temporaries", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-publication-store-"));
	try {
		const seeded = await seedEvaluation(agentDir);
		const store = new MlflowPublicationStore(agentDir);
		const origin = "http://127.0.0.1:5600";
		await store.createIntent(seeded.evaluationId, origin);
		const operationsDirectory = join(agentDir, "ml", "evaluation", "mlflow-publications", "operations");
		await mkdir(operationsDirectory, { recursive: true });
		await writeFile(join(operationsDirectory, "keep.me"), "leave this file intact");
		await store.claimExperiment(seeded.evaluationId);
		await store.linkExperiment(seeded.evaluationId, "experiment-1");
		await store.claimRun(seeded.evaluationId);
		await store.linkRun(seeded.evaluationId, "run-1");
		assert.deepEqual(
			(await readdir(operationsDirectory)).sort(),
			[
				`${expectedExperimentOperationId(origin)}.claim.json`,
				`${expectedExperimentOperationId(origin)}.linked.json`,
				`${expectedRunOperationId(seeded.evaluationId)}.claim.json`,
				`${expectedRunOperationId(seeded.evaluationId)}.linked.json`,
				"keep.me",
			].sort(),
		);
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("does not grant first-claim status when post-link readback fails", async (t) => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-publication-store-"));
	try {
		const experimentRun = await seedEvaluation(agentDir);
		const experimentOrigin = "http://127.0.0.1:5700";
		const store = new MlflowPublicationStore(agentDir);
		await store.createIntent(experimentRun.evaluationId, experimentOrigin);
		const experimentClaim = experimentClaimPath(agentDir, expectedExperimentOperationId(experimentOrigin));
		const experimentResult = await runWithOneReadbackFailure(t, experimentClaim, () =>
			store.claimExperiment(experimentRun.evaluationId),
		);
		assert.equal(experimentResult.readbackFailures, 1);
		assertStoreFailure(experimentResult.outcome, 500);
		assert.equal(await pathExists(experimentClaim), true);
		assert.deepEqual(await new MlflowPublicationStore(agentDir).readExperiment(experimentRun.evaluationId), {
			kind: "outcome_unknown",
			operationId: expectedExperimentOperationId(experimentOrigin),
		});
		assert.equal((await store.claimExperiment(experimentRun.evaluationId)).kind, "existing");

		const runEvaluation = await seedEvaluation(agentDir);
		const runOrigin = "http://localhost:5700";
		await store.createIntent(runEvaluation.evaluationId, runOrigin);
		await store.claimExperiment(runEvaluation.evaluationId);
		await store.linkExperiment(runEvaluation.evaluationId, "experiment-1");
		const runClaim = runClaimPath(agentDir, runEvaluation.evaluationId);
		const runResult = await runWithOneReadbackFailure(t, runClaim, () => store.claimRun(runEvaluation.evaluationId));
		assert.equal(runResult.readbackFailures, 1);
		assertStoreFailure(runResult.outcome, 500);
		assert.equal(await pathExists(runClaim), true);
		assert.deepEqual(await new MlflowPublicationStore(agentDir).readRun(runEvaluation.evaluationId), {
			kind: "outcome_unknown",
			operationId: expectedRunOperationId(runEvaluation.evaluationId),
			experimentId: "experiment-1",
		});
		assert.equal((await store.claimRun(runEvaluation.evaluationId)).kind, "existing");
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("keeps a published experiment receipt when its readback fails", async (t) => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-publication-store-"));
	try {
		const seeded = await seedEvaluation(agentDir);
		const origin = "http://127.0.0.1:5710";
		const store = new MlflowPublicationStore(agentDir);
		await store.createIntent(seeded.evaluationId, origin);
		await store.claimExperiment(seeded.evaluationId);
		const receipt = experimentReceiptPath(agentDir, expectedExperimentOperationId(origin));
		assert.equal(await pathExists(receipt), false);

		const result = await runWithOneReadbackFailure(t, receipt, () =>
			store.linkExperiment(seeded.evaluationId, "experiment-receipt-readback"),
		);
		assert.equal(result.readbackFailures, 1);
		assertStoreFailure(result.outcome, 500);
		assert.equal(await pathExists(receipt), true);
		assert.deepEqual(await new MlflowPublicationStore(agentDir).readExperiment(seeded.evaluationId), {
			kind: "linked",
			operationId: expectedExperimentOperationId(origin),
			experimentId: "experiment-receipt-readback",
		});
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("keeps a published run receipt when its readback fails", async (t) => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-publication-store-"));
	try {
		const seeded = await seedEvaluation(agentDir);
		const store = new MlflowPublicationStore(agentDir);
		await store.createIntent(seeded.evaluationId, "http://localhost:5720");
		await store.claimExperiment(seeded.evaluationId);
		await store.linkExperiment(seeded.evaluationId, "experiment-1");
		await store.claimRun(seeded.evaluationId);
		const receipt = runReceiptPath(agentDir, seeded.evaluationId);
		assert.equal(await pathExists(receipt), false);

		const result = await runWithOneReadbackFailure(t, receipt, () =>
			store.linkRun(seeded.evaluationId, "run-receipt-readback"),
		);
		assert.equal(result.readbackFailures, 1);
		assertStoreFailure(result.outcome, 500);
		assert.equal(await pathExists(receipt), true);
		assert.deepEqual(await new MlflowPublicationStore(agentDir).readRun(seeded.evaluationId), {
			kind: "linked",
			operationId: expectedRunOperationId(seeded.evaluationId),
			experimentId: "experiment-1",
			remoteRunId: "run-receipt-readback",
		});
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("does not recreate an EEXIST winner that disappears or becomes corrupt", async (t) => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-publication-store-"));
	try {
		const store = new MlflowPublicationStore(agentDir);
		for (const tampering of ["missing", "corrupt"] as const) {
			const seeded = await seedEvaluation(agentDir);
			const origin = tampering === "missing" ? "http://127.0.0.1:5800" : "http://localhost:5800";
			await store.createIntent(seeded.evaluationId, origin);
			await store.claimExperiment(seeded.evaluationId);
			const operationId = expectedExperimentOperationId(origin);
			const result = await retryAgainstTamperedWinner(t, experimentClaimPath(agentDir, operationId), tampering, () =>
				store.claimExperiment(seeded.evaluationId),
			);
			assert.equal(result.nativeEexistWitnesses, 1);
			assertStoreFailure(result.outcome, 500);
			if (tampering === "missing") {
				assert.equal(await pathExists(experimentClaimPath(agentDir, operationId)), false);
			} else {
				assert.equal(await readFile(experimentClaimPath(agentDir, operationId), "utf8"), "{");
			}
		}
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("maps non-EEXIST publication failures safely and cleans only its owned temporary", async (t) => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-publication-store-"));
	try {
		const seeded = await seedEvaluation(agentDir);
		const store = new MlflowPublicationStore(agentDir);
		const origin = "http://127.0.0.1:5900";
		await store.createIntent(seeded.evaluationId, origin);
		const operationsDirectory = join(agentDir, "ml", "evaluation", "mlflow-publications", "operations");
		await mkdir(operationsDirectory, { recursive: true });
		const sentinel = join(operationsDirectory, "leave-me");
		await writeFile(sentinel, "do not remove");
		const claim = experimentClaimPath(agentDir, expectedExperimentOperationId(origin));
		const mutableFsPromises = createRequire(import.meta.url)("node:fs/promises") as {
			link: typeof fsPromises.link;
		};
		const originalLink = mutableFsPromises.link;
		const failLink: typeof fsPromises.link = async (temporary, destination) => {
			if (String(destination) === claim) {
				throw Object.assign(new Error("injected link failure"), { code: "EIO" });
			}
			await originalLink(temporary, destination);
		};
		t.mock.method(mutableFsPromises, "link", failLink);
		syncBuiltinESMExports();
		try {
			await assert.rejects(store.claimExperiment(seeded.evaluationId), (error: unknown) => {
				assert.ok(error instanceof MlflowPublicationStoreError);
				assert.equal(error.status, 500);
				assert.equal(error.message, "MLflow publication storage operation failed");
				assert.equal(error.message.includes(agentDir), false);
				return true;
			});
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		}
		assert.equal(await pathExists(claim), false);
		assert.deepEqual((await readdir(operationsDirectory)).sort(), ["leave-me"]);
		assert.equal(await readFile(sentinel, "utf8"), "do not remove");
		assert.deepEqual(await store.readExperiment(seeded.evaluationId), { kind: "missing" });
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

function sha256(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

function expectedExperimentOperationId(origin: string): string {
	return sha256(
		JSON.stringify([
			"personal-agent:mlflow-operation",
			1,
			"experiment_create",
			origin,
			"personal-agent-ml-evaluation-v1",
		]),
	);
}

function expectedRunOperationId(evaluationId: string): string {
	return sha256(JSON.stringify(["personal-agent:mlflow-operation", 1, "run_create", evaluationId]));
}

async function runConcurrentNativeEexist<T>(
	t: TestContext,
	destination: string,
	operations: readonly (() => Promise<T>)[],
): Promise<{
	bothReachedLink: boolean;
	linkAttempts: number;
	nativeEexistWitnesses: number;
	outcomes: PromiseSettledResult<T>[];
}> {
	const mutableFsPromises = createRequire(import.meta.url)("node:fs/promises") as { link: typeof fsPromises.link };
	const originalLink = mutableFsPromises.link;
	let arrivals = 0;
	let nativeEexistWitnesses = 0;
	let releaseGate = () => {};
	let resolvePair = () => {};
	const gate = new Promise<void>((resolveGate) => {
		releaseGate = resolveGate;
	});
	const pairReached = new Promise<void>((resolveReached) => {
		resolvePair = resolveReached;
	});
	const interceptLink: typeof fsPromises.link = async (temporary, newPath) => {
		if (String(newPath) === destination) {
			arrivals++;
			if (arrivals === operations.length) resolvePair();
			await gate;
		}
		try {
			await originalLink(temporary, newPath);
		} catch (error) {
			if (isNodeError(error, "EEXIST")) nativeEexistWitnesses++;
			throw error;
		}
	};
	const pending: Promise<T>[] = [];
	t.mock.method(mutableFsPromises, "link", interceptLink);
	syncBuiltinESMExports();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		for (const operation of operations) pending.push(operation());
		const bothReachedLink = await Promise.race([
			pairReached.then(() => true),
			new Promise<boolean>((resolveTimeout) => {
				timer = setTimeout(() => resolveTimeout(false), 5000);
			}),
		]);
		releaseGate();
		const outcomes = await Promise.allSettled(pending);
		return { bothReachedLink, linkAttempts: arrivals, nativeEexistWitnesses, outcomes };
	} finally {
		releaseGate();
		if (timer !== undefined) clearTimeout(timer);
		await Promise.allSettled(pending);
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}
}

async function runWithOneReadbackFailure<T>(
	t: TestContext,
	path: string,
	operation: () => Promise<T>,
): Promise<{ outcome: PromiseSettledResult<T>; readbackFailures: number }> {
	const mutableFsPromises = createRequire(import.meta.url)("node:fs/promises") as {
		lstat: typeof fsPromises.lstat;
	};
	const originalLstat = mutableFsPromises.lstat;
	let readbackFailures = 0;
	const interceptLstat = async (candidate: Parameters<typeof fsPromises.lstat>[0]) => {
		const metadata = await originalLstat(candidate);
		if (String(candidate) === path && readbackFailures === 0) {
			readbackFailures++;
			throw Object.assign(new Error("injected readback failure"), { code: "EIO" });
		}
		return metadata;
	};
	// The builtin overload also covers bigint stats; the production path uses path-only lstat.
	t.mock.method(mutableFsPromises, "lstat", interceptLstat as typeof fsPromises.lstat);
	syncBuiltinESMExports();
	let outcomes: PromiseSettledResult<T>[] = [];
	try {
		outcomes = await Promise.allSettled([operation()]);
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}
	const outcome = outcomes[0];
	if (!outcome) throw new Error("Expected one operation outcome");
	return { outcome, readbackFailures };
}

async function retryAgainstTamperedWinner<T>(
	t: TestContext,
	path: string,
	tampering: "missing" | "corrupt",
	operation: () => Promise<T>,
): Promise<{ outcome: PromiseSettledResult<T>; nativeEexistWitnesses: number }> {
	const mutableFsPromises = createRequire(import.meta.url)("node:fs/promises") as {
		link: typeof fsPromises.link;
		lstat: typeof fsPromises.lstat;
	};
	const originalLink = mutableFsPromises.link;
	const originalLstat = mutableFsPromises.lstat;
	let hidWinnerDuringPreflight = true;
	let nativeEexistWitnesses = 0;
	const interceptLstat = async (candidate: Parameters<typeof fsPromises.lstat>[0]) => {
		if (String(candidate) === path && hidWinnerDuringPreflight) {
			hidWinnerDuringPreflight = false;
			throw Object.assign(new Error("simulated absent preflight winner"), { code: "ENOENT" });
		}
		return originalLstat(candidate);
	};
	const interceptLink: typeof fsPromises.link = async (temporary, newPath) => {
		try {
			await originalLink(temporary, newPath);
		} catch (error) {
			if (String(newPath) === path && isNodeError(error, "EEXIST")) {
				nativeEexistWitnesses++;
				if (tampering === "missing") await rm(path);
				else await writeFile(path, "{");
			}
			throw error;
		}
	};
	// The builtin overload also covers bigint stats; the production path uses path-only lstat.
	t.mock.method(mutableFsPromises, "lstat", interceptLstat as typeof fsPromises.lstat);
	t.mock.method(mutableFsPromises, "link", interceptLink);
	syncBuiltinESMExports();
	let outcomes: PromiseSettledResult<T>[] = [];
	try {
		outcomes = await Promise.allSettled([operation()]);
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}
	const outcome = outcomes[0];
	if (!outcome) throw new Error("Expected one operation outcome");
	return { outcome, nativeEexistWitnesses };
}

async function seedEvaluation(
	agentDir: string,
	evaluationId = randomUUID(),
): Promise<{ evaluationId: string; record: MlEvaluationRunRecord }> {
	const predictions = [{ sample_id: "s1", split: "test" as const, predicted_label: "P" }];
	const predictionJson = JSON.stringify({ schemaVersion: 1, datasetId, annotationVersionId, predictions });
	const result: MlEvaluationResult = {
		metricVersion: 1,
		datasetId,
		annotationVersionId,
		predictionSha256: sha256(JSON.stringify(predictions)),
		classOrderSha256: sha256(JSON.stringify(["P"])),
		classes: ["P"],
		testCount: 1,
		predictionCoverage: 1,
		goldCoverage: 1,
		confusionMatrix: [[1]],
		accuracy: 1,
		perClassF1: [{ label: "P", f1: 1 }],
		macroF1: 1,
		rows: [{ sample_id: "s1", gold_label: "P", predicted_label: "P", correct: true }],
		provenance: { kind: "unknown" },
	};
	const record = await new MlEvaluationRunStore(agentDir).createOrRead(evaluationId, sha256(predictionJson), result);
	return { evaluationId, record: record.record };
}

async function rewriteEvaluationCreatedAt(
	agentDir: string,
	evaluationId: string,
	createdAt: string,
): Promise<MlEvaluationRunRecord> {
	const store = new MlEvaluationRunStore(agentDir);
	const current = await store.read(evaluationId);
	assert.ok(current);
	const payload = {
		schemaVersion: current.schemaVersion,
		runId: current.runId,
		createdAt,
		predictionFileSha256: current.predictionFileSha256,
		result: current.result,
	};
	const record = {
		...payload,
		contentHash: sha256(JSON.stringify(["personal-agent:ml-evaluation-run", 1, payload])),
	};
	await writeFile(runStorePath(agentDir, evaluationId), JSON.stringify(record));
	const restored = await store.read(evaluationId);
	assert.ok(restored);
	return restored;
}

async function assertStoreStatus(operation: Promise<unknown>, status: number): Promise<void> {
	await assert.rejects(
		operation,
		(error: unknown) => error instanceof MlflowPublicationStoreError && error.status === status,
	);
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

function intentPath(agentDir: string, evaluationId: string): string {
	return join(agentDir, "ml", "evaluation", "mlflow-publications", "intents", `${evaluationId}.json`);
}

function runStorePath(agentDir: string, evaluationId: string): string {
	return join(agentDir, "ml", "evaluation", "runs", `${evaluationId}.json`);
}

function runClaimPath(agentDir: string, evaluationId: string): string {
	return join(
		agentDir,
		"ml",
		"evaluation",
		"mlflow-publications",
		"operations",
		`${expectedRunOperationId(evaluationId)}.claim.json`,
	);
}

function runReceiptPath(agentDir: string, evaluationId: string): string {
	return join(
		agentDir,
		"ml",
		"evaluation",
		"mlflow-publications",
		"operations",
		`${expectedRunOperationId(evaluationId)}.linked.json`,
	);
}

function experimentClaimPath(agentDir: string, operationId: string): string {
	return join(agentDir, "ml", "evaluation", "mlflow-publications", "operations", `${operationId}.claim.json`);
}

function experimentReceiptPath(agentDir: string, operationId: string): string {
	return join(agentDir, "ml", "evaluation", "mlflow-publications", "operations", `${operationId}.linked.json`);
}

async function removeTemporaryDirectory(directory: string): Promise<void> {
	assert.ok(resolve(directory).startsWith(`${resolve(tmpdir())}${sep}`));
	await rm(directory, { recursive: true, force: true });
}

async function alterJson(path: string, mutate: (record: Record<string, unknown>) => void): Promise<void> {
	const value: unknown = JSON.parse(await readFile(path, "utf8"));
	if (!isRecord(value)) throw new Error("Expected a stored JSON object");
	mutate(value);
	await writeFile(path, JSON.stringify(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function recordValue(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) throw new Error("Expected a stored JSON object");
	return value;
}

function padToLimit(content: string, byteLimit: number): string {
	const paddingBytes = byteLimit - Buffer.byteLength(content, "utf8");
	assert.ok(paddingBytes >= 0);
	return content + " ".repeat(paddingBytes);
}

function isNodeError(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}

function assertStoreFailure(outcome: PromiseSettledResult<unknown>, status: number): void {
	assert.equal(outcome.status, "rejected");
	if (outcome.status === "rejected") {
		assert.ok(outcome.reason instanceof MlflowPublicationStoreError);
		if (outcome.reason instanceof MlflowPublicationStoreError) assert.equal(outcome.reason.status, status);
	}
}
