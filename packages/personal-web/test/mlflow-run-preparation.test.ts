import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { test } from "node:test";
import { MlflowPublicationStore } from "../src/ml/evaluation/mlflow-publication-store.ts";
import {
	MlflowRunPreparationError,
	type MlflowRunPreparationInput,
	MlflowRunPreparer,
} from "../src/ml/evaluation/mlflow-run-preparation.ts";
import { MlflowTrackingClient } from "../src/ml/evaluation/mlflow-tracking-client.ts";
import { type MlEvaluationRunRecord, MlEvaluationRunStore } from "../src/ml/evaluation/run-store.ts";
import type { MlEvaluationResult } from "../src/ml/evaluation/types.ts";

const datasetId = "a".repeat(64);
const annotationVersionId = "b".repeat(64);

interface FauxRequest {
	method: string;
	path: string;
	headers: IncomingHttpHeaders;
	body: unknown;
}

interface FauxServer {
	url: string;
	requests: FauxRequest[];
	requestCount(): number;
	close(): Promise<void>;
}

type FauxHandler = (request: FauxRequest, response: ServerResponse) => void | Promise<void>;

interface TestGate {
	wait: Promise<void>;
	open(): void;
}

function createGate(): TestGate {
	let open!: () => void;
	const wait = new Promise<void>((resolveGate) => {
		open = resolveGate;
	});
	return { wait, open: () => open() };
}

async function waitForGate(gate: TestGate, checkpoint: string, server: FauxServer): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			gate.wait,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => {
					const requests = server.requests.map(
						(request) => `${request.method} ${new URL(request.path, server.url).pathname}`,
					);
					reject(new Error(`Timed out waiting for ${checkpoint}; requests: ${requests.join(", ")}`));
				}, 5_000);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

async function startFauxServer(handler: FauxHandler): Promise<FauxServer> {
	const requests: FauxRequest[] = [];
	const server = createServer((incoming, response) => {
		void readRequest(incoming)
			.then(async (request) => {
				requests.push(request);
				await handler(request, response);
			})
			.catch(() => {
				if (!response.headersSent) response.writeHead(500).end();
			});
	});
	await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return {
		url: `http://127.0.0.1:${address.port}`,
		requests,
		requestCount: () => requests.length,
		close: async () => {
			server.closeAllConnections();
			await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
		},
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function readRequest(request: IncomingMessage): Promise<FauxRequest> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(Buffer.from(chunk));
	const rawBody = Buffer.concat(chunks).toString("utf8");
	let body: unknown;
	if (rawBody.length > 0) body = JSON.parse(rawBody);
	return {
		method: request.method ?? "",
		path: request.url ?? "/",
		headers: request.headers,
		body,
	};
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
	response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
}

function requireRecord(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) throw new Error("Expected object");
	return value;
}

function sha256(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

async function seedEvaluation(
	agentDir: string,
	evaluationId: string,
	predictedLabel = "P",
): Promise<MlEvaluationRunRecord> {
	const predictions = [{ sample_id: "s1", split: "test" as const, predicted_label: predictedLabel }];
	const predictionJson = JSON.stringify({ schemaVersion: 1, datasetId, annotationVersionId, predictions });
	const result: MlEvaluationResult = {
		metricVersion: 1,
		datasetId,
		annotationVersionId,
		predictionSha256: sha256(JSON.stringify(predictions)),
		classOrderSha256: sha256(JSON.stringify([predictedLabel])),
		classes: [predictedLabel],
		testCount: 1,
		predictionCoverage: 1,
		goldCoverage: 1,
		confusionMatrix: [[1]],
		accuracy: 1,
		perClassF1: [{ label: predictedLabel, f1: 1 }],
		macroF1: 1,
		rows: [{ sample_id: "s1", gold_label: predictedLabel, predicted_label: predictedLabel, correct: true }],
		provenance: { kind: "unknown" },
	};
	const stored = await new MlEvaluationRunStore(agentDir).createOrRead(evaluationId, sha256(predictionJson), result);
	return stored.record;
}

function runFixture(evaluationId: string, contentHash: string, createdAt: string, experimentId: string, runId: string) {
	return {
		info: {
			run_id: runId,
			experiment_id: experimentId,
			status: "RUNNING",
			lifecycle_stage: "active",
			start_time: Date.parse(createdAt),
			end_time: 0,
			run_name: `personal-agent-eval-${evaluationId}`,
		},
		data: {
			metrics: [],
			params: [],
			tags: [
				{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
				{ key: "personal_agent_schema_version", value: "1" },
				{ key: "personal_agent_run_content_hash", value: contentHash },
				{ key: "personal_agent_eval_id", value: evaluationId },
			],
		},
	};
}

async function claimUnknownRun(
	store: MlflowPublicationStore,
	evaluationId: string,
	baseUrl: string,
	experimentId: string,
): Promise<void> {
	await store.createIntent(evaluationId, baseUrl);
	assert.equal((await store.claimExperiment(evaluationId)).kind, "first_claim");
	await store.linkExperiment(evaluationId, experimentId);
	assert.equal((await store.claimRun(evaluationId)).kind, "first_claim");
}

interface SameEvaluationRaceServer {
	faux: FauxServer;
	experimentCreateReached: TestGate;
	runCreateReached: TestGate;
	releaseExperimentCreate: TestGate;
	releaseRunCreate: TestGate;
}

async function startSameEvaluationRaceServer(
	evaluationId: string,
	localRun: MlEvaluationRunRecord,
	experimentId: string,
): Promise<SameEvaluationRaceServer> {
	const experimentCreateReached = createGate();
	const runCreateReached = createGate();
	const releaseExperimentCreate = createGate();
	const releaseRunCreate = createGate();
	const experiment = {
		experiment_id: experimentId,
		name: "personal-agent-ml-evaluation-v1",
		lifecycle_stage: "active",
		tags: [
			{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
			{ key: "personal_agent_schema_version", value: "1" },
		],
	};
	const run = runFixture(evaluationId, localRun.contentHash, localRun.createdAt, experimentId, "run-concurrent");
	let experimentExists = false;
	let runExists = false;
	const faux = await startFauxServer(async (request, response) => {
		const url = new URL(request.path, "http://local");
		if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get-by-name") {
			if (!experimentExists) {
				sendJson(response, 404, { error_code: "RESOURCE_DOES_NOT_EXIST" });
			} else {
				sendJson(response, 200, { experiment });
			}
		} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/experiments/create") {
			if (experimentExists) {
				sendJson(response, 400, { error_code: "RESOURCE_ALREADY_EXISTS" });
			} else {
				experimentExists = true;
				experimentCreateReached.open();
				await releaseExperimentCreate.wait;
				if (!response.destroyed) sendJson(response, 200, { experiment_id: experimentId });
			}
		} else if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
			sendJson(response, 200, { experiment });
		} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/runs/create") {
			runExists = true;
			runCreateReached.open();
			await releaseRunCreate.wait;
			if (!response.destroyed) sendJson(response, 200, { run });
		} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/runs/search") {
			sendJson(response, 200, { runs: runExists ? [run] : [] });
		} else if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/runs/get") {
			if (runExists) sendJson(response, 200, { run });
			else sendJson(response, 404, { error_code: "RESOURCE_DOES_NOT_EXIST" });
		} else {
			sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
		}
	});
	return {
		faux,
		experimentCreateReached,
		runCreateReached,
		releaseExperimentCreate,
		releaseRunCreate,
	};
}

