import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AnnotationVersionQuota } from "../src/ml/annotation-quota.ts";
import {
	annotationVersionId,
	type StoredAnnotationSource,
	type StoredAnnotationVersion,
} from "../src/ml/annotations.ts";
import { type MlEvaluationRunRecord, MlEvaluationRunStore } from "../src/ml/evaluation/run-store.ts";
import { MlEvaluationService } from "../src/ml/evaluation/service.ts";
import { MlIntegration } from "../src/ml/integration.ts";
import type { MlAnnotationRow, MlAnnotationVersion } from "../src/ml/integration-types.ts";
import { startServer } from "../src/server.ts";
import { WorkbenchService } from "../src/service.ts";

test("evaluates and restores a local ML run through the loopback host", async () => {
	const harness = await createHarness();
	try {
		const runId = randomUUID();
		const response = await post(harness.host.url, "/api/ml/evaluations/runs", {
			runId,
			predictionJson: harness.predictionJson,
		});
		assert.equal(response.status, 200, await response.clone().text());
		const saved = await readRecord(response);
		assert.equal(saved.runId, runId);
		assert.deepEqual(saved.result.confusionMatrix, [
			[1, 1],
			[0, 2],
		]);
		assert.equal(saved.result.accuracy, 0.75);
		assert.ok(Math.abs(saved.result.macroF1 - 11 / 15) < Number.EPSILON);
		assert.equal(saved.result.provenance.kind, "unknown");
		assert.deepEqual(Object.keys(saved), [
			"schemaVersion",
			"runId",
			"createdAt",
			"predictionFileSha256",
			"result",
			"contentHash",
		]);
		assert.deepEqual(Object.keys(saved.result.rows[0] ?? {}), [
			"sample_id",
			"gold_label",
			"predicted_label",
			"correct",
		]);

		const restored = await fetch(`${harness.host.url}/api/ml/evaluations/runs/${runId}`);
		assert.equal(restored.status, 200);
		assert.deepEqual(await readRecord(restored), saved);

		const retry = await post(harness.host.url, "/api/ml/evaluations/runs", {
			runId,
			predictionJson: harness.predictionJson,
		});
		assert.equal(retry.status, 200);
		assert.deepEqual(await readRecord(retry), saved);

		const conflict = await post(harness.host.url, "/api/ml/evaluations/runs", {
			runId,
			predictionJson: `${harness.predictionJson}\n`,
		});
		assert.equal(conflict.status, 409);
		assert.deepEqual(await conflict.json(), {
			error: "ML evaluation request conflicts with existing run",
		});
	} finally {
		await harness.close();
	}
});

test("validates ML evaluation route, method, query, and request DTO", async () => {
	const harness = await createHarness();
	try {
		const runId = randomUUID();
		const validBody = { runId, predictionJson: harness.predictionJson };
		const invalidBodies: unknown[] = [
			{ ...validBody, extra: "not accepted" },
			{ runId: "not-a-uuid", predictionJson: harness.predictionJson },
			{ runId, predictionJson: 5 },
			{ predictionJson: harness.predictionJson },
		];
		for (const body of invalidBodies)
			assert.equal((await post(harness.host.url, "/api/ml/evaluations/runs", body)).status, 400);
		const malformedPredictions = await post(harness.host.url, "/api/ml/evaluations/runs", {
			runId: randomUUID(),
			predictionJson: "{",
		});
		assert.equal(malformedPredictions.status, 400);
		assert.deepEqual(await malformedPredictions.json(), { error: "Invalid ML evaluation input" });

		const missingSourceJson = harness.predictionJson.replace(harness.datasetId, "f".repeat(64));
		const missingSource = await post(harness.host.url, "/api/ml/evaluations/runs", {
			runId: randomUUID(),
			predictionJson: missingSourceJson,
		});
		assert.equal(missingSource.status, 404);
		assert.deepEqual(await missingSource.json(), { error: "ML evaluation source not found" });

		assert.equal((await post(harness.host.url, "/api/ml/evaluations/runs?unknown=1", validBody)).status, 400);
		assert.equal((await post(harness.host.url, "/api/ml/evaluations/runs?x=1&x=2", validBody)).status, 400);
		assert.equal((await fetch(`${harness.host.url}/api/ml/evaluations/runs/${runId}?unknown=1`)).status, 400);
		assert.equal((await fetch(`${harness.host.url}/api/ml/evaluations/runs/${runId}?x=1&x=2`)).status, 400);
		assert.equal((await fetch(`${harness.host.url}/api/ml/evaluations/runs/${runId}?bad=%ZZ`)).status, 400);

		assert.equal((await fetch(`${harness.host.url}/api/ml/evaluations/runs`)).status, 405);
		assert.equal((await post(harness.host.url, `/api/ml/evaluations/runs/${runId}`, {})).status, 405);
		assert.equal((await fetch(`${harness.host.url}/api/ml/evaluations/runs/not-a-uuid`)).status, 400);
		const getWithBody = await rawRequest(
			harness.host.url,
			`/api/ml/evaluations/runs/${runId}`,
			"GET",
			Buffer.from("{}"),
		);
		assert.equal(getWithBody.status, 400);
		assert.equal((await fetch(`${harness.host.url}/api/ml/evaluations/unknown`)).status, 404);
		assert.equal((await post(harness.host.url, "/api/ml/evaluations/unknown", {})).status, 404);

		const missing = await fetch(`${harness.host.url}/api/ml/evaluations/runs/${randomUUID()}`);
		assert.equal(missing.status, 404);
		assert.deepEqual(await missing.json(), { error: "ML evaluation run not found" });
	} finally {
		await harness.close();
	}
});

