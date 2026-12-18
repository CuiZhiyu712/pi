// Covers durable local MLflow result claims and confirmation markers.

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type * as fsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { type TestContext, test } from "node:test";
import { MlflowPublicationStore, MlflowPublicationStoreError } from "../src/ml/evaluation/mlflow-publication-store.ts";
import { projectMlflowResult } from "../src/ml/evaluation/mlflow-result-projection.ts";
import { MlflowResultStore, MlflowResultStoreError } from "../src/ml/evaluation/mlflow-result-store.ts";
import { type MlEvaluationRunRecord, MlEvaluationRunStore } from "../src/ml/evaluation/run-store.ts";
import type { MlEvaluationResult } from "../src/ml/evaluation/types.ts";

const datasetId = "a".repeat(64);
const annotationVersionId = "b".repeat(64);
const origin = "http://127.0.0.1:5000";

test("constructor performs no IO and reads missing state for a bound local run", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-result-store-"));
	try {
		const store = new MlflowResultStore(agentDir);
		assert.deepEqual(await readdir(agentDir), []);

		const { evaluationId } = await seedLinkedRun(agentDir);
		assert.deepEqual(await store.read(evaluationId), { kind: "missing" });
		assert.equal(await pathExists(resultOperationsDirectory(agentDir)), false);
	} finally {
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("validates evaluation IDs and distinguishes missing sources, intents, and unlinked runs", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-result-store-"));
	try {
		const store = new MlflowResultStore(agentDir);
		await assertStoreStatus(store.read("../outside"), 400);
		await assertStoreStatus(store.claim("../outside"), 400);
		await assertStoreStatus(store.confirm("../outside"), 400);
		await assertStoreStatus(store.read(randomUUID()), 404);
		assert.deepEqual(await readdir(agentDir), []);

		const sourceOnly = await seedEvaluation(agentDir);
		await assertStoreStatus(store.read(sourceOnly.evaluationId), 404);

		const unlinked = await seedEvaluation(agentDir);
		await new MlflowPublicationStore(agentDir).createIntent(unlinked.evaluationId, origin);
		await assertStoreStatus(store.read(unlinked.evaluationId), 409);

		const unknownRun = await seedEvaluation(agentDir);
		const publications = new MlflowPublicationStore(agentDir);
		await publications.createIntent(unknownRun.evaluationId, origin);
		await publications.claimExperiment(unknownRun.evaluationId);
		await publications.linkExperiment(unknownRun.evaluationId, "exp_1");
		await publications.claimRun(unknownRun.evaluationId);
		await assertStoreStatus(store.read(unknownRun.evaluationId), 409);
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("claims and restores the exact deterministic projection without changing A bindings", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-result-store-"));
	try {
		const { evaluationId, record } = await seedLinkedRun(agentDir);
		const store = new MlflowResultStore(agentDir);
		const expectedProjection = projectMlflowResult(record, "run_1");
		const operationId = expectedOperationId(evaluationId);
		const operationsDirectory = resultOperationsDirectory(agentDir);
		await mkdir(operationsDirectory, { recursive: true });
		const sentinelPath = join(operationsDirectory, "keep.me");
		await writeFile(sentinelPath, "leave this file intact");

		const first = await store.claim(evaluationId);
		assert.deepEqual(first, { kind: "first_claim", operationId, projection: expectedProjection });
		const claimFile = claimPath(agentDir, evaluationId);
		const originalClaim = await readFile(claimFile, "utf8");
		const storedClaim = recordValue(JSON.parse(originalClaim));
		assert.deepEqual(
			Object.keys(storedClaim).sort(),
			[
				"schemaVersion",
				"kind",
				"operationId",
				"evaluationId",
				"intentHash",
				"experimentId",
				"remoteRunId",
				"projection",
				"claimedAt",
			].sort(),
		);
		assert.equal(storedClaim.kind, "mlflow_result_claim");
		assert.equal(storedClaim.operationId, operationId);
		assert.equal(storedClaim.evaluationId, evaluationId);
		assert.equal(storedClaim.experimentId, "exp_1");
		assert.equal(storedClaim.remoteRunId, "run_1");
		assert.deepEqual(storedClaim.projection, expectedProjection);
		assert.equal(typeof storedClaim.intentHash, "string");
		assert.equal(typeof storedClaim.claimedAt, "string");
		assert.deepEqual(await store.read(evaluationId), {
			kind: "outcome_unknown",
			operationId,
			projection: expectedProjection,
		});
		assert.deepEqual(await new MlflowResultStore(agentDir).claim(evaluationId), {
			kind: "existing",
			state: { kind: "outcome_unknown", operationId, projection: expectedProjection },
		});
		assert.equal(await readFile(claimFile, "utf8"), originalClaim);
		assert.deepEqual((await readdir(operationsDirectory)).sort(), [`${operationId}.claim.json`, "keep.me"]);
		const publicationStore = new MlflowPublicationStore(agentDir);
		assert.equal((await publicationStore.readIntent(evaluationId))?.localRunContentHash, record.contentHash);
		assert.deepEqual(await publicationStore.readRun(evaluationId), {
			kind: "linked",
			operationId: expectedRunOperationId(evaluationId),
			experimentId: "exp_1",
			remoteRunId: "run_1",
		});
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("two stores compete through native EEXIST and only one receives first-claim", async (t) => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-result-store-"));
	try {
		const { evaluationId } = await seedLinkedRun(agentDir);
		const operationId = expectedOperationId(evaluationId);
		const race = await runConcurrentNativeEexist(t, claimPath(agentDir, evaluationId), [
			() => new MlflowResultStore(agentDir).claim(evaluationId),
			() => new MlflowResultStore(agentDir).claim(evaluationId),
		]);
		assert.equal(race.bothReachedLink, true);
		assert.equal(race.linkAttempts, 2);
		assert.equal(race.nativeEexistWitnesses, 1);
		const outcomes = race.outcomes.map((outcome) => {
			assert.equal(outcome.status, "fulfilled");
			return outcome.value;
		});
		assert.deepEqual(outcomes.map((outcome) => outcome.kind).sort(), ["existing", "first_claim"]);
		assert.ok(
			outcomes.every((outcome) =>
				outcome.kind === "first_claim"
					? outcome.operationId === operationId
					: outcome.state.operationId === operationId,
			),
		);
		assert.deepEqual(await new MlflowResultStore(agentDir).read(evaluationId), {
			kind: "outcome_unknown",
			operationId,
			projection: projectMlflowResult((await new MlEvaluationRunStore(agentDir).read(evaluationId))!, "run_1"),
		});
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("confirmation requires a claim and remains idempotent without releasing send eligibility", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-result-store-"));
	try {
		const { evaluationId } = await seedLinkedRun(agentDir);
		const store = new MlflowResultStore(agentDir);
		const operationId = expectedOperationId(evaluationId);
		await assertStoreStatus(store.confirm(evaluationId), 409);
		await store.claim(evaluationId);
		const claimFile = claimPath(agentDir, evaluationId);
		const originalClaim = await readFile(claimFile, "utf8");
		const first = await store.confirm(evaluationId);
		assert.equal(first.kind, "confirmed");
		assert.equal(first.operationId, operationId);
		const receiptFile = receiptPath(agentDir, evaluationId);
		const receipt = recordValue(JSON.parse(await readFile(receiptFile, "utf8")));
		assert.deepEqual(
			Object.keys(receipt).sort(),
			["schemaVersion", "kind", "operationId", "evaluationId", "intentHash", "payloadHash", "confirmedAt"].sort(),
		);
		assert.equal(receipt.kind, "mlflow_result_receipt");
		assert.equal(receipt.operationId, operationId);
		assert.equal(receipt.evaluationId, evaluationId);
		assert.equal(typeof receipt.intentHash, "string");
		assert.equal(typeof receipt.payloadHash, "string");
		assert.equal(typeof receipt.confirmedAt, "string");
		assert.deepEqual(await store.confirm(evaluationId), first);
		assert.deepEqual(await new MlflowResultStore(agentDir).read(evaluationId), first);
		assert.deepEqual(await new MlflowResultStore(agentDir).claim(evaluationId), { kind: "existing", state: first });
		assert.equal(await readFile(claimFile, "utf8"), originalClaim);
		assert.deepEqual((await readdir(resultOperationsDirectory(agentDir))).sort(), [
			`${operationId}.claim.json`,
			`${operationId}.confirmed.json`,
		]);
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("two confirmations converge on one native EEXIST receipt", async (t) => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-result-store-"));
	try {
		const { evaluationId } = await seedLinkedRun(agentDir);
		const store = new MlflowResultStore(agentDir);
		await store.claim(evaluationId);
		const beforeClaim = await readFile(claimPath(agentDir, evaluationId), "utf8");
		const race = await runConcurrentNativeEexist(t, receiptPath(agentDir, evaluationId), [
			() => new MlflowResultStore(agentDir).confirm(evaluationId),
			() => new MlflowResultStore(agentDir).confirm(evaluationId),
		]);
		assert.equal(race.bothReachedLink, true);
		assert.equal(race.linkAttempts, 2);
		assert.equal(race.nativeEexistWitnesses, 1);
		const outcomes = race.outcomes.map((outcome) => {
			assert.equal(outcome.status, "fulfilled");
			return outcome.value;
		});
		assert.deepEqual(outcomes[0], outcomes[1]);
		assert.equal(outcomes[0]?.kind, "confirmed");
		assert.equal(await readFile(claimPath(agentDir, evaluationId), "utf8"), beforeClaim);
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("rejects malformed claim wire data without treating it as missing or replacing it", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-result-store-"));
	try {
		const store = new MlflowResultStore(agentDir);
		const corruptions: Array<(claim: Record<string, unknown>) => void> = [
			(claim) => {
				claim.extra = true;
			},
			(claim) => {
				claim.schemaVersion = 2;
			},
			(claim) => {
				claim.kind = "other_claim";
			},
			(claim) => {
				claim.operationId = "0".repeat(64);
			},
			(claim) => {
				claim.evaluationId = randomUUID();
			},
			(claim) => {
				claim.intentHash = "0".repeat(64);
			},
			(claim) => {
				claim.experimentId = "../outside";
			},
			(claim) => {
				claim.remoteRunId = "bad/id";
			},
			(claim) => {
				claim.claimedAt = "not-a-timestamp";
			},
			(claim) => {
				recordValue(claim.projection).extra = true;
			},
			(claim) => {
				recordValue(claim.projection).localRunContentHash = "0".repeat(64);
			},
			(claim) => {
				recordValue(claim.projection).payloadHash = "0".repeat(64);
			},
			(claim) => {
				recordValue(recordValue(claim.projection).payload).runId = "different_run";
			},
			(claim) => {
				const payload = recordValue(recordValue(claim.projection).payload);
				const params = unknownArray(payload.params);
				payload.params = [params[1], params[0], ...params.slice(2)];
			},
			(claim) => {
				const payload = recordValue(recordValue(claim.projection).payload);
				const metrics = unknownArray(payload.metrics);
				metrics[1] = structuredClone(metrics[0]);
			},
			(claim) => {
				const metric = recordValue(unknownArray(recordValue(recordValue(claim.projection).payload).metrics)[0]);
				metric.timestamp = Number(metric.timestamp) + 1;
			},
			(claim) => {
				const metric = recordValue(unknownArray(recordValue(recordValue(claim.projection).payload).metrics)[0]);
				metric.step = 1;
			},
			(claim) => {
				const metric = recordValue(unknownArray(recordValue(recordValue(claim.projection).payload).metrics)[0]);
				metric.value = 0.5;
			},
			(claim) => {
				recordValue(claim.projection).payload = {
					...recordValue(recordValue(claim.projection).payload),
					tags: [{ key: "unexpected", value: "tag" }],
				};
			},
		];
		for (const corrupt of corruptions) {
			const { evaluationId } = await seedLinkedRun(agentDir);
			await store.claim(evaluationId);
			const path = claimPath(agentDir, evaluationId);
			await alterJson(path, corrupt);
			const before = await readFile(path, "utf8");
			await assertStoreStatus(store.read(evaluationId), 500);
			await assertStoreStatus(store.claim(evaluationId), 500);
			assert.equal(await readFile(path, "utf8"), before);
		}
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("rejects invalid UTF-8, invalid JSON, and receipt data without a claim", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-result-store-"));
	try {
		const store = new MlflowResultStore(agentDir);
		for (const raw of [Buffer.from([0xff]), Buffer.from("{")]) {
			const { evaluationId } = await seedLinkedRun(agentDir);
			await store.claim(evaluationId);
			const path = claimPath(agentDir, evaluationId);
			await writeFile(path, raw);
			await assertStoreStatus(store.read(evaluationId), 500);
			assert.deepEqual(await readFile(path), raw);
		}

		const orphan = await seedLinkedRun(agentDir);
		await store.claim(orphan.evaluationId);
		await store.confirm(orphan.evaluationId);
		await rm(claimPath(agentDir, orphan.evaluationId));
		await assertStoreStatus(store.read(orphan.evaluationId), 500);
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("rejects malformed receipt wire data while preserving both durable files", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-result-store-"));
	try {
		const store = new MlflowResultStore(agentDir);
		const corruptions: Array<(receipt: Record<string, unknown>) => void> = [
			(receipt) => {
				receipt.extra = true;
			},
			(receipt) => {
				receipt.schemaVersion = 2;
			},
			(receipt) => {
				receipt.kind = "other_receipt";
			},
			(receipt) => {
				receipt.operationId = "0".repeat(64);
			},
			(receipt) => {
				receipt.evaluationId = randomUUID();
			},
			(receipt) => {
				receipt.intentHash = "0".repeat(64);
			},
			(receipt) => {
				receipt.payloadHash = "0".repeat(64);
			},
			(receipt) => {
				receipt.confirmedAt = "not-a-timestamp";
			},
		];
		for (const corrupt of corruptions) {
			const { evaluationId } = await seedLinkedRun(agentDir);
			await store.claim(evaluationId);
			await store.confirm(evaluationId);
			const claimFile = claimPath(agentDir, evaluationId);
			const claimBefore = await readFile(claimFile, "utf8");
			const path = receiptPath(agentDir, evaluationId);
			await alterJson(path, corrupt);
			const receiptBefore = await readFile(path, "utf8");
			await assertStoreStatus(store.read(evaluationId), 500);
			await assertStoreStatus(store.claim(evaluationId), 500);
			await assertStoreStatus(store.confirm(evaluationId), 500);
			assert.equal(await readFile(claimFile, "utf8"), claimBefore);
			assert.equal(await readFile(path, "utf8"), receiptBefore);
		}
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("maps corrupted 0039 and A storage records to fixed errors", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-result-store-"));
	try {
		const store = new MlflowResultStore(agentDir);
		const source = await seedEvaluation(agentDir);
		await writeFile(runStorePath(agentDir, source.evaluationId), "{");
		await assertStoreStatus(store.read(source.evaluationId), 500);

		const intent = await seedLinkedRun(agentDir);
		const intentPathname = join(
			agentDir,
			"ml",
			"evaluation",
			"mlflow-publications",
			"intents",
			`${intent.evaluationId}.json`,
		);
		await writeFile(intentPathname, "{");
		await assertStoreStatus(store.read(intent.evaluationId), 500);
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("enforces the 16 KiB limit and rejects non-files or a blocked directory chain", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-result-store-"));
	const blockedAgentDir = await mkdtemp(join(tmpdir(), "mlflow-result-store-"));
	try {
		const { evaluationId } = await seedLinkedRun(agentDir);
		const store = new MlflowResultStore(agentDir);
		await store.claim(evaluationId);
		const path = claimPath(agentDir, evaluationId);
		const exactLimit = padToLimit(await readFile(path, "utf8"), 16 * 1024);
		await writeFile(path, exactLimit);
		assert.equal((await store.read(evaluationId)).kind, "outcome_unknown");
		await writeFile(path, `${exactLimit} `);
		await assertStoreStatus(store.read(evaluationId), 500);
		await rm(path);
		await mkdir(path);
		await assertStoreStatus(store.read(evaluationId), 500);

		const receiptEvaluation = await seedLinkedRun(agentDir);
		await store.claim(receiptEvaluation.evaluationId);
		await store.confirm(receiptEvaluation.evaluationId);
		const receipt = receiptPath(agentDir, receiptEvaluation.evaluationId);
		const exactReceiptLimit = padToLimit(await readFile(receipt, "utf8"), 16 * 1024);
		await writeFile(receipt, exactReceiptLimit);
		assert.equal((await store.read(receiptEvaluation.evaluationId)).kind, "confirmed");
		await writeFile(receipt, `${exactReceiptLimit} `);
		await assertStoreStatus(store.read(receiptEvaluation.evaluationId), 500);
		await rm(receipt);
		await mkdir(receipt);
		await assertStoreStatus(store.read(receiptEvaluation.evaluationId), 500);

		const blocked = await seedLinkedRun(blockedAgentDir);
		const parent = join(blockedAgentDir, "ml", "evaluation", "mlflow-result-publications");
		await mkdir(parent, { recursive: true });
		await writeFile(resultOperationsDirectory(blockedAgentDir), "file blocks operations directory");
		await assertStoreStatus(new MlflowResultStore(blockedAgentDir).read(blocked.evaluationId), 500);
	} finally {
		await removeTemporaryDirectory(agentDir);
		await removeTemporaryDirectory(blockedAgentDir);
	}
});

test("rejects a different valid 0039 winner when no C2 claim or a claim already exists", async () => {
	for (const hasClaim of [false, true]) {
		const agentDir = await mkdtemp(join(tmpdir(), "mlflow-result-store-"));
		const alternateAgentDir = await mkdtemp(join(tmpdir(), "mlflow-result-store-"));
		try {
			const { evaluationId } = await seedLinkedRun(agentDir);
			const store = new MlflowResultStore(agentDir);
			if (hasClaim) await store.claim(evaluationId);
			const alternate = await seedEvaluation(alternateAgentDir, evaluationId, true);
			assert.notEqual(
				alternate.record.contentHash,
				(await new MlEvaluationRunStore(agentDir).read(evaluationId))?.contentHash,
			);
			await writeFile(
				runStorePath(agentDir, evaluationId),
				await readFile(runStorePath(alternateAgentDir, evaluationId)),
			);
			const replaced = await new MlEvaluationRunStore(agentDir).read(evaluationId);
			assert.ok(replaced);
			assert.equal(replaced.contentHash, alternate.record.contentHash);
			await assert.rejects(
				new MlflowPublicationStore(agentDir).readIntent(evaluationId),
				(error: unknown) => error instanceof MlflowPublicationStoreError && error.status === 409,
			);
			await assertStoreStatus(store.read(evaluationId), 500);
			await assertStoreStatus(store.claim(evaluationId), 500);
		} finally {
			await removeTemporaryDirectory(agentDir);
			await removeTemporaryDirectory(alternateAgentDir);
		}
	}
});

test("keeps a published claim when readback fails and restores its unknown state", async (t) => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-result-store-"));
	try {
		const { evaluationId } = await seedLinkedRun(agentDir);
		const path = claimPath(agentDir, evaluationId);
		const result = await runWithOneReadbackFailure(t, path, () =>
			new MlflowResultStore(agentDir).claim(evaluationId),
		);
		assert.equal(result.readbackFailures, 1);
		assert.equal(result.publishedBeforeFailure, true);
		assertStoreFailure(result.outcome, 500);
		assert.equal(await pathExists(path), true);
		assert.equal((await new MlflowResultStore(agentDir).read(evaluationId)).kind, "outcome_unknown");
		assert.equal((await new MlflowResultStore(agentDir).claim(evaluationId)).kind, "existing");
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("keeps a published receipt when readback fails and restores confirmed state", async (t) => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-result-store-"));
	try {
		const { evaluationId } = await seedLinkedRun(agentDir);
		const store = new MlflowResultStore(agentDir);
		await store.claim(evaluationId);
		const path = receiptPath(agentDir, evaluationId);
		const result = await runWithOneReadbackFailure(t, path, () => store.confirm(evaluationId));
		assert.equal(result.readbackFailures, 1);
		assert.equal(result.publishedBeforeFailure, true);
		assertStoreFailure(result.outcome, 500);
		assert.equal(await pathExists(path), true);
		assert.equal((await new MlflowResultStore(agentDir).read(evaluationId)).kind, "confirmed");
		assert.equal((await new MlflowResultStore(agentDir).claim(evaluationId)).kind, "existing");
	} finally {
		await removeTemporaryDirectory(agentDir);
	}
});

test("rejects source and receipt binding changes with fixed storage errors", async () => {
	for (const changedSource of [false, true]) {
		const agentDir = await mkdtemp(join(tmpdir(), "mlflow-result-store-"));
		const alternateAgentDir = await mkdtemp(join(tmpdir(), "mlflow-result-store-"));
		try {
			const { evaluationId } = await seedLinkedRun(agentDir);
			const store = new MlflowResultStore(agentDir);
			await store.claim(evaluationId);
			await store.confirm(evaluationId);
			if (changedSource) {
				await seedEvaluation(alternateAgentDir, evaluationId, true);
				await writeFile(
					runStorePath(agentDir, evaluationId),
					await readFile(runStorePath(alternateAgentDir, evaluationId)),
				);
				await assert.rejects(
					new MlflowPublicationStore(agentDir).readIntent(evaluationId),
					(error: unknown) => error instanceof MlflowPublicationStoreError && error.status === 409,
				);
			} else {
				const receiptPathname = receiptPath(agentDir, evaluationId);
				await alterJson(receiptPathname, (receipt) => {
					receipt.payloadHash = "0".repeat(64);
				});
			}
			await assertStoreStatus(store.read(evaluationId), 500);
		} finally {
			await removeTemporaryDirectory(agentDir);
			await removeTemporaryDirectory(alternateAgentDir);
		}
	}
});

async function seedLinkedRun(
	agentDir: string,
	evaluationId: string = randomUUID(),
	variant = false,
): Promise<{ evaluationId: string; record: MlEvaluationRunRecord }> {
	const { record } = await seedEvaluation(agentDir, evaluationId, variant);
	const publicationStore = new MlflowPublicationStore(agentDir);
	await publicationStore.createIntent(evaluationId, origin);
	await publicationStore.claimExperiment(evaluationId);
	await publicationStore.linkExperiment(evaluationId, "exp_1");
	await publicationStore.claimRun(evaluationId);
	await publicationStore.linkRun(evaluationId, "run_1");
	return { evaluationId, record };
}

async function seedEvaluation(
	agentDir: string,
	evaluationId: string = randomUUID(),
	variant = false,
): Promise<{ evaluationId: string; record: MlEvaluationRunRecord }> {
	const sampleId = variant ? "sample-2" : "sample-1";
	const predictions = [{ sample_id: sampleId, split: "test" as const, predicted_label: "positive" }];
	const predictionJson = JSON.stringify({ schemaVersion: 1, datasetId, annotationVersionId, predictions });
	const result: MlEvaluationResult = {
		metricVersion: 1,
		datasetId,
		annotationVersionId,
		predictionSha256: sha256(JSON.stringify(predictions)),
		classOrderSha256: sha256(JSON.stringify(["positive"])),
		classes: ["positive"],
		testCount: 1,
		predictionCoverage: 1,
		goldCoverage: 1,
		confusionMatrix: [[1]],
		accuracy: 1,
		perClassF1: [{ label: "positive", f1: 1 }],
		macroF1: 1,
		rows: [{ sample_id: sampleId, gold_label: "positive", predicted_label: "positive", correct: true }],
		provenance: { kind: "unknown" },
	};
	const store = new MlEvaluationRunStore(agentDir);
	await store.createOrRead(evaluationId, sha256(predictionJson), result);
	const record = await store.read(evaluationId);
	assert.ok(record);
	return { evaluationId, record };
}

function sha256(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

function expectedOperationId(evaluationId: string): string {
	return sha256(JSON.stringify(["personal-agent:mlflow-operation", 1, "result_log_batch", evaluationId]));
}

function expectedRunOperationId(evaluationId: string): string {
	return sha256(JSON.stringify(["personal-agent:mlflow-operation", 1, "run_create", evaluationId]));
}

function resultOperationsDirectory(agentDir: string): string {
	return join(agentDir, "ml", "evaluation", "mlflow-result-publications", "operations");
}

function claimPath(agentDir: string, evaluationId: string): string {
	return join(resultOperationsDirectory(agentDir), `${expectedOperationId(evaluationId)}.claim.json`);
}

function receiptPath(agentDir: string, evaluationId: string): string {
	return join(resultOperationsDirectory(agentDir), `${expectedOperationId(evaluationId)}.confirmed.json`);
}

function runStorePath(agentDir: string, evaluationId: string): string {
	return join(agentDir, "ml", "evaluation", "runs", `${evaluationId}.json`);
}

async function removeTemporaryDirectory(directory: string): Promise<void> {
	assert.ok(resolve(directory).startsWith(`${resolve(tmpdir())}${sep}`));
	await rm(directory, { recursive: true, force: true });
}

async function assertStoreStatus(operation: Promise<unknown>, status: 400 | 404 | 409 | 500): Promise<void> {
	await assert.rejects(operation, (error: unknown) => {
		assert.ok(error instanceof MlflowResultStoreError);
		assert.equal(error.status, status);
		assert.equal(error.message, resultStoreMessage(status));
		return true;
	});
}

function resultStoreMessage(status: 400 | 404 | 409 | 500): string {
	switch (status) {
		case 400:
			return "Invalid MLflow result publication input";
		case 404:
			return "MLflow result publication source or binding not found";
		case 409:
			return "MLflow result publication binding conflict";
		case 500:
			return "MLflow result publication storage operation failed";
	}
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

async function alterJson(path: string, mutate: (record: Record<string, unknown>) => void): Promise<void> {
	const value: unknown = JSON.parse(await readFile(path, "utf8"));
	const record = recordValue(value);
	mutate(record);
	await writeFile(path, JSON.stringify(record));
}

function recordValue(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("Expected a JSON object");
	}
	return value as Record<string, unknown>;
}

function unknownArray(value: unknown): unknown[] {
	if (!Array.isArray(value)) throw new Error("Expected a JSON array");
	return value;
}

function padToLimit(content: string, limit: number): string {
	const remaining = limit - Buffer.byteLength(content, "utf8");
	assert.ok(remaining >= 0);
	return content + " ".repeat(remaining);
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
): Promise<{
	outcome: PromiseSettledResult<T>;
	readbackFailures: number;
	publishedBeforeFailure: boolean;
}> {
	const mutableFsPromises = createRequire(import.meta.url)("node:fs/promises") as {
		lstat: typeof fsPromises.lstat;
	};
	const originalLstat = mutableFsPromises.lstat;
	let readbackFailures = 0;
	let publishedBeforeFailure = false;
	const interceptLstat = async (candidate: Parameters<typeof fsPromises.lstat>[0]) => {
		const metadata = await originalLstat(candidate);
		if (String(candidate) === path && readbackFailures === 0) {
			publishedBeforeFailure = metadata.isFile();
			readbackFailures++;
			throw Object.assign(new Error("injected readback failure"), { code: "EIO" });
		}
		return metadata;
	};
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
	return { outcome, readbackFailures, publishedBeforeFailure };
}

function isNodeError(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}

function assertStoreFailure(outcome: PromiseSettledResult<unknown>, status: 400 | 404 | 409 | 500): void {
	assert.equal(outcome.status, "rejected");
	assert.ok(outcome.reason instanceof MlflowResultStoreError);
	assert.equal(outcome.reason.status, status);
	assert.equal(outcome.reason.message, resultStoreMessage(status));
}