async function verifySameEvaluationRace(ownerKind: "same_instance" | "two_instances"): Promise<void> {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const firstPreparer = new MlflowRunPreparer(agentDir);
	const secondPreparer = ownerKind === "same_instance" ? firstPreparer : new MlflowRunPreparer(agentDir);
	const finalPreparer = new MlflowRunPreparer(agentDir);
	const preparers = new Set([firstPreparer, secondPreparer, finalPreparer]);
	let race: SameEvaluationRaceServer | undefined;
	let accepted: Array<ReturnType<MlflowRunPreparer["prepare"]>> = [];
	try {
		const evaluationId = randomUUID();
		const localRun = await seedEvaluation(agentDir, evaluationId);
		const experimentId = "experiment-concurrent";
		race = await startSameEvaluationRaceServer(evaluationId, localRun, experimentId);
		const first = firstPreparer.prepare({
			evaluationId,
			baseUrl: race.faux.url,
			signal: new AbortController().signal,
		});
		const second = secondPreparer.prepare({
			evaluationId,
			baseUrl: race.faux.url,
			signal: new AbortController().signal,
		});
		accepted = [first, second];
		await waitForGate(race.experimentCreateReached, "experiment create", race.faux);
		race.releaseExperimentCreate.open();
		await waitForGate(race.runCreateReached, "run create", race.faux);
		race.releaseRunCreate.open();
		await Promise.all(accepted);
		const prepared = await finalPreparer.prepare({
			evaluationId,
			baseUrl: race.faux.url,
			signal: new AbortController().signal,
		});
		assert.deepEqual(prepared, {
			kind: "prepared",
			evaluationId,
			experimentId,
			remoteRunId: "run-concurrent",
		});
		assert.equal(race.faux.requests.filter((request) => request.path.includes("/experiments/create")).length, 1);
		assert.equal(race.faux.requests.filter((request) => request.path.includes("/runs/create")).length, 1);
	} finally {
		race?.releaseExperimentCreate.open();
		race?.releaseRunCreate.open();
		await Promise.allSettled(accepted);
		await Promise.all([...preparers].map((preparer) => preparer.settle()));
		if (race) await race.faux.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
}

test("same-tick calls on one preparer share the same permanent claims", () =>
	verifySameEvaluationRace("same_instance"));

test("two preparer instances share the same evaluation claims", () => verifySameEvaluationRace("two_instances"));

test("a concurrent run claim loser follows read-only recovery", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const preparer = new MlflowRunPreparer(agentDir);
	let server: FauxServer | undefined;
	const bothSawMissing = createGate();
	const releaseMissingReads = createGate();
	const existingClaimReturned = createGate();
	const releaseExistingClaim = createGate();
	const runCreateReached = createGate();
	const releaseRunCreate = createGate();
	const originalReadRun = MlflowPublicationStore.prototype.readRun;
	const originalClaimRun = MlflowPublicationStore.prototype.claimRun;
	let missingReadCount = 0;
	let readRunPatched = false;
	let claimRunPatched = false;
	const restoreMethods = (): void => {
		if (readRunPatched) MlflowPublicationStore.prototype.readRun = originalReadRun;
		if (claimRunPatched) MlflowPublicationStore.prototype.claimRun = originalClaimRun;
		readRunPatched = false;
		claimRunPatched = false;
	};
	let accepted: Array<ReturnType<MlflowRunPreparer["prepare"]>> = [];
	try {
		const evaluationId = randomUUID();
		const localRun = await seedEvaluation(agentDir, evaluationId);
		const experimentId = "experiment-run-claim-race";
		const remoteRunId = "run-claim-race";
		const experiment = {
			experiment_id: experimentId,
			name: "personal-agent-ml-evaluation-v1",
			lifecycle_stage: "active",
			tags: [
				{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
				{ key: "personal_agent_schema_version", value: "1" },
			],
		};
		const run = runFixture(evaluationId, localRun.contentHash, localRun.createdAt, experimentId, remoteRunId);
		let runExists = false;
		server = await startFauxServer(async (request, response) => {
			const url = new URL(request.path, "http://local");
			if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
				sendJson(response, 200, { experiment });
			} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/runs/create") {
				runExists = true;
				runCreateReached.open();
				await releaseRunCreate.wait;
				if (!response.destroyed) sendJson(response, 200, { run });
			} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/runs/search") {
				sendJson(response, 200, { runs: runExists ? [run] : [] });
			} else if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/runs/get") {
				if (runExists) sendJson(response, 200, { run });
				else sendJson(response, 404, { error_code: "RESOURCE_DOES_NOT_EXIST" });
			} else {
				sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
			}
		});
		const store = new MlflowPublicationStore(agentDir);
		await store.createIntent(evaluationId, server.url);
		assert.equal((await store.claimExperiment(evaluationId)).kind, "first_claim");
		await store.linkExperiment(evaluationId, experimentId);
		MlflowPublicationStore.prototype.readRun = async function (this: MlflowPublicationStore, id: string) {
			const result = await originalReadRun.call(this, id);
			if (result.kind === "missing") {
				missingReadCount++;
				if (missingReadCount === 2) bothSawMissing.open();
				await releaseMissingReads.wait;
			}
			return result;
		};
		readRunPatched = true;
		MlflowPublicationStore.prototype.claimRun = async function (this: MlflowPublicationStore, id: string) {
			const result = await originalClaimRun.call(this, id);
			if (result.kind === "existing") {
				existingClaimReturned.open();
				await releaseExistingClaim.wait;
			}
			return result;
		};
		claimRunPatched = true;
		const faux = server;
		assert.ok(faux);
		accepted = [
			preparer.prepare({ evaluationId, baseUrl: faux.url, signal: new AbortController().signal }),
			preparer.prepare({ evaluationId, baseUrl: faux.url, signal: new AbortController().signal }),
		];
		await waitForGate(bothSawMissing, "both run reads observed missing", faux);
		releaseMissingReads.open();
		await waitForGate(existingClaimReturned, "existing run claim returned", faux);
		await waitForGate(runCreateReached, "first CreateRun reached", faux);
		releaseExistingClaim.open();
		const early = await Promise.race(accepted);
		assert.equal(faux.requests.filter((request) => request.path.includes("/runs/search")).length, 1);
		assert.equal(early.kind, "prepared");
		releaseRunCreate.open();
		assert.equal((await Promise.all(accepted)).filter((result) => result.kind === "prepared").length, 2);
	} finally {
		releaseMissingReads.open();
		releaseExistingClaim.open();
		releaseRunCreate.open();
		restoreMethods();
		await Promise.allSettled(accepted);
		await preparer.settle();
		if (server) await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("different evaluations share a raced experiment and keep separate run claims", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const preparer = new MlflowRunPreparer(agentDir);
	let evaluations: Array<{ evaluationId: string; localRun: MlEvaluationRunRecord }> = [];
	let server: FauxServer | undefined;
	const reachedInitialLookups = createGate();
	const releaseInitialLookups = createGate();
	const reachedFirstCreate = createGate();
	const reachedRecoveryLookup = createGate();
	const releaseFirstCreate = createGate();
	try {
		const firstEvaluationId = randomUUID();
		const secondEvaluationId = randomUUID();
		evaluations = [
			{ evaluationId: firstEvaluationId, localRun: await seedEvaluation(agentDir, firstEvaluationId) },
			{ evaluationId: secondEvaluationId, localRun: await seedEvaluation(agentDir, secondEvaluationId) },
		];
		const experimentId = "experiment-shared-race";
		const experiment = {
			experiment_id: experimentId,
			name: "personal-agent-ml-evaluation-v1",
			lifecycle_stage: "active",
			tags: [
				{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
				{ key: "personal_agent_schema_version", value: "1" },
			],
		};
		const remoteRuns = new Map<string, ReturnType<typeof runFixture>>();
		let experimentExists = false;
		let initialLookupCount = 0;
		let experimentCreateCount = 0;
		let successfulExperimentCreateCount = 0;
		const runCreateCountByEvaluation = new Map<string, number>();
		const faux = await startFauxServer(async (request, response) => {
			const url = new URL(request.path, "http://local");
			if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get-by-name") {
				if (!experimentExists) {
					if (initialLookupCount < evaluations.length) {
						initialLookupCount++;
						if (initialLookupCount === evaluations.length) reachedInitialLookups.open();
						await releaseInitialLookups.wait;
						sendJson(response, 404, { error_code: "RESOURCE_DOES_NOT_EXIST" });
					} else {
						await reachedFirstCreate.wait;
						reachedRecoveryLookup.open();
						sendJson(response, 200, { experiment });
					}
				} else {
					reachedRecoveryLookup.open();
					sendJson(response, 200, { experiment });
				}
			} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/experiments/create") {
				experimentCreateCount++;
				if (experimentExists) {
					sendJson(response, 400, { error_code: "RESOURCE_ALREADY_EXISTS" });
				} else {
					experimentExists = true;
					successfulExperimentCreateCount++;
					reachedFirstCreate.open();
					await releaseFirstCreate.wait;
					if (!response.destroyed) sendJson(response, 200, { experiment_id: experimentId });
				}
			} else if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
				sendJson(response, 200, { experiment });
			} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/runs/create") {
				const body = requireRecord(request.body);
				const runName = body.run_name;
				const evaluation = evaluations.find((item) => `personal-agent-eval-${item.evaluationId}` === runName);
				if (!evaluation) {
					sendJson(response, 500, { error_code: "UNKNOWN_EVALUATION" });
				} else {
					const count = (runCreateCountByEvaluation.get(evaluation.evaluationId) ?? 0) + 1;
					runCreateCountByEvaluation.set(evaluation.evaluationId, count);
					const run = runFixture(
						evaluation.evaluationId,
						evaluation.localRun.contentHash,
						evaluation.localRun.createdAt,
						experimentId,
						`run-${evaluation.evaluationId.slice(0, 8)}`,
					);
					remoteRuns.set(run.info.run_id, run);
					sendJson(response, 200, { run });
				}
			} else if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/runs/get") {
				const runId = url.searchParams.get("run_id");
				const run = runId === null ? undefined : remoteRuns.get(runId);
				if (run) sendJson(response, 200, { run });
				else sendJson(response, 404, { error_code: "RESOURCE_DOES_NOT_EXIST" });
			} else {
				sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
			}
		});
		server = faux;
		const initial = evaluations.map((item) =>
			preparer.prepare({
				evaluationId: item.evaluationId,
				baseUrl: faux.url,
				signal: new AbortController().signal,
			}),
		);
		await waitForGate(reachedInitialLookups, "both initial lookups", faux);
		releaseInitialLookups.open();
		await waitForGate(reachedFirstCreate, "first experiment create", faux);
		await waitForGate(reachedRecoveryLookup, "second evaluation recovery lookup", faux);
		releaseFirstCreate.open();
		const initialResults = await Promise.all(initial);
		assert.equal(initialResults.filter((result) => result.kind === "prepared").length, 2);
		assert.equal(experimentCreateCount, 1);
		assert.equal(successfulExperimentCreateCount, 1);
		const retries = await Promise.all(
			evaluations.map((item) =>
				preparer.prepare({
					evaluationId: item.evaluationId,
					baseUrl: faux.url,
					signal: new AbortController().signal,
				}),
			),
		);
		assert.equal(retries.filter((result) => result.kind === "prepared").length, 2);
		assert.equal(experimentCreateCount, 1);
		assert.deepEqual([...runCreateCountByEvaluation.values()].sort(), [1, 1]);
	} finally {
		releaseInitialLookups.open();
		releaseFirstCreate.open();
		await preparer.settle();
		if (server) await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("rejects an invalid target before creating local publication files", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const preparer = new MlflowRunPreparer(agentDir);
	const targetSentinel = "https://private-base-url-sentinel.invalid/path?token=private-url-token";
	try {
		await assert.rejects(
			preparer.prepare({
				evaluationId: randomUUID(),
				baseUrl: targetSentinel,
				signal: new AbortController().signal,
			}),
			(error: unknown) =>
				error instanceof MlflowRunPreparationError &&
				error.status === 400 &&
				error.message === "Invalid MLflow preparation input" &&
				!error.message.includes(targetSentinel),
		);
		assert.deepEqual(await readdir(agentDir), []);
	} finally {
		await preparer.settle();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("a missing local evaluation source returns a fixed 404 without creating files", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const preparer = new MlflowRunPreparer(agentDir);
	try {
		const evaluationId = randomUUID();
		await assert.rejects(
			preparer.prepare({
				evaluationId,
				baseUrl: "http://127.0.0.1:1",
				signal: new AbortController().signal,
			}),
			(error: unknown) =>
				error instanceof MlflowRunPreparationError &&
				error.status === 404 &&
				error.message === "MLflow preparation source or intent not found" &&
				!error.message.includes(agentDir),
		);
		assert.deepEqual(await readdir(agentDir), []);
	} finally {
		await preparer.settle();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("a changed local source returns a fixed 409 before remote access", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const preparer = new MlflowRunPreparer(agentDir);
	try {
		const evaluationId = randomUUID();
		const original = await seedEvaluation(agentDir, evaluationId);
		const baseUrl = "http://127.0.0.1:1";
		const store = new MlflowPublicationStore(agentDir);
		await store.createIntent(evaluationId, baseUrl);
		const runPath = join(agentDir, "ml", "evaluation", "runs", `${evaluationId}.json`);
		assert.ok(resolve(runPath).startsWith(`${resolve(agentDir)}${sep}`));
		await rm(runPath);
		const replacement = await seedEvaluation(agentDir, evaluationId, "Q");
		assert.notEqual(replacement.contentHash, original.contentHash);
		await assert.rejects(
			preparer.reconcile({ evaluationId, baseUrl, signal: new AbortController().signal }),
			(error: unknown) =>
				error instanceof MlflowRunPreparationError &&
				error.status === 409 &&
				error.message === "MLflow preparation binding conflict" &&
				!error.message.includes(runPath),
		);
	} finally {
		await preparer.settle();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("a changed publication origin returns a fixed 409 before remote access", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const preparer = new MlflowRunPreparer(agentDir);
	try {
		const evaluationId = randomUUID();
		await seedEvaluation(agentDir, evaluationId);
		await new MlflowPublicationStore(agentDir).createIntent(evaluationId, "http://127.0.0.1:1");
		await assert.rejects(
			preparer.prepare({
				evaluationId,
				baseUrl: "http://127.0.0.1:2",
				signal: new AbortController().signal,
			}),
			(error: unknown) =>
				error instanceof MlflowRunPreparationError &&
				error.status === 409 &&
				error.message === "MLflow preparation binding conflict" &&
				!error.message.includes("127.0.0.1"),
		);
	} finally {
		await preparer.settle();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("local evaluation storage errors return a fixed 500 without path details", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const preparer = new MlflowRunPreparer(agentDir);
	const storageSentinel = "private-local-storage-sentinel";
	try {
		await writeFile(join(agentDir, "ml"), storageSentinel);
		await assert.rejects(
			preparer.prepare({
				evaluationId: randomUUID(),
				baseUrl: "http://127.0.0.1:1",
				signal: new AbortController().signal,
			}),
			(error: unknown) =>
				error instanceof MlflowRunPreparationError &&
				error.status === 500 &&
				error.message === "MLflow preparation storage operation failed" &&
				!error.message.includes(agentDir) &&
				!error.message.includes(storageSentinel),
		);
		assert.equal(await readFile(join(agentDir, "ml"), "utf8"), storageSentinel);
	} finally {
		await preparer.settle();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("a corrupt publication claim returns a fixed 500 without reading MLflow", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const preparer = new MlflowRunPreparer(agentDir);
	const corruptionSentinel = "private-publication-corruption-sentinel";
	try {
		const evaluationId = randomUUID();
		const baseUrl = "http://127.0.0.1:1";
		await seedEvaluation(agentDir, evaluationId);
		const store = new MlflowPublicationStore(agentDir);
		await store.createIntent(evaluationId, baseUrl);
		const claim = await store.claimExperiment(evaluationId);
		if (claim.kind !== "first_claim") assert.fail("expected the initial experiment claim");
		const claimPath = join(
			agentDir,
			"ml",
			"evaluation",
			"mlflow-publications",
			"operations",
			`${claim.operationId}.claim.json`,
		);
		assert.ok(resolve(claimPath).startsWith(`${resolve(agentDir)}${sep}`));
		await writeFile(claimPath, corruptionSentinel);
		await assert.rejects(
			preparer.reconcile({ evaluationId, baseUrl, signal: new AbortController().signal }),
			(error: unknown) =>
				error instanceof MlflowRunPreparationError &&
				error.status === 500 &&
				error.message === "MLflow preparation storage operation failed" &&
				!error.message.includes(agentDir) &&
				!error.message.includes(corruptionSentinel),
		);
	} finally {
		await preparer.settle();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("a competing local receipt returns a fixed 409 without exposing the ID", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const preparer = new MlflowRunPreparer(agentDir);
	let server: FauxServer | undefined;
	const originalLink = MlflowPublicationStore.prototype.linkExperiment;
	let patched = false;
	const restoreLink = (): void => {
		if (!patched) return;
		MlflowPublicationStore.prototype.linkExperiment = originalLink;
		patched = false;
	};
	try {
		const evaluationId = randomUUID();
		const experimentId = "experiment-server-verified";
		const competingId = "private-competing-id-sentinel";
		const tags = [
			{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
			{ key: "personal_agent_schema_version", value: "1" },
		];
		const experiment = {
			experiment_id: experimentId,
			name: "personal-agent-ml-evaluation-v1",
			lifecycle_stage: "active",
			tags,
		};
		await seedEvaluation(agentDir, evaluationId);
		server = await startFauxServer((request, response) => {
			const url = new URL(request.path, "http://local");
			if (
				request.method === "GET" &&
				(url.pathname === "/api/2.0/mlflow/experiments/get-by-name" ||
					url.pathname === "/api/2.0/mlflow/experiments/get")
			) {
				sendJson(response, 200, { experiment });
			} else {
				sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
			}
		});
		const store = new MlflowPublicationStore(agentDir);
		await store.createIntent(evaluationId, server.url);
		assert.equal((await store.claimExperiment(evaluationId)).kind, "first_claim");
		MlflowPublicationStore.prototype.linkExperiment = async function (
			this: MlflowPublicationStore,
			id: string,
			verifiedId: string,
		) {
			await originalLink.call(this, id, competingId);
			return originalLink.call(this, id, verifiedId);
		};
		patched = true;
		await assert.rejects(
			preparer.prepare({ evaluationId, baseUrl: server.url, signal: new AbortController().signal }),
			(error: unknown) =>
				error instanceof MlflowRunPreparationError &&
				error.status === 409 &&
				error.message === "MLflow preparation binding conflict" &&
				!error.message.includes(competingId),
		);
		restoreLink();
		const experimentState = await store.readExperiment(evaluationId);
		assert.equal(experimentState.kind, "linked");
		if (experimentState.kind === "linked") assert.equal(experimentState.experimentId, competingId);
	} finally {
		restoreLink();
		await preparer.settle();
		if (server) await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("prepares once and revalidates linked experiment and run IDs without creating again", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const evaluationId = randomUUID();
	const localRun = await seedEvaluation(agentDir, evaluationId);
	const experimentId = "experiment-1";
	const remoteRunId = "run-1";
	const experimentTags = [
		{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
		{ key: "personal_agent_schema_version", value: "1" },
	];
	const runTags = [
		...experimentTags,
		{ key: "personal_agent_run_content_hash", value: localRun.contentHash },
		{ key: "personal_agent_eval_id", value: evaluationId },
	];
	let experimentCreateBody: unknown;
	let runCreateBody: unknown;
	const publicationStore = new MlflowPublicationStore(agentDir);
	const experimentStateAtReadback: string[] = [];
	const runStateAtReadback: string[] = [];
	const server = await startFauxServer(async (request, response) => {
		const url = new URL(request.path, "http://local");
		if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get-by-name") {
			sendJson(response, 404, { error_code: "RESOURCE_DOES_NOT_EXIST" });
		} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/experiments/create") {
			experimentCreateBody = request.body;
			sendJson(response, 200, { experiment_id: experimentId });
		} else if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
			experimentStateAtReadback.push((await publicationStore.readExperiment(evaluationId)).kind);
			sendJson(response, 200, {
				experiment: {
					experiment_id: experimentId,
					name: "personal-agent-ml-evaluation-v1",
					lifecycle_stage: "active",
					tags: experimentTags,
				},
			});
		} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/runs/create") {
			runCreateBody = request.body;
			const body = requireRecord(request.body);
			sendJson(response, 200, {
				run: {
					info: {
						run_id: remoteRunId,
						experiment_id: body.experiment_id,
						status: "RUNNING",
						lifecycle_stage: "active",
						start_time: body.start_time,
						end_time: 0,
						run_name: body.run_name,
					},
					data: { metrics: [], params: [], tags: runTags },
				},
			});
		} else if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/runs/get") {
			runStateAtReadback.push((await publicationStore.readRun(evaluationId)).kind);
			sendJson(response, 200, {
				run: {
					info: {
						run_id: remoteRunId,
						experiment_id: experimentId,
						status: "RUNNING",
						lifecycle_stage: "active",
						start_time: Date.parse(localRun.createdAt),
						end_time: 0,
						run_name: `personal-agent-eval-${evaluationId}`,
					},
					data: { metrics: [], params: [], tags: runTags },
				},
			});
		} else {
			sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
		}
	});
	const preparer = new MlflowRunPreparer(agentDir);
	try {
		assert.deepEqual(
			await preparer.prepare({ evaluationId, baseUrl: server.url, signal: new AbortController().signal }),
			{ kind: "prepared", evaluationId, experimentId, remoteRunId },
		);
		assert.deepEqual(
			server.requests.map((request) => [request.method, new URL(request.path, server.url).pathname]),
			[
				["GET", "/api/2.0/mlflow/experiments/get-by-name"],
				["POST", "/api/2.0/mlflow/experiments/create"],
				["GET", "/api/2.0/mlflow/experiments/get"],
				["POST", "/api/2.0/mlflow/runs/create"],
				["GET", "/api/2.0/mlflow/runs/get"],
			],
		);
		assert.deepEqual(experimentCreateBody, { name: "personal-agent-ml-evaluation-v1", tags: experimentTags });
		assert.deepEqual(runCreateBody, {
			experiment_id: experimentId,
			run_name: `personal-agent-eval-${evaluationId}`,
			start_time: Date.parse(localRun.createdAt),
			tags: runTags,
		});
		const firstRequestCount = server.requestCount();
		assert.deepEqual(
			await preparer.prepare({ evaluationId, baseUrl: server.url, signal: new AbortController().signal }),
			{ kind: "prepared", evaluationId, experimentId, remoteRunId },
		);
		assert.deepEqual(
			server.requests
				.slice(firstRequestCount)
				.map((request) => [request.method, new URL(request.path, server.url).pathname]),
			[
				["GET", "/api/2.0/mlflow/experiments/get"],
				["GET", "/api/2.0/mlflow/runs/get"],
			],
		);
		assert.deepEqual(experimentStateAtReadback, ["outcome_unknown", "linked"]);
		assert.deepEqual(runStateAtReadback, ["outcome_unknown", "linked"]);
		assert.equal(server.requests.filter((request) => request.path.includes("log-batch")).length, 0);
		assert.equal(server.requests.filter((request) => request.path.includes("runs/update")).length, 0);
		const linkedExperiment = await publicationStore.readExperiment(evaluationId);
		assert.equal(linkedExperiment.kind, "linked");
		if (linkedExperiment.kind === "linked") assert.equal(linkedExperiment.experimentId, experimentId);
		const linkedRun = await publicationStore.readRun(evaluationId);
		assert.equal(linkedRun.kind, "linked");
		if (linkedRun.kind === "linked") {
			assert.equal(linkedRun.experimentId, experimentId);
			assert.equal(linkedRun.remoteRunId, remoteRunId);
		}
	} finally {
		await preparer.settle();
		await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("prepare does not link a run after a create or readback identity failure", async (t) => {
	type Scenario =
		| { kind: "ack_name"; reason: "identity_conflict" }
		| { kind: "ack_time"; reason: "identity_conflict" }
		| { kind: "ack_eval_tag"; reason: "write_unconfirmed" }
		| { kind: "readback_hash"; reason: "identity_conflict" }
		| { kind: "readback_parent"; reason: "identity_conflict" }
		| { kind: "readback_missing"; reason: "remote_missing" }
		| { kind: "readback_terminal"; reason: "inactive" };
	const scenarios: Scenario[] = [
		{ kind: "ack_name", reason: "identity_conflict" },
		{ kind: "ack_time", reason: "identity_conflict" },
		{ kind: "ack_eval_tag", reason: "write_unconfirmed" },
		{ kind: "readback_hash", reason: "identity_conflict" },
		{ kind: "readback_parent", reason: "identity_conflict" },
		{ kind: "readback_missing", reason: "remote_missing" },
		{ kind: "readback_terminal", reason: "inactive" },
	];

	for (const scenario of scenarios) {
		await t.test(scenario.kind, async () => {
			const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
			const preparer = new MlflowRunPreparer(agentDir);
			let server: FauxServer | undefined;
			try {
				const evaluationId = randomUUID();
				const localRun = await seedEvaluation(agentDir, evaluationId);
				const experimentId = "experiment-run-identity-check";
				const remoteRunId = "run-identity-check";
				const experiment = {
					experiment_id: experimentId,
					name: "personal-agent-ml-evaluation-v1",
					lifecycle_stage: "active",
					tags: [
						{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
						{ key: "personal_agent_schema_version", value: "1" },
					],
				};
				const validRun = runFixture(
					evaluationId,
					localRun.contentHash,
					localRun.createdAt,
					experimentId,
					remoteRunId,
				);
				let createAck = validRun;
				let readbackRun = validRun;
				switch (scenario.kind) {
					case "ack_name":
						createAck = { ...validRun, info: { ...validRun.info, run_name: "wrong-run-name" } };
						break;
					case "ack_time":
						createAck = {
							...validRun,
							info: { ...validRun.info, start_time: validRun.info.start_time + 1 },
						};
						break;
					case "ack_eval_tag":
						createAck = {
							...validRun,
							data: {
								...validRun.data,
								tags: validRun.data.tags.map((tag) =>
									tag.key === "personal_agent_eval_id" ? { ...tag, value: "wrong-evaluation-id" } : tag,
								),
							},
						};
						break;
					case "readback_hash":
						readbackRun = runFixture(
							evaluationId,
							"wrong-content-hash",
							localRun.createdAt,
							experimentId,
							remoteRunId,
						);
						break;
					case "readback_parent":
						readbackRun = {
							...validRun,
							info: { ...validRun.info, experiment_id: "different-parent" },
						};
						break;
					case "readback_terminal":
						readbackRun = {
							...validRun,
							info: { ...validRun.info, status: "FAILED", end_time: validRun.info.start_time + 1 },
						};
						break;
					case "readback_missing":
						break;
				}
				server = await startFauxServer((request, response) => {
					const url = new URL(request.path, "http://local");
					if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
						sendJson(response, 200, { experiment });
					} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/runs/create") {
						sendJson(response, 200, { run: createAck });
					} else if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/runs/get") {
						if (scenario.kind === "readback_missing") {
							sendJson(response, 404, { error_code: "RESOURCE_DOES_NOT_EXIST" });
						} else {
							sendJson(response, 200, { run: readbackRun });
						}
					} else {
						sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
					}
				});
				const store = new MlflowPublicationStore(agentDir);
				await store.createIntent(evaluationId, server.url);
				assert.equal((await store.claimExperiment(evaluationId)).kind, "first_claim");
				await store.linkExperiment(evaluationId, experimentId);
				assert.deepEqual(
					await preparer.prepare({ evaluationId, baseUrl: server.url, signal: new AbortController().signal }),
					{ kind: "outcome_unknown", evaluationId, stage: "run", reason: scenario.reason },
				);
				const runState = await store.readRun(evaluationId);
				assert.equal(runState.kind, "outcome_unknown");
				assert.equal(server.requests.filter((request) => request.path.includes("/runs/create")).length, 1);
				let expectedRunReadCount = 1;
				switch (scenario.kind) {
					case "ack_name":
					case "ack_time":
					case "ack_eval_tag":
						expectedRunReadCount = 0;
						break;
					default:
						break;
				}
				assert.equal(
					server.requests.filter((request) => request.path.includes("/runs/get")).length,
					expectedRunReadCount,
				);
			} finally {
				await preparer.settle();
				if (server) await server.close();
				assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
				await rm(agentDir, { recursive: true, force: true });
			}
		});
	}
});

test("prepare keeps an experiment claim when ID readback is missing or mismatched", async (t) => {
	type Scenario =
		| { kind: "wrong_name"; reason: "identity_conflict" }
		| { kind: "wrong_marker"; reason: "identity_conflict" }
		| { kind: "deleted"; reason: "inactive" }
		| { kind: "missing"; reason: "remote_missing" }
		| { kind: "ordinary_404"; reason: "remote_unavailable" };
	const scenarios: Scenario[] = [
		{ kind: "wrong_name", reason: "identity_conflict" },
		{ kind: "wrong_marker", reason: "identity_conflict" },
		{ kind: "deleted", reason: "inactive" },
		{ kind: "missing", reason: "remote_missing" },
		{ kind: "ordinary_404", reason: "remote_unavailable" },
	];
	for (const scenario of scenarios) {
		await t.test(scenario.kind, async () => {
			const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
			const preparer = new MlflowRunPreparer(agentDir);
			let server: FauxServer | undefined;
			try {
				const evaluationId = randomUUID();
				await seedEvaluation(agentDir, evaluationId);
				const experimentId = "experiment-readback-check";
				const tags = [
					{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
					{ key: "personal_agent_schema_version", value: "1" },
				];
				const wrongMarkerTags = [
					{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
					{ key: "personal_agent_schema_version", value: "2" },
				];
				const experiment = {
					experiment_id: experimentId,
					name: scenario.kind === "wrong_name" ? "different-experiment-name" : "personal-agent-ml-evaluation-v1",
					lifecycle_stage: scenario.kind === "deleted" ? "deleted" : "active",
					tags: scenario.kind === "wrong_marker" ? wrongMarkerTags : tags,
				};
				let experimentCreateCount = 0;
				server = await startFauxServer((request, response) => {
					const url = new URL(request.path, "http://local");
					if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get-by-name") {
						sendJson(response, 404, { error_code: "RESOURCE_DOES_NOT_EXIST" });
					} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/experiments/create") {
						experimentCreateCount++;
						sendJson(response, 200, { experiment_id: experimentId });
					} else if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
						if (scenario.kind === "missing") {
							sendJson(response, 404, { error_code: "RESOURCE_DOES_NOT_EXIST" });
						} else if (scenario.kind === "ordinary_404") {
							sendJson(response, 404, { error_code: "RESOURCE_ALREADY_EXISTS" });
						} else {
							sendJson(response, 200, { experiment });
						}
					} else {
						sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
					}
				});
				const store = new MlflowPublicationStore(agentDir);
				const result = await preparer.prepare({
					evaluationId,
					baseUrl: server.url,
					signal: new AbortController().signal,
				});
				assert.deepEqual(result, {
					kind: "outcome_unknown",
					evaluationId,
					stage: "experiment",
					reason: scenario.reason,
				});
				assert.equal((await store.readExperiment(evaluationId)).kind, "outcome_unknown");
				assert.equal(experimentCreateCount, 1);
				assert.equal(
					server.requests.some((request) => request.path.includes("/runs/create")),
					false,
				);
			} finally {
				await preparer.settle();
				if (server) await server.close();
				assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
				await rm(agentDir, { recursive: true, force: true });
			}
		});
	}
});

test("links a valid shared experiment already found by exact name without creating it", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const evaluationId = randomUUID();
	const localRun = await seedEvaluation(agentDir, evaluationId);
	const experimentId = "shared-experiment";
	const remoteRunId = "run-from-existing-experiment";
	const tags = [
		{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
		{ key: "personal_agent_schema_version", value: "1" },
	];
	const runTags = [
		...tags,
		{ key: "personal_agent_run_content_hash", value: localRun.contentHash },
		{ key: "personal_agent_eval_id", value: evaluationId },
	];
	const experiment = {
		experiment_id: experimentId,
		name: "personal-agent-ml-evaluation-v1",
		lifecycle_stage: "active",
		tags: [...tags, { key: "external_note", value: "allowed" }],
	};
	let run: unknown;
	let experimentCreateCount = 0;
	const publicationStore = new MlflowPublicationStore(agentDir);
	const stateAtExperimentReadback: string[] = [];
	const server = await startFauxServer(async (request, response) => {
		const url = new URL(request.path, "http://local");
		if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get-by-name") {
			sendJson(response, 200, { experiment });
		} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/experiments/create") {
			experimentCreateCount++;
			sendJson(response, 200, { experiment_id: experimentId });
		} else if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
			stateAtExperimentReadback.push((await publicationStore.readExperiment(evaluationId)).kind);
			sendJson(response, 200, { experiment });
		} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/runs/create") {
			run = {
				info: {
					run_id: remoteRunId,
					experiment_id: experimentId,
					status: "RUNNING",
					lifecycle_stage: "active",
					start_time: Date.parse(localRun.createdAt),
					end_time: 0,
					run_name: `personal-agent-eval-${evaluationId}`,
				},
				data: { metrics: [], params: [], tags: runTags },
			};
			sendJson(response, 200, { run });
		} else if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/runs/get") {
			sendJson(response, 200, { run });
		} else {
			sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
		}
	});
	const preparer = new MlflowRunPreparer(agentDir);
	try {
		assert.deepEqual(
			await preparer.prepare({ evaluationId, baseUrl: server.url, signal: new AbortController().signal }),
			{ kind: "prepared", evaluationId, experimentId, remoteRunId },
		);
		assert.equal(experimentCreateCount, 0);
		assert.deepEqual(stateAtExperimentReadback, ["outcome_unknown"]);
		assert.deepEqual(
			server.requests.map((request) => [request.method, new URL(request.path, server.url).pathname]),
			[
				["GET", "/api/2.0/mlflow/experiments/get-by-name"],
				["GET", "/api/2.0/mlflow/experiments/get"],
				["POST", "/api/2.0/mlflow/runs/create"],
				["GET", "/api/2.0/mlflow/runs/get"],
			],
		);
		const linkedExperiment = await publicationStore.readExperiment(evaluationId);
		assert.equal(linkedExperiment.kind, "linked");
		if (linkedExperiment.kind === "linked") assert.equal(linkedExperiment.experimentId, experimentId);
	} finally {
		await preparer.settle();
		await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("does not claim or create for malformed and nonauthorizing experiment lookups", async () => {
	type ReplyMode = "ordinary_404" | "no_code_404" | "wrong_name" | "bad_marker" | "deleted";
	const cases: Array<{ mode: ReplyMode; reason: string }> = [
		{ mode: "ordinary_404", reason: "remote_unavailable" },
		{ mode: "no_code_404", reason: "remote_unavailable" },
		{ mode: "wrong_name", reason: "remote_unavailable" },
		{ mode: "bad_marker", reason: "identity_conflict" },
		{ mode: "deleted", reason: "inactive" },
	];
	let mode: ReplyMode = "ordinary_404";
	let mutationCount = 0;
	const tags = [
		{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
		{ key: "personal_agent_schema_version", value: "1" },
	];
	const server = await startFauxServer((request, response) => {
		const url = new URL(request.path, "http://local");
		if (
			request.method === "GET" &&
			(url.pathname === "/api/2.0/mlflow/experiments/get-by-name" ||
				url.pathname === "/api/2.0/mlflow/experiments/get")
		) {
			switch (mode) {
				case "ordinary_404":
					sendJson(response, 404, { error_code: "RESOURCE_ALREADY_EXISTS" });
					return;
				case "no_code_404":
					sendJson(response, 404, { message: "missing" });
					return;
				case "wrong_name":
					sendJson(response, 200, {
						experiment: {
							experiment_id: "experiment-1",
							name: "different-name",
							lifecycle_stage: "active",
							tags,
						},
					});
					return;
				case "bad_marker":
					sendJson(response, 200, {
						experiment: {
							experiment_id: "experiment-1",
							name: "personal-agent-ml-evaluation-v1",
							lifecycle_stage: "active",
							tags: [tags[0], { key: tags[1].key, value: "2" }],
						},
					});
					return;
				case "deleted":
					sendJson(response, 200, {
						experiment: {
							experiment_id: "experiment-1",
							name: "personal-agent-ml-evaluation-v1",
							lifecycle_stage: "deleted",
							tags,
						},
					});
					return;
			}
		} else if (request.method === "POST") {
			mutationCount++;
			sendJson(response, 500, { error_code: "UNEXPECTED_MUTATION" });
			return;
		}
		sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
	});
	const agentDirs: string[] = [];
	try {
		for (const item of cases) {
			mode = item.mode;
			const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
			agentDirs.push(agentDir);
			const evaluationId = randomUUID();
			await seedEvaluation(agentDir, evaluationId);
			const store = new MlflowPublicationStore(agentDir);
			const preparer = new MlflowRunPreparer(agentDir);
			try {
				assert.deepEqual(
					await preparer.prepare({ evaluationId, baseUrl: server.url, signal: new AbortController().signal }),
					{ kind: "outcome_unknown", evaluationId, stage: "experiment", reason: item.reason },
				);
				assert.deepEqual(await store.readExperiment(evaluationId), { kind: "missing" });
			} finally {
				await preparer.settle();
			}
		}
		assert.equal(mutationCount, 0);
	} finally {
		await server.close();
		for (const agentDir of agentDirs) {
			assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
			await rm(agentDir, { recursive: true, force: true });
		}
	}
});

test("keeps a name conflict claim and recovers it only on the next explicit prepare", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const evaluationId = randomUUID();
	const localRun = await seedEvaluation(agentDir, evaluationId);
	const experimentId = "experiment-after-name-conflict";
	const remoteRunId = "run-after-name-conflict";
	const experimentTags = [
		{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
		{ key: "personal_agent_schema_version", value: "1" },
	];
	const runTags = [
		...experimentTags,
		{ key: "personal_agent_run_content_hash", value: localRun.contentHash },
		{ key: "personal_agent_eval_id", value: evaluationId },
	];
	let phase: "create_conflicts" | "recover" = "create_conflicts";
	let run: unknown;
	const experiment = {
		experiment_id: experimentId,
		name: "personal-agent-ml-evaluation-v1",
		lifecycle_stage: "active",
		tags: experimentTags,
	};
	const server = await startFauxServer((request, response) => {
		const url = new URL(request.path, "http://local");
		if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get-by-name") {
			if (phase === "create_conflicts") {
				sendJson(response, 404, { error_code: "RESOURCE_DOES_NOT_EXIST" });
			} else {
				sendJson(response, 200, { experiment });
			}
		} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/experiments/create") {
			sendJson(response, 400, { error_code: "RESOURCE_ALREADY_EXISTS" });
		} else if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
			sendJson(response, 200, { experiment });
		} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/runs/create") {
			run = {
				info: {
					run_id: remoteRunId,
					experiment_id: experimentId,
					status: "RUNNING",
					lifecycle_stage: "active",
					start_time: Date.parse(localRun.createdAt),
					end_time: 0,
					run_name: `personal-agent-eval-${evaluationId}`,
				},
				data: { metrics: [], params: [], tags: runTags },
			};
			sendJson(response, 200, { run });
		} else if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/runs/get") {
			sendJson(response, 200, { run });
		} else {
			sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
		}
	});
	const store = new MlflowPublicationStore(agentDir);
	const preparer = new MlflowRunPreparer(agentDir);
	try {
		assert.deepEqual(
			await preparer.prepare({ evaluationId, baseUrl: server.url, signal: new AbortController().signal }),
			{ kind: "outcome_unknown", evaluationId, stage: "experiment", reason: "write_unconfirmed" },
		);
		assert.equal((await store.readExperiment(evaluationId)).kind, "outcome_unknown");
		assert.equal(server.requestCount(), 2);
		phase = "recover";
		assert.deepEqual(
			await preparer.prepare({ evaluationId, baseUrl: server.url, signal: new AbortController().signal }),
			{ kind: "prepared", evaluationId, experimentId, remoteRunId },
		);
		assert.equal(server.requests.filter((request) => request.path.includes("/experiments/create")).length, 1);
		assert.equal(server.requests.filter((request) => request.path.includes("/runs/create")).length, 1);
	} finally {
		await preparer.settle();
		await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("rejects invalid evaluation IDs before cancellation and omits the value", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const server = await startFauxServer((_request, response) => {
		response.writeHead(500).end();
	});
	const preparer = new MlflowRunPreparer(agentDir);
	const controller = new AbortController();
	controller.abort();
	const evaluationId = "private-evaluation-id-sentinel";
	try {
		await assert.rejects(
			preparer.prepare({ evaluationId, baseUrl: server.url, signal: controller.signal }),
			(error: unknown) =>
				error instanceof MlflowRunPreparationError &&
				error.status === 400 &&
				error.message === "Invalid MLflow preparation input" &&
				!error.message.includes(evaluationId),
		);
		assert.deepEqual(await readdir(agentDir), []);
		assert.equal(server.requestCount(), 0);
	} finally {
		await preparer.settle();
		await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("constructing a preparer does not touch its agent directory", async () => {
	const tempRoot = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const agentDir = join(tempRoot, "not-created");
	const preparer = new MlflowRunPreparer(agentDir);
	try {
		await preparer.settle();
		assert.deepEqual(await readdir(tempRoot), []);
	} finally {
		assert.ok(resolve(tempRoot).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(tempRoot, { recursive: true, force: true });
	}
});

test("reconcile without an intent waits for explicit prepare without a request", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const server = await startFauxServer((_request, response) => {
		response.writeHead(500).end();
	});
	const preparer = new MlflowRunPreparer(agentDir);
	const evaluationId = randomUUID();
	try {
		assert.deepEqual(
			await preparer.reconcile({
				evaluationId,
				baseUrl: server.url,
				signal: new AbortController().signal,
			}),
			{ kind: "awaiting_explicit_prepare", evaluationId, stage: "intent" },
		);
		assert.deepEqual(await readdir(agentDir), []);
		assert.equal(server.requestCount(), 0);
	} finally {
		await preparer.settle();
		await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("reconcile recovers an experiment, then explicit prepare creates one missing run", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const evaluationId = randomUUID();
	const localRun = await seedEvaluation(agentDir, evaluationId);
	const experimentId = "experiment-after-interruption";
	const remoteRunId = "run-after-explicit-prepare";
	const tags = [
		{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
		{ key: "personal_agent_schema_version", value: "1" },
	];
	const experiment = {
		experiment_id: experimentId,
		name: "personal-agent-ml-evaluation-v1",
		lifecycle_stage: "active",
		tags,
	};
	const run = runFixture(evaluationId, localRun.contentHash, localRun.createdAt, experimentId, remoteRunId);
	let mutationCount = 0;
	let runCreateCount = 0;
	const server = await startFauxServer((request, response) => {
		const url = new URL(request.path, "http://local");
		if (
			request.method === "GET" &&
			(url.pathname === "/api/2.0/mlflow/experiments/get-by-name" ||
				url.pathname === "/api/2.0/mlflow/experiments/get")
		) {
			sendJson(response, 200, { experiment });
		} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/runs/create") {
			mutationCount++;
			runCreateCount++;
			sendJson(response, 200, { run });
		} else if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/runs/get") {
			sendJson(response, 200, { run });
		} else if (request.method === "POST") {
			mutationCount++;
			sendJson(response, 500, { error_code: "UNEXPECTED_MUTATION" });
		} else {
			sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
		}
	});
	const store = new MlflowPublicationStore(agentDir);
	const preparer = new MlflowRunPreparer(agentDir);
	try {
		await store.createIntent(evaluationId, server.url);
		assert.equal((await store.claimExperiment(evaluationId)).kind, "first_claim");
		assert.deepEqual(
			await preparer.reconcile({ evaluationId, baseUrl: server.url, signal: new AbortController().signal }),
			{ kind: "awaiting_explicit_prepare", evaluationId, stage: "run" },
		);
		assert.equal(mutationCount, 0);
		assert.deepEqual(
			server.requests.map((request) => [request.method, new URL(request.path, server.url).pathname]),
			[
				["GET", "/api/2.0/mlflow/experiments/get-by-name"],
				["GET", "/api/2.0/mlflow/experiments/get"],
			],
		);
		const experimentState = await store.readExperiment(evaluationId);
		assert.equal(experimentState.kind, "linked");
		if (experimentState.kind === "linked") assert.equal(experimentState.experimentId, experimentId);
		assert.deepEqual(await store.readRun(evaluationId), { kind: "missing" });
		assert.deepEqual(
			await preparer.prepare({ evaluationId, baseUrl: server.url, signal: new AbortController().signal }),
			{ kind: "prepared", evaluationId, experimentId, remoteRunId },
		);
		assert.equal(runCreateCount, 1);
		assert.equal(server.requests.filter((request) => request.path.includes("/runs/create")).length, 1);
		assert.equal(mutationCount, 1);
		const runState = await store.readRun(evaluationId);
		assert.equal(runState.kind, "linked");
		if (runState.kind === "linked") assert.equal(runState.remoteRunId, remoteRunId);
	} finally {
		await preparer.settle();
		await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("reconcile searches a claimed run, verifies its ID, and links it without a mutation", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const evaluationId = randomUUID();
	const localRun = await seedEvaluation(agentDir, evaluationId);
	const experimentId = "experiment-with-unknown-run";
	const remoteRunId = "run-after-interruption";
	const experimentTags = [
		{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
		{ key: "personal_agent_schema_version", value: "1" },
	];
	const runTags = [
		...experimentTags,
		{ key: "personal_agent_run_content_hash", value: localRun.contentHash },
		{ key: "personal_agent_eval_id", value: evaluationId },
	];
	const experiment = {
		experiment_id: experimentId,
		name: "personal-agent-ml-evaluation-v1",
		lifecycle_stage: "active",
		tags: experimentTags,
	};
	const run = {
		info: {
			run_id: remoteRunId,
			experiment_id: experimentId,
			status: "RUNNING",
			lifecycle_stage: "active",
			start_time: Date.parse(localRun.createdAt),
			end_time: 0,
			run_name: `personal-agent-eval-${evaluationId}`,
		},
		data: { metrics: [], params: [], tags: runTags },
	};
	let mutationCount = 0;
	const server = await startFauxServer((request, response) => {
		const url = new URL(request.path, "http://local");
		if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
			sendJson(response, 200, { experiment });
		} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/runs/search") {
			sendJson(response, 200, { runs: [run] });
		} else if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/runs/get") {
			sendJson(response, 200, { run });
		} else if (request.method === "POST") {
			mutationCount++;
			sendJson(response, 500, { error_code: "UNEXPECTED_MUTATION" });
		} else {
			sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
		}
	});
	const store = new MlflowPublicationStore(agentDir);
	const preparer = new MlflowRunPreparer(agentDir);
	try {
		await store.createIntent(evaluationId, server.url);
		await store.claimExperiment(evaluationId);
		await store.linkExperiment(evaluationId, experimentId);
		assert.equal((await store.claimRun(evaluationId)).kind, "first_claim");
		assert.deepEqual(
			await preparer.reconcile({ evaluationId, baseUrl: server.url, signal: new AbortController().signal }),
			{ kind: "confirmed", evaluationId, experimentId, remoteRunId, status: "RUNNING" },
		);
		assert.equal(mutationCount, 0);
		assert.deepEqual(
			server.requests.map((request) => [request.method, new URL(request.path, server.url).pathname]),
			[
				["GET", "/api/2.0/mlflow/experiments/get"],
				["POST", "/api/2.0/mlflow/runs/search"],
				["GET", "/api/2.0/mlflow/runs/get"],
			],
		);
		assert.deepEqual(server.requests[1]?.body, {
			experiment_ids: [experimentId],
			filter: `tags.personal_agent_eval_id = '${evaluationId}'`,
			run_view_type: "ALL",
			max_results: 100,
			order_by: ["attributes.start_time ASC", "attributes.run_id ASC"],
		});
		const runState = await store.readRun(evaluationId);
		assert.equal(runState.kind, "linked");
		if (runState.kind === "linked") assert.equal(runState.remoteRunId, remoteRunId);
	} finally {
		await preparer.settle();
		await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("reconcile prefers caller cancellation after linked-run verification resolves", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-post-spec-"));
	const evaluationId = randomUUID();
	const localRun = await seedEvaluation(agentDir, evaluationId);
	const experimentId = "experiment-linked-run-cancel";
	const remoteRunId = "run-linked-cancel";
	const experiment = {
		experiment_id: experimentId,
		name: "personal-agent-ml-evaluation-v1",
		lifecycle_stage: "active",
		tags: [
			{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
			{ key: "personal_agent_schema_version", value: "1" },
		],
	};
	const run = runFixture(evaluationId, localRun.contentHash, localRun.createdAt, experimentId, remoteRunId);
	const server = await startFauxServer((request, response) => {
		const url = new URL(request.path, "http://local");
		if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
			sendJson(response, 200, { experiment });
		} else if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/runs/get") {
			sendJson(response, 200, { run });
		} else {
			sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
		}
	});
	const store = new MlflowPublicationStore(agentDir);
	const preparer = new MlflowRunPreparer(agentDir);
	const controller = new AbortController();
	const originalGetRun = MlflowTrackingClient.prototype.getRun;
	let observedGetRunPromise: ReturnType<MlflowTrackingClient["getRun"]> | undefined;
	let returnedGetRunPromise: ReturnType<MlflowTrackingClient["getRun"]> | undefined;
	let cancellationObserverRan = false;
	let getRunPatched = false;
	const restoreGetRun = (): void => {
		if (!getRunPatched) return;
		MlflowTrackingClient.prototype.getRun = originalGetRun;
		getRunPatched = false;
	};
	try {
		await store.createIntent(evaluationId, server.url);
		assert.equal((await store.claimExperiment(evaluationId)).kind, "first_claim");
		await store.linkExperiment(evaluationId, experimentId);
		assert.equal((await store.claimRun(evaluationId)).kind, "first_claim");
		await store.linkRun(evaluationId, remoteRunId);
		MlflowTrackingClient.prototype.getRun = function (this: MlflowTrackingClient, runId: string) {
			const result = originalGetRun.call(this, runId);
			observedGetRunPromise = result;
			// Queue cancellation after callTracking's await reaction; return the real promise unchanged.
			void result.then(
				() =>
					queueMicrotask(() => {
						controller.abort();
						cancellationObserverRan = true;
					}),
				() => {},
			);
			returnedGetRunPromise = result;
			return returnedGetRunPromise;
		};
		getRunPatched = true;

		const reconciled = await preparer.reconcile({ evaluationId, baseUrl: server.url, signal: controller.signal });
		assert.strictEqual(returnedGetRunPromise, observedGetRunPromise);
		assert.equal(cancellationObserverRan, true);
		assert.equal(controller.signal.aborted, true);
		assert.deepEqual(reconciled, { kind: "cancelled", evaluationId });
		assert.equal(server.requests.filter((request) => request.path.includes("/runs/get")).length, 1);
		assert.equal(server.requests.filter((request) => request.method === "POST").length, 0);
	} finally {
		restoreGetRun();
		await preparer.settle();
		await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("prepare prefers caller cancellation after linked-run verification resolves", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-post-spec-"));
	const evaluationId = randomUUID();
	const localRun = await seedEvaluation(agentDir, evaluationId);
	const experimentId = "experiment-prepare-linked-run-cancel";
	const remoteRunId = "run-prepare-linked-cancel";
	const experiment = {
		experiment_id: experimentId,
		name: "personal-agent-ml-evaluation-v1",
		lifecycle_stage: "active",
		tags: [
			{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
			{ key: "personal_agent_schema_version", value: "1" },
		],
	};
	const run = runFixture(evaluationId, localRun.contentHash, localRun.createdAt, experimentId, remoteRunId);
	const server = await startFauxServer((request, response) => {
		const url = new URL(request.path, "http://local");
		if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
			sendJson(response, 200, { experiment });
		} else if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/runs/get") {
			sendJson(response, 200, { run });
		} else {
			sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
		}
	});
	const store = new MlflowPublicationStore(agentDir);
	const preparer = new MlflowRunPreparer(agentDir);
	const controller = new AbortController();
	const originalGetRun = MlflowTrackingClient.prototype.getRun;
	let observedGetRunPromise: ReturnType<MlflowTrackingClient["getRun"]> | undefined;
	let returnedGetRunPromise: ReturnType<MlflowTrackingClient["getRun"]> | undefined;
	let cancellationObserverRan = false;
	let getRunPatched = false;
	const restoreGetRun = (): void => {
		if (!getRunPatched) return;
		MlflowTrackingClient.prototype.getRun = originalGetRun;
		getRunPatched = false;
	};
	try {
		await store.createIntent(evaluationId, server.url);
		assert.equal((await store.claimExperiment(evaluationId)).kind, "first_claim");
		await store.linkExperiment(evaluationId, experimentId);
		assert.equal((await store.claimRun(evaluationId)).kind, "first_claim");
		await store.linkRun(evaluationId, remoteRunId);
		MlflowTrackingClient.prototype.getRun = function (this: MlflowTrackingClient, runId: string) {
			const result = originalGetRun.call(this, runId);
			observedGetRunPromise = result;
			// Queue cancellation after callTracking's await reaction; return the real promise unchanged.
			void result.then(
				() =>
					queueMicrotask(() => {
						controller.abort();
						cancellationObserverRan = true;
					}),
				() => {},
			);
			returnedGetRunPromise = result;
			return returnedGetRunPromise;
		};
		getRunPatched = true;

		const prepared = await preparer.prepare({ evaluationId, baseUrl: server.url, signal: controller.signal });
		assert.strictEqual(returnedGetRunPromise, observedGetRunPromise);
		assert.equal(cancellationObserverRan, true);
		assert.equal(controller.signal.aborted, true);
		assert.deepEqual(prepared, { kind: "cancelled", evaluationId });
		assert.deepEqual(
			server.requests.map((request) => [request.method, new URL(request.path, server.url).pathname]),
			[
				["GET", "/api/2.0/mlflow/experiments/get"],
				["GET", "/api/2.0/mlflow/runs/get"],
			],
		);
	} finally {
		restoreGetRun();
		await preparer.settle();
		await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("reconcile prefers caller cancellation after unknown-run recovery resolves", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-post-spec-"));
	const evaluationId = randomUUID();
	const localRun = await seedEvaluation(agentDir, evaluationId);
	const experimentId = "experiment-unknown-run-cancel";
	const remoteRunId = "run-unknown-cancel";
	const experiment = {
		experiment_id: experimentId,
		name: "personal-agent-ml-evaluation-v1",
		lifecycle_stage: "active",
		tags: [
			{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
			{ key: "personal_agent_schema_version", value: "1" },
		],
	};
	const run = runFixture(evaluationId, localRun.contentHash, localRun.createdAt, experimentId, remoteRunId);
	const server = await startFauxServer((request, response) => {
		const url = new URL(request.path, "http://local");
		if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
			sendJson(response, 200, { experiment });
		} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/runs/search") {
			sendJson(response, 200, { runs: [run] });
		} else if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/runs/get") {
			sendJson(response, 200, { run });
		} else {
			sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
		}
	});
	const store = new MlflowPublicationStore(agentDir);
	const preparer = new MlflowRunPreparer(agentDir);
	const controller = new AbortController();
	const originalLinkRun = MlflowPublicationStore.prototype.linkRun;
	let observedLinkRunPromise: ReturnType<MlflowPublicationStore["linkRun"]> | undefined;
	let returnedLinkRunPromise: ReturnType<MlflowPublicationStore["linkRun"]> | undefined;
	let cancellationObserverRan = false;
	let linkRunPatched = false;
	const restoreLinkRun = (): void => {
		if (!linkRunPatched) return;
		MlflowPublicationStore.prototype.linkRun = originalLinkRun;
		linkRunPatched = false;
	};
	try {
		await claimUnknownRun(store, evaluationId, server.url, experimentId);
		MlflowPublicationStore.prototype.linkRun = function (
			this: MlflowPublicationStore,
			id: string,
			linkedRunId: string,
		) {
			const result = originalLinkRun.call(this, id, linkedRunId);
			observedLinkRunPromise = result;
			// Queue cancellation after callStore's await reaction; return the real promise unchanged.
			void result.then(
				() =>
					queueMicrotask(() => {
						controller.abort();
						cancellationObserverRan = true;
					}),
				() => {},
			);
			returnedLinkRunPromise = result;
			return returnedLinkRunPromise;
		};
		linkRunPatched = true;

		const reconciled = await preparer.reconcile({ evaluationId, baseUrl: server.url, signal: controller.signal });
		assert.strictEqual(returnedLinkRunPromise, observedLinkRunPromise);
		assert.equal(cancellationObserverRan, true);
		assert.equal(controller.signal.aborted, true);
		assert.deepEqual(reconciled, { kind: "cancelled", evaluationId });
		assert.equal((await store.readRun(evaluationId)).kind, "linked");
		assert.deepEqual(
			server.requests.map((request) => [request.method, new URL(request.path, server.url).pathname]),
			[
				["GET", "/api/2.0/mlflow/experiments/get"],
				["POST", "/api/2.0/mlflow/runs/search"],
				["GET", "/api/2.0/mlflow/runs/get"],
			],
		);
	} finally {
		restoreLinkRun();
		await preparer.settle();
		await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("reconcile prefers caller cancellation before returning awaiting-run", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-post-spec-"));
	const evaluationId = randomUUID();
	await seedEvaluation(agentDir, evaluationId);
	const experimentId = "experiment-awaiting-run-cancel";
	const experiment = {
		experiment_id: experimentId,
		name: "personal-agent-ml-evaluation-v1",
		lifecycle_stage: "active",
		tags: [
			{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
			{ key: "personal_agent_schema_version", value: "1" },
		],
	};
	const server = await startFauxServer((request, response) => {
		const url = new URL(request.path, "http://local");
		if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
			sendJson(response, 200, { experiment });
		} else {
			sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
		}
	});
	const store = new MlflowPublicationStore(agentDir);
	const preparer = new MlflowRunPreparer(agentDir);
	const controller = new AbortController();
	const originalReadRun = MlflowPublicationStore.prototype.readRun;
	let observedReadRunPromise: ReturnType<MlflowPublicationStore["readRun"]> | undefined;
	let returnedReadRunPromise: ReturnType<MlflowPublicationStore["readRun"]> | undefined;
	let cancellationObserverRan = false;
	let readRunPatched = false;
	const restoreReadRun = (): void => {
		if (!readRunPatched) return;
		MlflowPublicationStore.prototype.readRun = originalReadRun;
		readRunPatched = false;
	};
	try {
		await store.createIntent(evaluationId, server.url);
		assert.equal((await store.claimExperiment(evaluationId)).kind, "first_claim");
		await store.linkExperiment(evaluationId, experimentId);
		MlflowPublicationStore.prototype.readRun = function (this: MlflowPublicationStore, id: string) {
			const result = originalReadRun.call(this, id);
			observedReadRunPromise = result;
			// Queue cancellation after callStore's await reaction; return the real promise unchanged.
			void result.then(
				() =>
					queueMicrotask(() => {
						controller.abort();
						cancellationObserverRan = true;
					}),
				() => {},
			);
			returnedReadRunPromise = result;
			return returnedReadRunPromise;
		};
		readRunPatched = true;

		const reconciled = await preparer.reconcile({ evaluationId, baseUrl: server.url, signal: controller.signal });
		assert.strictEqual(returnedReadRunPromise, observedReadRunPromise);
		assert.equal(cancellationObserverRan, true);
		assert.equal(controller.signal.aborted, true);
		assert.deepEqual(reconciled, { kind: "cancelled", evaluationId });
		assert.deepEqual(
			server.requests.map((request) => [request.method, new URL(request.path, server.url).pathname]),
			[["GET", "/api/2.0/mlflow/experiments/get"]],
		);
	} finally {
		restoreReadRun();
		await preparer.settle();
		await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("reconcile completes every search page before rejecting a conflicting candidate", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const evaluationId = randomUUID();
	const localRun = await seedEvaluation(agentDir, evaluationId);
	const experimentId = "experiment-with-conflicting-candidate";
	const experimentTags = [
		{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
		{ key: "personal_agent_schema_version", value: "1" },
	];
	const experiment = {
		experiment_id: experimentId,
		name: "personal-agent-ml-evaluation-v1",
		lifecycle_stage: "active",
		tags: experimentTags,
	};
	const conflictingRun = {
		info: {
			run_id: "run-with-conflicting-content-hash",
			experiment_id: experimentId,
			status: "RUNNING",
			lifecycle_stage: "active",
			start_time: Date.parse(localRun.createdAt),
			end_time: 0,
			run_name: `personal-agent-eval-${evaluationId}`,
		},
		data: {
			metrics: [],
			params: [],
			tags: [
				...experimentTags,
				{ key: "personal_agent_run_content_hash", value: "wrong-content-hash" },
				{ key: "personal_agent_eval_id", value: evaluationId },
			],
		},
	};
	const server = await startFauxServer((request, response) => {
		const url = new URL(request.path, "http://local");
		if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
			sendJson(response, 200, { experiment });
		} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/runs/search") {
			const body = requireRecord(request.body);
			if (body.page_token === undefined) {
				sendJson(response, 200, { runs: [conflictingRun], next_page_token: "next" });
			} else {
				sendJson(response, 200, { runs: [] });
			}
		} else {
			sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
		}
	});
	const store = new MlflowPublicationStore(agentDir);
	const preparer = new MlflowRunPreparer(agentDir);
	try {
		await store.createIntent(evaluationId, server.url);
		await store.claimExperiment(evaluationId);
		await store.linkExperiment(evaluationId, experimentId);
		assert.equal((await store.claimRun(evaluationId)).kind, "first_claim");
		assert.deepEqual(
			await preparer.reconcile({ evaluationId, baseUrl: server.url, signal: new AbortController().signal }),
			{ kind: "outcome_unknown", evaluationId, stage: "run", reason: "identity_conflict" },
		);
		assert.deepEqual(
			server.requests.map((request) => [request.method, new URL(request.path, server.url).pathname]),
			[
				["GET", "/api/2.0/mlflow/experiments/get"],
				["POST", "/api/2.0/mlflow/runs/search"],
				["POST", "/api/2.0/mlflow/runs/search"],
			],
		);
		assert.equal((await store.readRun(evaluationId)).kind, "outcome_unknown");
	} finally {
		await preparer.settle();
		await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("reconcile accepts one matching run when the complete search ends on page ten", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const preparer = new MlflowRunPreparer(agentDir);
	let server: FauxServer | undefined;
	try {
		const evaluationId = randomUUID();
		const localRun = await seedEvaluation(agentDir, evaluationId);
		const experimentId = "experiment-ten-pages";
		const remoteRunId = "run-on-page-ten";
		const experiment = {
			experiment_id: experimentId,
			name: "personal-agent-ml-evaluation-v1",
			lifecycle_stage: "active",
			tags: [
				{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
				{ key: "personal_agent_schema_version", value: "1" },
			],
		};
		const run = runFixture(evaluationId, localRun.contentHash, localRun.createdAt, experimentId, remoteRunId);
		server = await startFauxServer((request, response) => {
			const url = new URL(request.path, "http://local");
			if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
				sendJson(response, 200, { experiment });
			} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/runs/search") {
				const body = requireRecord(request.body);
				const pageToken = body.page_token;
				if (pageToken === undefined) {
					sendJson(response, 200, { runs: [], next_page_token: "page-1" });
				} else if (pageToken === "page-9") {
					sendJson(response, 200, { runs: [run] });
				} else {
					sendJson(response, 200, { runs: [], next_page_token: `page-${Number(String(pageToken).slice(5)) + 1}` });
				}
			} else if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/runs/get") {
				sendJson(response, 200, { run });
			} else {
				sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
			}
		});
		const store = new MlflowPublicationStore(agentDir);
		await claimUnknownRun(store, evaluationId, server.url, experimentId);
		assert.deepEqual(
			await preparer.reconcile({ evaluationId, baseUrl: server.url, signal: new AbortController().signal }),
			{ kind: "confirmed", evaluationId, experimentId, remoteRunId, status: "RUNNING" },
		);
		const searchRequests = server.requests.filter((request) => request.path.includes("/runs/search"));
		assert.equal(searchRequests.length, 10);
		assert.deepEqual(
			searchRequests.map((request) => requireRecord(request.body).page_token),
			[undefined, ...Array.from({ length: 9 }, (_, index) => `page-${index + 1}`)],
		);
		assert.equal(server.requests.at(-1)?.path, "/api/2.0/mlflow/runs/get?run_id=run-on-page-ten");
	} finally {
		await preparer.settle();
		if (server) await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("reconcile rejects one page over the Tracking client's 100-run limit", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const preparer = new MlflowRunPreparer(agentDir);
	let server: FauxServer | undefined;
	try {
		const evaluationId = randomUUID();
		const localRun = await seedEvaluation(agentDir, evaluationId);
		const experimentId = "experiment-search-bound";
		const experiment = {
			experiment_id: experimentId,
			name: "personal-agent-ml-evaluation-v1",
			lifecycle_stage: "active",
			tags: [
				{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
				{ key: "personal_agent_schema_version", value: "1" },
			],
		};
		const runs = Array.from({ length: 101 }, (_, index) =>
			runFixture(evaluationId, localRun.contentHash, localRun.createdAt, experimentId, `run-${index}`),
		);
		server = await startFauxServer((request, response) => {
			const url = new URL(request.path, "http://local");
			if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
				sendJson(response, 200, { experiment });
			} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/runs/search") {
				sendJson(response, 200, { runs, next_page_token: "still-more" });
			} else {
				sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
			}
		});
		const store = new MlflowPublicationStore(agentDir);
		await claimUnknownRun(store, evaluationId, server.url, experimentId);
		assert.deepEqual(
			await preparer.reconcile({ evaluationId, baseUrl: server.url, signal: new AbortController().signal }),
			{ kind: "outcome_unknown", evaluationId, stage: "run", reason: "incomplete_search" },
		);
		assert.equal(server.requests.filter((request) => request.path.includes("/runs/search")).length, 1);
		assert.equal(
			server.requests.some((request) => request.path.includes("/runs/get")),
			false,
		);
		assert.equal(
			server.requests.some((request) => request.path.includes("/runs/create")),
			false,
		);
	} finally {
		await preparer.settle();
		if (server) await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("reconcile classifies complete and incomplete unknown-run searches", async (t) => {
	type PageReply =
		| { kind: "page"; runs: unknown[]; nextPageToken: string | null }
		| { kind: "http_failure" }
		| { kind: "bad_wire" };
	const cases: Array<{
		name: string;
		kind:
			| "missing"
			| "multiple"
			| "deleted"
			| "repeated_token"
			| "cross_page_duplicate"
			| "page_failure"
			| "bad_wire"
			| "page_limit";
		replies: PageReply[];
		reason: "remote_missing" | "inactive" | "ambiguous" | "incomplete_search";
	}> = [
		{
			name: "zero candidates means missing",
			kind: "missing",
			replies: [{ kind: "page", runs: [], nextPageToken: null }],
			reason: "remote_missing",
		},
		{
			name: "multiple candidates mean ambiguous after the final page",
			kind: "multiple",
			replies: [
				{ kind: "page", runs: [], nextPageToken: "next" },
				{ kind: "page", runs: [], nextPageToken: null },
			],
			reason: "ambiguous",
		},
		{
			name: "deleted candidate is inactive",
			kind: "deleted",
			replies: [{ kind: "page", runs: [], nextPageToken: null }],
			reason: "inactive",
		},
		{
			name: "repeated page token is incomplete",
			kind: "repeated_token",
			replies: [
				{ kind: "page", runs: [], nextPageToken: "repeat" },
				{ kind: "page", runs: [], nextPageToken: "repeat" },
			],
			reason: "incomplete_search",
		},
		{
			name: "cross-page run ID is incomplete",
			kind: "cross_page_duplicate",
			replies: [
				{ kind: "page", runs: [], nextPageToken: "next" },
				{ kind: "page", runs: [], nextPageToken: null },
			],
			reason: "incomplete_search",
		},
		{
			name: "page request failure is incomplete",
			kind: "page_failure",
			replies: [{ kind: "http_failure" }],
			reason: "incomplete_search",
		},
		{
			name: "bad page wire is incomplete",
			kind: "bad_wire",
			replies: [{ kind: "bad_wire" }],
			reason: "incomplete_search",
		},
		{
			name: "a continuation after page ten is incomplete",
			kind: "page_limit",
			replies: Array.from({ length: 10 }, (_, index) => ({
				kind: "page" as const,
				runs: [],
				nextPageToken: `page-${index + 1}`,
			})),
			reason: "incomplete_search",
		},
	];

	for (const item of cases) {
		await t.test(item.name, async () => {
			const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
			const preparer = new MlflowRunPreparer(agentDir);
			let server: FauxServer | undefined;
			try {
				const evaluationId = randomUUID();
				const localRun = await seedEvaluation(agentDir, evaluationId);
				const experimentId = "experiment-search-cases";
				const experiment = {
					experiment_id: experimentId,
					name: "personal-agent-ml-evaluation-v1",
					lifecycle_stage: "active",
					tags: [
						{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
						{ key: "personal_agent_schema_version", value: "1" },
					],
				};
				const firstRunId = `run-${evaluationId}`;
				const firstRun = runFixture(
					evaluationId,
					localRun.contentHash,
					localRun.createdAt,
					experimentId,
					firstRunId,
				);
				const secondRun = runFixture(
					evaluationId,
					localRun.contentHash,
					localRun.createdAt,
					experimentId,
					`other-${evaluationId}`,
				);
				let replies = item.replies;
				switch (item.kind) {
					case "multiple":
						replies = [
							{ kind: "page", runs: [firstRun], nextPageToken: "next" },
							{ kind: "page", runs: [secondRun], nextPageToken: null },
						];
						break;
					case "deleted": {
						const deletedRun = {
							...firstRun,
							info: { ...firstRun.info, lifecycle_stage: "deleted" },
						};
						replies = [
							{ kind: "page", runs: [secondRun], nextPageToken: "next" },
							{ kind: "page", runs: [deletedRun], nextPageToken: null },
						];
						break;
					}
					case "cross_page_duplicate":
						replies = [
							{ kind: "page", runs: [firstRun], nextPageToken: "next" },
							{ kind: "page", runs: [firstRun], nextPageToken: null },
						];
						break;
					default:
						break;
				}
				let searchIndex = 0;
				server = await startFauxServer((request, response) => {
					const url = new URL(request.path, "http://local");
					if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
						sendJson(response, 200, { experiment });
					} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/runs/search") {
						const reply = replies[searchIndex++];
						if (!reply) {
							sendJson(response, 500, { error_code: "UNEXPECTED_PAGE" });
						} else {
							switch (reply.kind) {
								case "page":
									sendJson(response, 200, {
										runs: reply.runs,
										...(reply.nextPageToken === null ? {} : { next_page_token: reply.nextPageToken }),
									});
									break;
								case "http_failure":
									sendJson(response, 503, { error_code: "TEMPORARY_FAILURE" });
									break;
								case "bad_wire":
									sendJson(response, 200, { runs: "not-an-array" });
									break;
							}
						}
					} else {
						sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
					}
				});
				const store = new MlflowPublicationStore(agentDir);
				await claimUnknownRun(store, evaluationId, server.url, experimentId);
				assert.deepEqual(
					await preparer.reconcile({ evaluationId, baseUrl: server.url, signal: new AbortController().signal }),
					{ kind: "outcome_unknown", evaluationId, stage: "run", reason: item.reason },
				);
				assert.equal(
					server.requests.filter((request) => request.path.includes("/runs/search")).length,
					replies.length,
				);
				assert.equal(
					server.requests.some((request) => request.path.includes("/runs/get")),
					false,
				);
				assert.equal(
					server.requests.some((request) => request.path.includes("/runs/create")),
					false,
				);
				assert.equal(
					server.requests.some((request) => request.path.includes("/experiments/create")),
					false,
				);
			} finally {
				await preparer.settle();
				if (server) await server.close();
				assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
				await rm(agentDir, { recursive: true, force: true });
			}
		});
	}
});

test("prepare recovers an unknown run by search and readback without recreating", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const preparer = new MlflowRunPreparer(agentDir);
	let server: FauxServer | undefined;
	try {
		const evaluationId = randomUUID();
		const localRun = await seedEvaluation(agentDir, evaluationId);
		const experimentId = "experiment-unknown-run-prepare";
		const remoteRunId = "run-unknown-run-prepare";
		const experiment = {
			experiment_id: experimentId,
			name: "personal-agent-ml-evaluation-v1",
			lifecycle_stage: "active",
			tags: [
				{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
				{ key: "personal_agent_schema_version", value: "1" },
			],
		};
		const run = runFixture(evaluationId, localRun.contentHash, localRun.createdAt, experimentId, remoteRunId);
		server = await startFauxServer((request, response) => {
			const url = new URL(request.path, "http://local");
			if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
				sendJson(response, 200, { experiment });
			} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/runs/search") {
				sendJson(response, 200, { runs: [run] });
			} else if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/runs/get") {
				sendJson(response, 200, { run });
			} else {
				sendJson(response, 500, { error_code: "UNEXPECTED_MUTATION_OR_ROUTE" });
			}
		});
		const store = new MlflowPublicationStore(agentDir);
		await claimUnknownRun(store, evaluationId, server.url, experimentId);
		assert.deepEqual(
			await preparer.prepare({ evaluationId, baseUrl: server.url, signal: new AbortController().signal }),
			{ kind: "prepared", evaluationId, experimentId, remoteRunId },
		);
		const runState = await store.readRun(evaluationId);
		assert.equal(runState.kind, "linked");
		if (runState.kind === "linked") assert.equal(runState.remoteRunId, remoteRunId);
		assert.equal(
			server.requests.some((request) => request.path.includes("/runs/create")),
			false,
		);
		assert.equal(server.requests.filter((request) => request.path.includes("/runs/search")).length, 1);
	} finally {
		await preparer.settle();
		if (server) await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("reconcile reports terminal run status while prepare refuses it", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const preparer = new MlflowRunPreparer(agentDir);
	let server: FauxServer | undefined;
	try {
		const evaluationId = randomUUID();
		const localRun = await seedEvaluation(agentDir, evaluationId);
		const experimentId = "experiment-terminal-run";
		const remoteRunId = "run-terminal-prepare";
		const experiment = {
			experiment_id: experimentId,
			name: "personal-agent-ml-evaluation-v1",
			lifecycle_stage: "active",
			tags: [
				{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
				{ key: "personal_agent_schema_version", value: "1" },
			],
		};
		const running = runFixture(evaluationId, localRun.contentHash, localRun.createdAt, experimentId, remoteRunId);
		const terminalRun = {
			...running,
			info: { ...running.info, status: "FAILED", end_time: running.info.start_time + 1 },
		};
		server = await startFauxServer((request, response) => {
			const url = new URL(request.path, "http://local");
			if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
				sendJson(response, 200, { experiment });
			} else if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/runs/get") {
				sendJson(response, 200, { run: terminalRun });
			} else {
				sendJson(response, 500, { error_code: "UNEXPECTED_MUTATION_OR_ROUTE" });
			}
		});
		const store = new MlflowPublicationStore(agentDir);
		await store.createIntent(evaluationId, server.url);
		assert.equal((await store.claimExperiment(evaluationId)).kind, "first_claim");
		await store.linkExperiment(evaluationId, experimentId);
		assert.equal((await store.claimRun(evaluationId)).kind, "first_claim");
		await store.linkRun(evaluationId, remoteRunId);
		assert.deepEqual(
			await preparer.reconcile({ evaluationId, baseUrl: server.url, signal: new AbortController().signal }),
			{ kind: "confirmed", evaluationId, experimentId, remoteRunId, status: "FAILED" },
		);
		assert.deepEqual(
			await preparer.prepare({ evaluationId, baseUrl: server.url, signal: new AbortController().signal }),
			{ kind: "outcome_unknown", evaluationId, stage: "run", reason: "inactive" },
		);
		assert.equal(server.requests.filter((request) => request.method === "POST").length, 0);
	} finally {
		await preparer.settle();
		if (server) await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("a missing linked experiment stays bound to its stored ID", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const preparer = new MlflowRunPreparer(agentDir);
	let server: FauxServer | undefined;
	try {
		const evaluationId = randomUUID();
		await seedEvaluation(agentDir, evaluationId);
		const experimentId = "experiment-linked-missing";
		const store = new MlflowPublicationStore(agentDir);
		server = await startFauxServer((request, response) => {
			const url = new URL(request.path, "http://local");
			if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
				sendJson(response, 404, { error_code: "RESOURCE_DOES_NOT_EXIST" });
			} else {
				sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
			}
		});
		const faux = server;
		assert.ok(faux);
		await store.createIntent(evaluationId, faux.url);
		assert.equal((await store.claimExperiment(evaluationId)).kind, "first_claim");
		await store.linkExperiment(evaluationId, experimentId);
		assert.equal((await store.claimRun(evaluationId)).kind, "first_claim");
		await store.linkRun(evaluationId, "run-linked-to-missing-experiment");
		assert.deepEqual(
			await preparer.reconcile({ evaluationId, baseUrl: faux.url, signal: new AbortController().signal }),
			{ kind: "outcome_unknown", evaluationId, stage: "experiment", reason: "remote_missing" },
		);
		assert.deepEqual(
			faux.requests.map((request) => new URL(request.path, faux.url).pathname),
			["/api/2.0/mlflow/experiments/get"],
		);
		assert.equal((await store.readExperiment(evaluationId)).kind, "linked");
		assert.equal((await store.readRun(evaluationId)).kind, "linked");
	} finally {
		await preparer.settle();
		if (server) await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("a missing linked run is not replaced or searched by another ID", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const preparer = new MlflowRunPreparer(agentDir);
	let server: FauxServer | undefined;
	try {
		const evaluationId = randomUUID();
		await seedEvaluation(agentDir, evaluationId);
		const experimentId = "experiment-linked-run";
		const remoteRunId = "run-linked-missing";
		const experiment = {
			experiment_id: experimentId,
			name: "personal-agent-ml-evaluation-v1",
			lifecycle_stage: "active",
			tags: [
				{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
				{ key: "personal_agent_schema_version", value: "1" },
			],
		};
		server = await startFauxServer((request, response) => {
			const url = new URL(request.path, "http://local");
			if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
				sendJson(response, 200, { experiment });
			} else if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/runs/get") {
				sendJson(response, 404, { error_code: "RESOURCE_DOES_NOT_EXIST" });
			} else {
				sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
			}
		});
		const store = new MlflowPublicationStore(agentDir);
		const faux = server;
		assert.ok(faux);
		await claimUnknownRun(store, evaluationId, faux.url, experimentId);
		await store.linkRun(evaluationId, remoteRunId);
		assert.deepEqual(
			await preparer.prepare({ evaluationId, baseUrl: faux.url, signal: new AbortController().signal }),
			{ kind: "outcome_unknown", evaluationId, stage: "run", reason: "remote_missing" },
		);
		assert.deepEqual(
			faux.requests.map((request) => [request.method, new URL(request.path, faux.url).pathname]),
			[
				["GET", "/api/2.0/mlflow/experiments/get"],
				["GET", "/api/2.0/mlflow/runs/get"],
			],
		);
		const linkedRun = await store.readRun(evaluationId);
		assert.equal(linkedRun.kind, "linked");
		if (linkedRun.kind === "linked") {
			assert.equal(linkedRun.experimentId, experimentId);
			assert.equal(linkedRun.remoteRunId, remoteRunId);
		}
	} finally {
		await preparer.settle();
		if (server) await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("cancellation after the real experiment claim keeps the permanent claim without creating", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const preparer = new MlflowRunPreparer(agentDir);
	let server: FauxServer | undefined;
	const reachedClaim = createGate();
	const releaseClaim = createGate();
	const originalClaim = MlflowPublicationStore.prototype.claimExperiment;
	let patched = false;
	const restoreClaim = (): void => {
		if (!patched) return;
		MlflowPublicationStore.prototype.claimExperiment = originalClaim;
		patched = false;
	};
	try {
		const evaluationId = randomUUID();
		await seedEvaluation(agentDir, evaluationId);
		let createCount = 0;
		server = await startFauxServer((request, response) => {
			const url = new URL(request.path, "http://local");
			if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get-by-name") {
				sendJson(response, 404, { error_code: "RESOURCE_DOES_NOT_EXIST" });
			} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/experiments/create") {
				createCount++;
				sendJson(response, 200, { experiment_id: "experiment-never-created" });
			} else {
				sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
			}
		});
		const store = new MlflowPublicationStore(agentDir);
		MlflowPublicationStore.prototype.claimExperiment = async function (this: MlflowPublicationStore, id: string) {
			const result = await originalClaim.call(this, id);
			reachedClaim.open();
			await releaseClaim.wait;
			return result;
		};
		patched = true;
		const controller = new AbortController();
		const accepted = preparer.prepare({ evaluationId, baseUrl: server.url, signal: controller.signal });
		await reachedClaim.wait;
		assert.equal((await store.readExperiment(evaluationId)).kind, "outcome_unknown");
		controller.abort();
		releaseClaim.open();
		assert.deepEqual(await accepted, { kind: "cancelled", evaluationId });
		restoreClaim();
		assert.equal((await store.readExperiment(evaluationId)).kind, "outcome_unknown");
		assert.deepEqual(
			await preparer.prepare({ evaluationId, baseUrl: server.url, signal: new AbortController().signal }),
			{ kind: "outcome_unknown", evaluationId, stage: "experiment", reason: "remote_missing" },
		);
		assert.equal(createCount, 0);
	} finally {
		releaseClaim.open();
		restoreClaim();
		await preparer.settle();
		if (server) await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("cancellation after the real run claim keeps the permanent claim without creating", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const preparer = new MlflowRunPreparer(agentDir);
	let server: FauxServer | undefined;
	const reachedClaim = createGate();
	const releaseClaim = createGate();
	const originalClaim = MlflowPublicationStore.prototype.claimRun;
	let patched = false;
	const restoreClaim = (): void => {
		if (!patched) return;
		MlflowPublicationStore.prototype.claimRun = originalClaim;
		patched = false;
	};
	try {
		const evaluationId = randomUUID();
		await seedEvaluation(agentDir, evaluationId);
		const experimentId = "experiment-before-run-claim";
		const experiment = {
			experiment_id: experimentId,
			name: "personal-agent-ml-evaluation-v1",
			lifecycle_stage: "active",
			tags: [
				{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
				{ key: "personal_agent_schema_version", value: "1" },
			],
		};
		server = await startFauxServer((request, response) => {
			const url = new URL(request.path, "http://local");
			if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
				sendJson(response, 200, { experiment });
			} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/runs/search") {
				sendJson(response, 200, { runs: [] });
			} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/runs/create") {
				sendJson(response, 500, { error_code: "UNEXPECTED_MUTATION" });
			} else {
				sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
			}
		});
		const store = new MlflowPublicationStore(agentDir);
		await store.createIntent(evaluationId, server.url);
		assert.equal((await store.claimExperiment(evaluationId)).kind, "first_claim");
		await store.linkExperiment(evaluationId, experimentId);
		MlflowPublicationStore.prototype.claimRun = async function (this: MlflowPublicationStore, id: string) {
			const result = await originalClaim.call(this, id);
			reachedClaim.open();
			await releaseClaim.wait;
			return result;
		};
		patched = true;
		const controller = new AbortController();
		const accepted = preparer.prepare({ evaluationId, baseUrl: server.url, signal: controller.signal });
		await reachedClaim.wait;
		assert.equal((await store.readRun(evaluationId)).kind, "outcome_unknown");
		controller.abort();
		releaseClaim.open();
		assert.deepEqual(await accepted, { kind: "cancelled", evaluationId });
		restoreClaim();
		assert.equal((await store.readRun(evaluationId)).kind, "outcome_unknown");
		assert.deepEqual(
			await preparer.prepare({ evaluationId, baseUrl: server.url, signal: new AbortController().signal }),
			{ kind: "outcome_unknown", evaluationId, stage: "run", reason: "remote_missing" },
		);
		assert.equal(
			server.requests.some((request) => request.path.includes("/runs/create")),
			false,
		);
	} finally {
		releaseClaim.open();
		restoreClaim();
		await preparer.settle();
		if (server) await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("cancellation after a completed local read prevents the next remote lookup", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const preparer = new MlflowRunPreparer(agentDir);
	let server: FauxServer | undefined;
	const reachedRead = createGate();
	const releaseRead = createGate();
	const originalRead = MlflowPublicationStore.prototype.readExperiment;
	let patched = false;
	const restoreRead = (): void => {
		if (!patched) return;
		MlflowPublicationStore.prototype.readExperiment = originalRead;
		patched = false;
	};
	try {
		const evaluationId = randomUUID();
		await seedEvaluation(agentDir, evaluationId);
		server = await startFauxServer((_request, response) => {
			response.writeHead(500).end();
		});
		const store = new MlflowPublicationStore(agentDir);
		MlflowPublicationStore.prototype.readExperiment = async function (this: MlflowPublicationStore, id: string) {
			const result = await originalRead.call(this, id);
			reachedRead.open();
			await releaseRead.wait;
			return result;
		};
		patched = true;
		const controller = new AbortController();
		const accepted = preparer.prepare({ evaluationId, baseUrl: server.url, signal: controller.signal });
		await reachedRead.wait;
		controller.abort();
		releaseRead.open();
		assert.deepEqual(await accepted, { kind: "cancelled", evaluationId });
		restoreRead();
		assert.equal((await store.readExperiment(evaluationId)).kind, "missing");
		assert.equal(server.requestCount(), 0);
	} finally {
		releaseRead.open();
		restoreRead();
		await preparer.settle();
		if (server) await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("cancellation after CreateRun reaches MLflow prevents readback and keeps the claim", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const preparer = new MlflowRunPreparer(agentDir);
	let server: FauxServer | undefined;
	const reachedCreate = createGate();
	const releaseCreate = createGate();
	try {
		const evaluationId = randomUUID();
		const localRun = await seedEvaluation(agentDir, evaluationId);
		const experimentId = "experiment-create-run-cancel";
		const experiment = {
			experiment_id: experimentId,
			name: "personal-agent-ml-evaluation-v1",
			lifecycle_stage: "active",
			tags: [
				{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
				{ key: "personal_agent_schema_version", value: "1" },
			],
		};
		let createRunCount = 0;
		server = await startFauxServer(async (request, response) => {
			const url = new URL(request.path, "http://local");
			if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get-by-name") {
				sendJson(response, 404, { error_code: "RESOURCE_DOES_NOT_EXIST" });
			} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/experiments/create") {
				sendJson(response, 200, { experiment_id: experimentId });
			} else if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
				sendJson(response, 200, { experiment });
			} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/runs/create") {
				createRunCount++;
				reachedCreate.open();
				await releaseCreate.wait;
				if (!response.destroyed) {
					sendJson(response, 200, {
						run: runFixture(
							evaluationId,
							localRun.contentHash,
							localRun.createdAt,
							experimentId,
							"run-after-cancel",
						),
					});
				}
			} else {
				sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
			}
		});
		const store = new MlflowPublicationStore(agentDir);
		const controller = new AbortController();
		const accepted = preparer.prepare({ evaluationId, baseUrl: server.url, signal: controller.signal });
		await reachedCreate.wait;
		assert.equal(createRunCount, 1);
		assert.equal((await store.readRun(evaluationId)).kind, "outcome_unknown");
		controller.abort();
		releaseCreate.open();
		assert.deepEqual(await accepted, { kind: "cancelled", evaluationId });
		assert.equal(createRunCount, 1);
		assert.equal(
			server.requests.some((request) => request.path.includes("/runs/get")),
			false,
		);
		assert.equal((await store.readRun(evaluationId)).kind, "outcome_unknown");
	} finally {
		releaseCreate.open();
		await preparer.settle();
		if (server) await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("cancellation after a persisted experiment receipt prevents run preparation", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const preparer = new MlflowRunPreparer(agentDir);
	let server: FauxServer | undefined;
	const reachedLink = createGate();
	const releaseLink = createGate();
	const originalLink = MlflowPublicationStore.prototype.linkExperiment;
	let patched = false;
	const restoreLink = (): void => {
		if (!patched) return;
		MlflowPublicationStore.prototype.linkExperiment = originalLink;
		patched = false;
	};
	try {
		const evaluationId = randomUUID();
		await seedEvaluation(agentDir, evaluationId);
		const experimentId = "experiment-link-cancel";
		const experiment = {
			experiment_id: experimentId,
			name: "personal-agent-ml-evaluation-v1",
			lifecycle_stage: "active",
			tags: [
				{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
				{ key: "personal_agent_schema_version", value: "1" },
			],
		};
		server = await startFauxServer((request, response) => {
			const url = new URL(request.path, "http://local");
			if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get-by-name") {
				sendJson(response, 404, { error_code: "RESOURCE_DOES_NOT_EXIST" });
			} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/experiments/create") {
				sendJson(response, 200, { experiment_id: experimentId });
			} else if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
				sendJson(response, 200, { experiment });
			} else {
				sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
			}
		});
		const store = new MlflowPublicationStore(agentDir);
		MlflowPublicationStore.prototype.linkExperiment = async function (
			this: MlflowPublicationStore,
			id: string,
			linkedExperimentId: string,
		) {
			const result = await originalLink.call(this, id, linkedExperimentId);
			reachedLink.open();
			await releaseLink.wait;
			return result;
		};
		patched = true;
		const controller = new AbortController();
		const accepted = preparer.prepare({ evaluationId, baseUrl: server.url, signal: controller.signal });
		await reachedLink.wait;
		assert.equal((await store.readExperiment(evaluationId)).kind, "linked");
		controller.abort();
		releaseLink.open();
		assert.deepEqual(await accepted, { kind: "cancelled", evaluationId });
		restoreLink();
		assert.equal((await store.readRun(evaluationId)).kind, "missing");
		assert.equal(
			server.requests.some((request) => request.path.includes("/runs/create")),
			false,
		);
	} finally {
		releaseLink.open();
		restoreLink();
		await preparer.settle();
		if (server) await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("the 30-second deadline starts synchronously when prepare is accepted", async () => {
	const tempRoot = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-post-spec-"));
	const agentDir = join(tempRoot, "not-created");
	const preparer = new MlflowRunPreparer(agentDir);
	const originalTimeout = AbortSignal.timeout;
	const deadlineController = new AbortController();
	const timeoutCalls: number[] = [];
	let timeoutPatched = false;
	let rejected: Promise<void> | undefined;
	const restoreTimeout = (): void => {
		if (!timeoutPatched) return;
		AbortSignal.timeout = originalTimeout;
		timeoutPatched = false;
	};
	try {
		AbortSignal.timeout = (milliseconds: number): AbortSignal => {
			timeoutCalls.push(milliseconds);
			return deadlineController.signal;
		};
		timeoutPatched = true;
		const accepted = preparer.prepare({
			evaluationId: randomUUID(),
			baseUrl: "http://127.0.0.1:1",
			signal: new AbortController().signal,
		});
		rejected = assert.rejects(
			accepted,
			(error: unknown) => error instanceof MlflowRunPreparationError && error.status === 404,
		);
		assert.equal(timeoutCalls.length, 1);
		assert.equal(timeoutCalls[0], 30_000);
		await rejected;
		rejected = undefined;
	} finally {
		if (rejected) await rejected;
		restoreTimeout();
		await preparer.settle();
		assert.deepEqual(await readdir(tempRoot), []);
		assert.ok(resolve(tempRoot).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(tempRoot, { recursive: true, force: true });
	}
});

test("the 30-second total deadline stops before requesting the next search page", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const preparer = new MlflowRunPreparer(agentDir);
	let server: FauxServer | undefined;
	const originalTimeout = AbortSignal.timeout;
	const deadlineController = new AbortController();
	const timeoutCalls: number[] = [];
	let patched = false;
	const restoreTimeout = (): void => {
		if (!patched) return;
		AbortSignal.timeout = originalTimeout;
		patched = false;
	};
	try {
		const evaluationId = randomUUID();
		await seedEvaluation(agentDir, evaluationId);
		const experimentId = "experiment-deadline-search";
		const experiment = {
			experiment_id: experimentId,
			name: "personal-agent-ml-evaluation-v1",
			lifecycle_stage: "active",
			tags: [
				{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
				{ key: "personal_agent_schema_version", value: "1" },
			],
		};
		server = await startFauxServer((request, response) => {
			const url = new URL(request.path, "http://local");
			if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
				sendJson(response, 200, { experiment });
			} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/runs/search") {
				sendJson(response, 200, { runs: [], next_page_token: "next" });
				deadlineController.abort();
			} else {
				sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
			}
		});
		const store = new MlflowPublicationStore(agentDir);
		await claimUnknownRun(store, evaluationId, server.url, experimentId);
		AbortSignal.timeout = (milliseconds: number): AbortSignal => {
			timeoutCalls.push(milliseconds);
			return milliseconds === 30_000 ? deadlineController.signal : originalTimeout(milliseconds);
		};
		patched = true;
		assert.deepEqual(
			await preparer.reconcile({ evaluationId, baseUrl: server.url, signal: new AbortController().signal }),
			{ kind: "outcome_unknown", evaluationId, stage: "run", reason: "deadline" },
		);
		restoreTimeout();
		assert.deepEqual(timeoutCalls, [30_000, 5_000, 5_000]);
		assert.equal(server.requests.filter((request) => request.path.includes("/runs/search")).length, 1);
		assert.equal(
			server.requests.some((request) => request.path.includes("/runs/get")),
			false,
		);
	} finally {
		restoreTimeout();
		await preparer.settle();
		if (server) await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("a native five-second Tracking request timeout remains remote_unavailable", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const preparer = new MlflowRunPreparer(agentDir);
	let server: FauxServer | undefined;
	try {
		const evaluationId = randomUUID();
		await seedEvaluation(agentDir, evaluationId);
		const experimentId = "experiment-single-request-timeout";
		server = await startFauxServer((_request, _response) => {});
		const store = new MlflowPublicationStore(agentDir);
		await store.createIntent(evaluationId, server.url);
		assert.equal((await store.claimExperiment(evaluationId)).kind, "first_claim");
		await store.linkExperiment(evaluationId, experimentId);
		assert.deepEqual(
			await preparer.reconcile({ evaluationId, baseUrl: server.url, signal: new AbortController().signal }),
			{ kind: "outcome_unknown", evaluationId, stage: "experiment", reason: "remote_unavailable" },
		);
		assert.equal(server.requestCount(), 1);
		assert.equal(
			server.requests[0]?.path,
			"/api/2.0/mlflow/experiments/get?experiment_id=experiment-single-request-timeout",
		);
	} finally {
		await preparer.settle();
		if (server) await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("caller cancellation takes priority when the total deadline is already expired", async () => {
	const tempRoot = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const agentDir = join(tempRoot, "not-created");
	const preparer = new MlflowRunPreparer(agentDir);
	const originalTimeout = AbortSignal.timeout;
	const deadlineController = new AbortController();
	deadlineController.abort();
	let patched = false;
	const restoreTimeout = (): void => {
		if (!patched) return;
		AbortSignal.timeout = originalTimeout;
		patched = false;
	};
	try {
		AbortSignal.timeout = (milliseconds: number): AbortSignal => {
			assert.equal(milliseconds, 30_000);
			return deadlineController.signal;
		};
		patched = true;
		const evaluationId = randomUUID();
		const caller = new AbortController();
		caller.abort();
		assert.deepEqual(await preparer.prepare({ evaluationId, baseUrl: "http://127.0.0.1:1", signal: caller.signal }), {
			kind: "cancelled",
			evaluationId,
		});
		const deadlineEvaluationId = randomUUID();
		assert.deepEqual(
			await preparer.prepare({
				evaluationId: deadlineEvaluationId,
				baseUrl: "http://127.0.0.1:1",
				signal: new AbortController().signal,
			}),
			{
				kind: "outcome_unknown",
				evaluationId: deadlineEvaluationId,
				stage: "experiment",
				reason: "deadline",
			},
		);
	} finally {
		restoreTimeout();
		await preparer.settle();
		assert.deepEqual(await readdir(tempRoot), []);
		assert.ok(resolve(tempRoot).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(tempRoot, { recursive: true, force: true });
	}
});

test("settle drains two accepted operations and closes both entry points", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const preparer = new MlflowRunPreparer(agentDir);
	let server: FauxServer | undefined;
	const reachedPrepareRead = createGate();
	const releasePrepareRead = createGate();
	const reachedReconcileRead = createGate();
	const releaseReconcileRead = createGate();
	const originalReadExperiment = MlflowPublicationStore.prototype.readExperiment;
	const originalReadIntent = MlflowPublicationStore.prototype.readIntent;
	let readExperimentPatched = false;
	let readIntentPatched = false;
	const restoreReads = (): void => {
		if (readExperimentPatched) MlflowPublicationStore.prototype.readExperiment = originalReadExperiment;
		if (readIntentPatched) MlflowPublicationStore.prototype.readIntent = originalReadIntent;
		readExperimentPatched = false;
		readIntentPatched = false;
	};
	try {
		const prepareEvaluationId = randomUUID();
		const reconcileEvaluationId = randomUUID();
		await seedEvaluation(agentDir, prepareEvaluationId);
		await seedEvaluation(agentDir, reconcileEvaluationId);
		server = await startFauxServer((_request, response) => sendJson(response, 500, { error_code: "TEMPORARY" }));
		const store = new MlflowPublicationStore(agentDir);
		await store.createIntent(reconcileEvaluationId, server.url);
		MlflowPublicationStore.prototype.readExperiment = async function (this: MlflowPublicationStore, id: string) {
			const result = await originalReadExperiment.call(this, id);
			if (id === prepareEvaluationId) {
				reachedPrepareRead.open();
				await releasePrepareRead.wait;
			}
			return result;
		};
		readExperimentPatched = true;
		MlflowPublicationStore.prototype.readIntent = async function (this: MlflowPublicationStore, id: string) {
			const result = await originalReadIntent.call(this, id);
			if (id === reconcileEvaluationId) {
				reachedReconcileRead.open();
				await releaseReconcileRead.wait;
			}
			return result;
		};
		readIntentPatched = true;
		const prepareAccepted = preparer.prepare({
			evaluationId: prepareEvaluationId,
			baseUrl: server.url,
			signal: new AbortController().signal,
		});
		const reconcileAccepted = preparer.reconcile({
			evaluationId: reconcileEvaluationId,
			baseUrl: server.url,
			signal: new AbortController().signal,
		});
		await waitForGate(reachedPrepareRead, "prepare read", server);
		await waitForGate(reachedReconcileRead, "reconcile read", server);
		const settled = preparer.settle().then(() => "settled" as const);
		await assert.rejects(
			preparer.prepare({
				evaluationId: randomUUID(),
				baseUrl: server.url,
				signal: new AbortController().signal,
			}),
			(error: unknown) => error instanceof MlflowRunPreparationError && error.status === 503,
		);
		await assert.rejects(
			preparer.reconcile({
				evaluationId: randomUUID(),
				baseUrl: server.url,
				signal: new AbortController().signal,
			}),
			(error: unknown) => error instanceof MlflowRunPreparationError && error.status === 503,
		);
		releasePrepareRead.open();
		const firstCompletion = await Promise.race([
			settled.then(() => "settled" as const),
			prepareAccepted.then(() => "prepare" as const),
		]);
		assert.equal(firstCompletion, "prepare");
		releaseReconcileRead.open();
		const [prepareResult, reconcileResult] = await Promise.all([prepareAccepted, reconcileAccepted]);
		assert.deepEqual(prepareResult, {
			kind: "outcome_unknown",
			evaluationId: prepareEvaluationId,
			stage: "experiment",
			reason: "remote_unavailable",
		});
		assert.deepEqual(reconcileResult, {
			kind: "awaiting_explicit_prepare",
			evaluationId: reconcileEvaluationId,
			stage: "experiment",
		});
		await settled;
	} finally {
		releasePrepareRead.open();
		releaseReconcileRead.open();
		restoreReads();
		await preparer.settle();
		if (server) await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("pre-aborted operations cancel before touching local storage or MLflow", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-"));
	const server = await startFauxServer((_request, response) => {
		response.writeHead(500).end();
	});
	const preparer = new MlflowRunPreparer(agentDir);
	const blockedRoot = join(agentDir, "ml");
	const sentinel = "keep this blocking file unchanged";
	await writeFile(blockedRoot, sentinel);
	const controller = new AbortController();
	controller.abort();
	const evaluationId = randomUUID();
	try {
		const [prepared, reconciled] = await Promise.all([
			preparer.prepare({ evaluationId, baseUrl: server.url, signal: controller.signal }),
			preparer.reconcile({ evaluationId, baseUrl: server.url, signal: controller.signal }),
		]);
		assert.deepEqual(prepared, { kind: "cancelled", evaluationId });
		assert.deepEqual(reconciled, { kind: "cancelled", evaluationId });
		assert.equal(await readFile(blockedRoot, "utf8"), sentinel);
		assert.equal(server.requestCount(), 0);
	} finally {
		await preparer.settle();
		await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("prepare snapshots evaluationId when accepting the input", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-post-quality-evaluation-id-"));
	const preparer = new MlflowRunPreparer(agentDir);
	const evaluationId = randomUUID();
	const redirectedEvaluationId = randomUUID();
	const localRuns = new Map<string, MlEvaluationRunRecord>();
	const createdRuns = new Map<string, ReturnType<typeof runFixture>>();
	const experimentId = "experiment-input-snapshot";
	const experiment = {
		experiment_id: experimentId,
		name: "personal-agent-ml-evaluation-v1",
		lifecycle_stage: "active",
		tags: [
			{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
			{ key: "personal_agent_schema_version", value: "1" },
		],
	};
	let server: FauxServer | undefined;
	try {
		localRuns.set(evaluationId, await seedEvaluation(agentDir, evaluationId, "P"));
		localRuns.set(redirectedEvaluationId, await seedEvaluation(agentDir, redirectedEvaluationId, "Q"));
		const faux = await startFauxServer((request, response) => {
			const url = new URL(request.path, "http://local");
			if (
				request.method === "GET" &&
				(url.pathname === "/api/2.0/mlflow/experiments/get" ||
					url.pathname === "/api/2.0/mlflow/experiments/get-by-name")
			) {
				sendJson(response, 200, { experiment });
			} else if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/runs/create") {
				const body = requireRecord(request.body);
				assert.ok(Array.isArray(body.tags));
				const evaluationTag = body.tags.find((tag) => isRecord(tag) && tag.key === "personal_agent_eval_id");
				assert.ok(isRecord(evaluationTag));
				assert.ok(typeof evaluationTag.value === "string");
				const requestedEvaluationId = evaluationTag.value;
				const localRun = localRuns.get(requestedEvaluationId);
				if (!localRun) {
					sendJson(response, 400, { error_code: "UNKNOWN_EVALUATION" });
					return;
				}
				const remoteRunId = `run-${requestedEvaluationId}`;
				const run = runFixture(
					requestedEvaluationId,
					localRun.contentHash,
					localRun.createdAt,
					experimentId,
					remoteRunId,
				);
				createdRuns.set(remoteRunId, run);
				sendJson(response, 200, { run });
			} else if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/runs/get") {
				const run = createdRuns.get(url.searchParams.get("run_id") ?? "");
				if (run) sendJson(response, 200, { run });
				else sendJson(response, 404, { error_code: "RESOURCE_DOES_NOT_EXIST" });
			} else {
				sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
			}
		});
		server = faux;
		const store = new MlflowPublicationStore(agentDir);
		await store.createIntent(evaluationId, faux.url);
		assert.equal((await store.claimExperiment(evaluationId)).kind, "first_claim");
		await store.linkExperiment(evaluationId, experimentId);

		const input: MlflowRunPreparationInput = {
			evaluationId,
			baseUrl: faux.url,
			signal: new AbortController().signal,
		};
		const accepted = preparer.prepare(input);
		input.evaluationId = redirectedEvaluationId;
		const result = await accepted;
		const createRunRequests = faux.requests.filter(
			(request) =>
				request.method === "POST" && new URL(request.path, faux.url).pathname === "/api/2.0/mlflow/runs/create",
		);
		const wireEvaluationIds = createRunRequests.map((request) => {
			const body = requireRecord(request.body);
			assert.ok(Array.isArray(body.tags));
			const evaluationTag = body.tags.find((tag) => isRecord(tag) && tag.key === "personal_agent_eval_id");
			assert.ok(isRecord(evaluationTag));
			assert.ok(typeof evaluationTag.value === "string");
			return evaluationTag.value;
		});
		const originalIntent = await store.readIntent(evaluationId);
		const redirectedIntent = await store.readIntent(redirectedEvaluationId);
		assert.deepEqual(
			{
				result,
				originalIntentEvaluationId: originalIntent?.evaluationId ?? null,
				redirectedIntentEvaluationId: redirectedIntent?.evaluationId ?? null,
				wireEvaluationIds,
			},
			{
				result: {
					kind: "prepared",
					evaluationId,
					experimentId,
					remoteRunId: `run-${evaluationId}`,
				},
				originalIntentEvaluationId: evaluationId,
				redirectedIntentEvaluationId: null,
				wireEvaluationIds: [evaluationId],
			},
		);
	} finally {
		await preparer.settle();
		if (server) await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("prepare keeps the accepted caller signal when the input object changes", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-run-preparation-post-quality-signal-"));
	const preparer = new MlflowRunPreparer(agentDir);
	const evaluationId = randomUUID();
	const callerController = new AbortController();
	const replacementController = new AbortController();
	const experiment = {
		experiment_id: "experiment-input-snapshot",
		name: "personal-agent-ml-evaluation-v1",
		lifecycle_stage: "active",
		tags: [
			{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
			{ key: "personal_agent_schema_version", value: "1" },
		],
	};
	let server: FauxServer | undefined;
	try {
		await seedEvaluation(agentDir, evaluationId);
		server = await startFauxServer((request, response) => {
			const url = new URL(request.path, "http://local");
			if (
				request.method === "GET" &&
				(url.pathname === "/api/2.0/mlflow/experiments/get" ||
					url.pathname === "/api/2.0/mlflow/experiments/get-by-name")
			) {
				sendJson(response, 200, { experiment });
			} else {
				sendJson(response, 500, { error_code: "UNEXPECTED_ROUTE" });
			}
		});
		const store = new MlflowPublicationStore(agentDir);
		const input: MlflowRunPreparationInput = {
			evaluationId,
			baseUrl: server.url,
			signal: callerController.signal,
		};
		const accepted = preparer.prepare(input);
		input.signal = replacementController.signal;
		callerController.abort();
		assert.equal(callerController.signal.aborted, true);
		assert.equal(replacementController.signal.aborted, false);

		const result = await accepted;
		assert.deepEqual(
			{
				result,
				intent: await store.readIntent(evaluationId),
				requestCount: server.requestCount(),
			},
			{
				result: { kind: "cancelled", evaluationId },
				intent: null,
				requestCount: 0,
			},
		);
	} finally {
		await preparer.settle();
		if (server) await server.close();
		assert.ok(resolve(agentDir).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(agentDir, { recursive: true, force: true });
	}
});