test("keeps origin, content type, UTF-8, and body limits at the HTTP boundary", async () => {
	const harness = await createHarness();
	try {
		const body = JSON.stringify({ runId: randomUUID(), predictionJson: harness.predictionJson });
		const wrongOrigin = await fetch(`${harness.host.url}/api/ml/evaluations/runs`, {
			method: "POST",
			headers: { "content-type": "application/json", Origin: "https://evil.example" },
			body,
		});
		assert.equal(wrongOrigin.status, 403);

		const wrongType = await fetch(`${harness.host.url}/api/ml/evaluations/runs`, {
			method: "POST",
			headers: { Origin: harness.host.url },
			body,
		});
		assert.equal(wrongType.status, 415);

		const invalidUtf8 = await rawPost(
			harness.host.url,
			"/api/ml/evaluations/runs",
			Buffer.from([0x7b, 0x22, 0x72, 0x75, 0x6e, 0x49, 0x64, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]),
		);
		assert.equal(invalidUtf8.status, 400);
		assert.match(invalidUtf8.body, /valid UTF-8/);

		const runId = randomUUID();
		const exactWireBytes = 7 * 1024 * 1024;
		const prefix = `{"runId":${JSON.stringify(runId)},"predictionJson":"`;
		const suffix = `"}`;
		const innerPadding = " ".repeat(exactWireBytes - Buffer.byteLength(prefix) - Buffer.byteLength(suffix));
		const atLimit = Buffer.from(`${prefix}${innerPadding}${suffix}`);
		assert.equal(atLimit.byteLength, exactWireBytes);
		const acceptedWireLimit = await rawPost(harness.host.url, "/api/ml/evaluations/runs", atLimit);
		assert.equal(acceptedWireLimit.status, 413);
		assert.match(acceptedWireLimit.body, /ML evaluation input exceeds size limit/);

		const overLimit = await rawPost(
			harness.host.url,
			"/api/ml/evaluations/runs",
			Buffer.concat([atLimit, Buffer.from(" ")]),
		);
		assert.equal(overLimit.status, 413);
		assert.match(overLimit.body, /7 MiB/);

		const serviceLimit = await post(harness.host.url, "/api/ml/evaluations/runs", {
			runId: randomUUID(),
			predictionJson: " ".repeat(1024 * 1024 + 1),
		});
		assert.equal(serviceLimit.status, 413);
		assert.match(await serviceLimit.text(), /ML evaluation input exceeds size limit/);

		const existingRouteLimit = await post(harness.host.url, "/api/ml/preview", {
			datasetId: harness.datasetId,
			padding: "x".repeat(65_500),
		});
		assert.equal(existingRouteLimit.status, 413);
		assert.match(await existingRouteLimit.text(), /64 KiB/);
	} finally {
		await harness.close();
	}
});

test("returns fixed errors for unavailable service and unknown failures", async () => {
	const unavailable = await createBareHost();
	try {
		const response = await post(unavailable.host.url, "/api/ml/evaluations/runs", {
			runId: randomUUID(),
			predictionJson: "{}",
		});
		assert.equal(response.status, 503);
		assert.deepEqual(await response.json(), { error: "Local ML evaluation is disabled" });
	} finally {
		await unavailable.close();
	}

	const harness = await createHarness();
	try {
		harness.evaluation.evaluate = async () => {
			throw new Error("C:\\private-profile\\secret.json");
		};
		const response = await post(harness.host.url, "/api/ml/evaluations/runs", {
			runId: randomUUID(),
			predictionJson: harness.predictionJson,
		});
		assert.equal(response.status, 500);
		const body = await response.text();
		const errorBody: unknown = JSON.parse(body);
		assert.deepEqual(errorBody, { error: "ML evaluation operation failed" });
		assert.ok(!body.includes("private-profile"));
		assert.ok(!body.includes("secret.json"));
	} finally {
		await harness.close();
	}
});

test("shutdown drains accepted evaluation before settling its ML source", async () => {
	const harness = await createHarness();
	const sourceEntered = Promise.withResolvers<void>();
	const releaseSource = Promise.withResolvers<void>();
	const mlSettleStarted = Promise.withResolvers<void>();
	const releaseMlSettle = Promise.withResolvers<void>();
	let shutdown: Promise<void> | undefined;
	let closeOutcome: Promise<{ kind: "closed" } | { kind: "failed"; error: unknown }> | undefined;
	let requestResult: Promise<void> | undefined;
	const unhandledRejections: unknown[] = [];
	const onUnhandledRejection = (reason: unknown) => unhandledRejections.push(reason);
	const cleanupFailure = new Error("controlled service cleanup failure");
	const originalDataset = harness.ml.dataset.bind(harness.ml);
	const originalMlSettle = harness.ml.settle.bind(harness.ml);
	const originalDispose = harness.workbench.dispose.bind(harness.workbench);
	harness.ml.dataset = async (id) => {
		sourceEntered.resolve();
		await releaseSource.promise;
		return originalDataset(id);
	};
	harness.ml.settle = async () => {
		mlSettleStarted.resolve();
		await releaseMlSettle.promise;
		await originalMlSettle();
	};
	harness.workbench.dispose = async () => {
		throw cleanupFailure;
	};
	process.on("unhandledRejection", onUnhandledRejection);
	try {
		const runId = randomUUID();
		requestResult = post(harness.host.url, "/api/ml/evaluations/runs", {
			runId,
			predictionJson: harness.predictionJson,
		})
			.then(async (response) => {
				await response.arrayBuffer();
			})
			.catch(() => undefined);
		assert.equal(await resolvesWithin(sourceEntered.promise, 1000), true, "evaluation reaches the fixed ML source");

		const evaluationDrained = harness.evaluation.settle();
		const newRequest = await post(harness.host.url, "/api/ml/evaluations/runs", {
			runId: randomUUID(),
			predictionJson: harness.predictionJson,
		});
		assert.equal(newRequest.status, 503);
		assert.deepEqual(await newRequest.json(), { error: "ML evaluation service is closing" });

		shutdown = harness.host.close();
		closeOutcome = shutdown.then(
			() => ({ kind: "closed" as const }),
			(error: unknown) => ({ kind: "failed" as const, error }),
		);
		await new Promise<void>((resolve) => setTimeout(resolve, 30));
		assert.equal(unhandledRejections.length, 0, "parallel cleanup rejection is observed immediately");
		assert.equal(await resolvesWithin(mlSettleStarted.promise, 20), false);
		assert.equal(await resolvesWithin(closeOutcome, 20), false);

		releaseSource.resolve();
		await evaluationDrained;
		assert.equal(await resolvesWithin(mlSettleStarted.promise, 100), true);
		assert.equal(await resolvesWithin(closeOutcome, 20), false);
		releaseMlSettle.resolve();
		const outcome = await closeOutcome;
		assert.ok(outcome.kind === "failed" && outcome.error === cleanupFailure);
		await requestResult;
		assert.equal((await new MlEvaluationRunStore(harness.agentDir).read(runId))?.runId, runId);
	} finally {
		releaseSource.resolve();
		releaseMlSettle.resolve();
		if (shutdown) await shutdown.catch(() => undefined);
		else await harness.host.close().catch(() => undefined);
		harness.workbench.dispose = originalDispose;
		await originalDispose();
		await rm(harness.root, { recursive: true, force: true });
		await requestResult;
		process.off("unhandledRejection", onUnhandledRejection);
	}
});

interface Harness {
	root: string;
	agentDir: string;
	ml: MlIntegration;
	evaluation: MlEvaluationService;
	workbench: WorkbenchService;
	host: Awaited<ReturnType<typeof startServer>>;
	predictionJson: string;
	datasetId: string;
	close(): Promise<void>;
}

async function createHarness(): Promise<Harness> {
	const root = await mkdtemp(join(tmpdir(), "workbench-ml-evaluation-http-"));
	const agentDir = join(root, "agent");
	await mkdir(agentDir);
	const workbench = await WorkbenchService.create({ cwd: root, agentDir });
	const ml = await MlIntegration.create(agentDir);
	const gold = ["N", "N", "P", "P"];
	const predicted = ["N", "P", "P", "P"];
	const dataset = await ml.createDataset({
		name: "local fixture",
		format: "json",
		content: JSON.stringify(
			gold.map((label, index) => ({
				sample_id: `s${index + 1}`,
				text: "private fixture text",
				label,
				split: "test",
			})),
		),
	});
	const operationId = "d".repeat(64);
	const source: StoredAnnotationSource[] = [];
	const rows: MlAnnotationRow[] = gold.map((label, index) => ({
		sampleId: `s${index + 1}`,
		taskId: index + 1,
		split: "test",
		status: "consistent",
		resolvedLabel: label,
		annotations: [{ id: index + 1, label, updatedAt: "2026-12-07T00:00:00.000Z" }],
	}));
	const versionId = annotationVersionId(dataset.manifest.id, 1, operationId, rows, source);
	const annotationVersion: MlAnnotationVersion = {
		id: versionId,
		datasetId: dataset.manifest.id,
		projectId: 1,
		createdAt: "2026-12-07T00:00:00.000Z",
		labeledCount: rows.length,
		unlabeledCount: 0,
		conflictCount: 0,
		rows,
	};
	const storedVersion: StoredAnnotationVersion = {
		version: 2,
		operationId,
		source,
		annotationVersion,
	};
	const quota = new AnnotationVersionQuota(join(agentDir, "ml", "label-studio", "annotations"));
	assert.equal((await quota.publish(dataset.manifest.id, versionId, JSON.stringify(storedVersion))).kind, "created");
	const evaluation = new MlEvaluationService(agentDir, ml);
	const host = await startServer({ service: workbench, ml, mlEvaluation: evaluation, port: 0, publicDir: root });
	return {
		root,
		agentDir,
		ml,
		evaluation,
		workbench,
		host,
		datasetId: dataset.manifest.id,
		predictionJson: JSON.stringify({
			schemaVersion: 1,
			datasetId: dataset.manifest.id,
			annotationVersionId: versionId,
			predictions: predicted.map((label, index) => ({
				sample_id: `s${index + 1}`,
				split: "test",
				predicted_label: label,
			})),
		}),
		close: async () => {
			await host.close();
			await rm(root, { recursive: true, force: true });
		},
	};
}

async function createBareHost(): Promise<{ host: Awaited<ReturnType<typeof startServer>>; close(): Promise<void> }> {
	const root = await mkdtemp(join(tmpdir(), "workbench-ml-evaluation-disabled-http-"));
	const agentDir = join(root, "agent");
	await mkdir(agentDir);
	const workbench = await WorkbenchService.create({ cwd: root, agentDir });
	const ml = await MlIntegration.create(agentDir);
	const host = await startServer({ service: workbench, ml, port: 0, publicDir: root });
	return {
		host,
		close: async () => {
			await host.close();
			await rm(root, { recursive: true, force: true });
		},
	};
}

function post(url: string, path: string, body: unknown): Promise<Response> {
	return fetch(`${url}${path}`, {
		method: "POST",
		headers: { "content-type": "application/json", Origin: url },
		body: JSON.stringify(body),
	});
}

function rawPost(url: string, path: string, body: Buffer): Promise<{ status: number; body: string }> {
	return rawRequest(url, path, "POST", body);
}

function rawRequest(
	url: string,
	path: string,
	method: string,
	body: Buffer,
): Promise<{ status: number; body: string }> {
	const target = new URL(url);
	return new Promise((resolve, reject) => {
		const outgoing = request(
			{
				hostname: "127.0.0.1",
				port: Number(target.port),
				path,
				method,
				headers: {
					"content-type": "application/json",
					"content-length": body.byteLength,
					Origin: url,
				},
			},
			(incoming) => {
				const chunks: Buffer[] = [];
				incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
				incoming.on("end", () =>
					resolve({ status: incoming.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
				);
			},
		);
		outgoing.on("error", reject);
		outgoing.end(body);
	});
}

async function resolvesWithin(promise: Promise<unknown>, durationMs: number): Promise<boolean> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			promise.then(() => true),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), durationMs);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

async function readRecord(response: Response): Promise<MlEvaluationRunRecord> {
	const value: unknown = await response.json();
	assert.ok(value && typeof value === "object" && !Array.isArray(value));
	return value as MlEvaluationRunRecord;
}
