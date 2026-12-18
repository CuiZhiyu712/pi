// Verifies one-time MLflow result publication and read-only history reconciliation.

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { test } from "node:test";
import { MlflowPublicationStore } from "../src/ml/evaluation/mlflow-publication-store.ts";
import { projectMlflowResult } from "../src/ml/evaluation/mlflow-result-projection.ts";
import {
	MlflowResultPublicationError,
	type MlflowResultPublicationInput,
	MlflowResultPublisher,
} from "../src/ml/evaluation/mlflow-result-publication.ts";
import { MlflowResultStore } from "../src/ml/evaluation/mlflow-result-store.ts";
import { MlflowRunPreparer } from "../src/ml/evaluation/mlflow-run-preparation.ts";
import {
	type MlflowKeyValue,
	type MlflowMetric,
	MlflowTrackingClient,
	MlflowTrackingError,
} from "../src/ml/evaluation/mlflow-tracking-client.ts";
import { type MlEvaluationRunRecord, MlEvaluationRunStore } from "../src/ml/evaluation/run-store.ts";
import type { MlEvaluationResult } from "../src/ml/evaluation/types.ts";

const datasetId = "a".repeat(64);
const annotationVersionId = "b".repeat(64);
const experimentId = "exp_result_publication";
const remoteRunId = "run_result_publication";

interface FauxRequest {
	method: string;
	path: string;
	body: unknown;
}

interface FauxServer {
	url: string;
	requests: FauxRequest[];
	close(): Promise<void>;
}

interface ExperimentWire {
	experiment_id: string;
	name: string;
	lifecycle_stage: "active" | "deleted";
	tags: MlflowKeyValue[];
}

interface RunWire {
	info: {
		run_id: string;
		experiment_id: string;
		status: "RUNNING" | "SCHEDULED" | "FINISHED" | "FAILED" | "KILLED";
		lifecycle_stage: "active" | "deleted";
		start_time: number;
		end_time: number;
		run_name: string;
	};
	data: { metrics: MlflowMetric[]; params: MlflowKeyValue[]; tags: MlflowKeyValue[] };
}

interface FauxHistoryPage {
	requestToken: string | null;
	metrics: MlflowMetric[];
	nextPageToken: string | null;
}

interface FauxMlflowState {
	experiment: ExperimentWire | null;
	run: RunWire | null;
	history: Map<string, MlflowMetric[]>;
	historyPages: Map<string, FauxHistoryPage[]>;
	historyPagesAfterLog?: Map<string, FauxHistoryPage[]>;
	paramsAfterLog?: MlflowKeyValue[];
	logBatches: Array<{ runId: string; metrics: MlflowMetric[]; params: MlflowKeyValue[] }>;
	logMode: "ack" | "bad_ack" | "http_503" | "http_503_partial";
	beforeRunReply?: (requestNumber: number) => Promise<void>;
	beforeLogReply?: () => Promise<void>;
	missingRunErrorCode?: string;
}

interface Fixture {
	agentDir: string;
	evaluationId: string;
	baseUrl: string;
	localRun: MlEvaluationRunRecord;
	state: FauxMlflowState;
	faux: FauxServer;
	publisher: MlflowResultPublisher;
}

interface Gate {
	promise: Promise<void>;
	release(): void;
}

function gate(): Gate {
	let release = () => {};
	const promise = new Promise<void>((resolveGate) => {
		release = resolveGate;
	});
	return { promise, release };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (predicate()) return;
		await new Promise<void>((resolveNext) => setImmediate(resolveNext));
	}
	throw new Error("Timed out waiting for faux server activity");
}

async function startFauxServer(state: FauxMlflowState): Promise<FauxServer> {
	const requests: FauxRequest[] = [];
	let runGetCount = 0;
	const server = createServer((incoming, response) => {
		void readRequest(incoming)
			.then(async (request) => {
				requests.push(request);
				await handleRequest(request, response, state, () => ++runGetCount);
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
		close: async () => {
			server.closeAllConnections();
			await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
		},
	};
}

async function readRequest(request: IncomingMessage): Promise<FauxRequest> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(Buffer.from(chunk));
	const rawBody = Buffer.concat(chunks).toString("utf8");
	return {
		method: request.method ?? "",
		path: request.url ?? "/",
		body: rawBody.length > 0 ? JSON.parse(rawBody) : undefined,
	};
}

async function handleRequest(
	request: FauxRequest,
	response: ServerResponse,
	state: FauxMlflowState,
	nextRunGetCount: () => number,
): Promise<void> {
	const url = new URL(request.path, "http://local");
	if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get-by-name") {
		if (state.experiment) sendJson(response, 200, { experiment: state.experiment });
		else sendJson(response, 404, { error_code: "RESOURCE_DOES_NOT_EXIST" });
		return;
	}
	if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/experiments/create") {
		const body = recordValue(request.body);
		state.experiment = {
			experiment_id: experimentId,
			name: stringValue(body.name),
			lifecycle_stage: "active",
			tags: keyValues(body.tags),
		};
		sendJson(response, 200, { experiment_id: experimentId });
		return;
	}
	if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/experiments/get") {
		if (state.experiment && url.searchParams.get("experiment_id") === state.experiment.experiment_id)
			sendJson(response, 200, { experiment: state.experiment });
		else sendJson(response, 404, { error_code: "RESOURCE_DOES_NOT_EXIST" });
		return;
	}
	if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/runs/create") {
		const body = recordValue(request.body);
		state.run = {
			info: {
				run_id: remoteRunId,
				experiment_id: stringValue(body.experiment_id),
				status: "RUNNING",
				lifecycle_stage: "active",
				start_time: numberValue(body.start_time),
				end_time: 0,
				run_name: stringValue(body.run_name),
			},
			data: { metrics: [], params: [], tags: keyValues(body.tags) },
		};
		sendJson(response, 200, { run: state.run });
		return;
	}
	if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/runs/get") {
		const requestNumber = nextRunGetCount();
		await state.beforeRunReply?.(requestNumber);
		const run = state.run;
		if (run && url.searchParams.get("run_id") === remoteRunId) sendJson(response, 200, { run });
		else sendJson(response, 404, { error_code: state.missingRunErrorCode ?? "RESOURCE_DOES_NOT_EXIST" });
		return;
	}
	if (request.method === "POST" && url.pathname === "/api/2.0/mlflow/runs/log-batch") {
		const body = recordValue(request.body);
		const batch = {
			runId: stringValue(body.run_id),
			metrics: metrics(body.metrics),
			params: keyValues(body.params),
		};
		state.logBatches.push(batch);
		if (state.logMode === "http_503") {
			sendJson(response, 503, { error_code: "TEMPORARY_FAILURE" });
			return;
		}
		if (state.logMode === "http_503_partial") {
			const metric = batch.metrics[0];
			if (metric) appendRemoteMetric(state, metric);
			sendJson(response, 503, { error_code: "TEMPORARY_FAILURE" });
			return;
		}
		for (const metric of batch.metrics) appendRemoteMetric(state, metric);
		const run = state.run;
		if (run) {
			const params = new Map(run.data.params.map((item) => [item.key, item.value]));
			for (const item of batch.params) params.set(item.key, item.value);
			state.run = {
				...run,
				data: {
					...run.data,
					metrics: [...run.data.metrics, ...batch.metrics],
					params: state.paramsAfterLog ?? [...params].map(([key, value]) => ({ key, value })),
				},
			};
		}
		if (state.historyPagesAfterLog) state.historyPages = state.historyPagesAfterLog;
		await state.beforeLogReply?.();
		if (state.logMode === "bad_ack") sendJson(response, 200, { unexpected: true });
		else response.writeHead(200, { "content-type": "application/json" }).end("{}");
		return;
	}
	if (request.method === "GET" && url.pathname === "/api/2.0/mlflow/metrics/get-history") {
		const key = url.searchParams.get("metric_key") ?? "";
		const token = url.searchParams.get("page_token");
		const pages = state.historyPages.get(key);
		const page = pages?.find((candidate) => candidate.requestToken === token);
		if (page) {
			sendJson(response, 200, {
				metrics: page.metrics,
				...(page.nextPageToken === null ? {} : { next_page_token: page.nextPageToken }),
			});
			return;
		}
		const history = state.history.get(key) ?? [];
		sendJson(response, 200, { metrics: history });
		return;
	}
	response
		.writeHead(500, { "content-type": "application/json" })
		.end(JSON.stringify({ error_code: "UNEXPECTED_ROUTE" }));
}

async function seedLinkedFixture(): Promise<Fixture> {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-result-publication-"));
	const evaluationId = randomUUID();
	const localRun = await seedEvaluation(agentDir, evaluationId);
	const state: FauxMlflowState = {
		experiment: null,
		run: null,
		history: new Map(),
		historyPages: new Map(),
		logBatches: [],
		logMode: "ack",
	};
	const faux = await startFauxServer(state);
	const preparer = new MlflowRunPreparer(agentDir);
	try {
		assert.deepEqual(
			await preparer.prepare({ evaluationId, baseUrl: faux.url, signal: new AbortController().signal }),
			{ kind: "prepared", evaluationId, experimentId, remoteRunId },
		);
	} catch (error) {
		await preparer.settle();
		await faux.close();
		await removeTemporaryDirectory(agentDir);
		throw error;
	}
	await preparer.settle();
	faux.requests.length = 0;
	return {
		agentDir,
		evaluationId,
		baseUrl: faux.url,
		localRun,
		state,
		faux,
		publisher: new MlflowResultPublisher(agentDir),
	};
}

async function seedEvaluation(agentDir: string, evaluationId: string): Promise<MlEvaluationRunRecord> {
	const predictions = [{ sample_id: "s1", split: "test" as const, predicted_label: "P" }];
	const predictionFile = JSON.stringify({ schemaVersion: 1, datasetId, annotationVersionId, predictions });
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
	return (await new MlEvaluationRunStore(agentDir).createOrRead(evaluationId, sha256(predictionFile), result)).record;
}

function appendRemoteMetric(state: FauxMlflowState, metric: MlflowMetric): void {
	const previous = state.history.get(metric.key) ?? [];
	state.history.set(metric.key, [...previous, metric]);
}

function publicationInput(fixture: Fixture, signal = new AbortController().signal): MlflowResultPublicationInput {
	return { evaluationId: fixture.evaluationId, baseUrl: fixture.baseUrl, signal };
}

function routeRequests(fixture: Fixture, method: string, path: string): FauxRequest[] {
	return fixture.faux.requests.filter(
		(request) => request.method === method && new URL(request.path, fixture.baseUrl).pathname === path,
	);
}

async function closeFixture(fixture: Fixture): Promise<void> {
	await fixture.publisher.settle();
	await fixture.faux.close();
	await removeTemporaryDirectory(fixture.agentDir);
}

async function removeTemporaryDirectory(directory: string): Promise<void> {
	assert.ok(resolve(directory).startsWith(`${resolve(tmpdir())}${sep}`));
	await rm(directory, { recursive: true, force: true });
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
	response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function recordValue(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) throw new Error("Expected a faux wire object");
	return value;
}

function stringValue(value: unknown): string {
	if (typeof value !== "string") throw new Error("Expected a faux wire string");
	return value;
}

function numberValue(value: unknown): number {
	if (typeof value !== "number") throw new Error("Expected a faux wire number");
	return value;
}

function keyValues(value: unknown): MlflowKeyValue[] {
	if (!Array.isArray(value)) throw new Error("Expected faux wire key-values");
	return value.map((candidate) => {
		const item = recordValue(candidate);
		return { key: stringValue(item.key), value: stringValue(item.value) };
	});
}

function metrics(value: unknown): MlflowMetric[] {
	if (!Array.isArray(value)) throw new Error("Expected faux wire metrics");
	return value.map((candidate) => {
		const item = recordValue(candidate);
		return {
			key: stringValue(item.key),
			value: numberValue(item.value),
			timestamp: numberValue(item.timestamp),
			step: numberValue(item.step),
		};
	});
}

function sha256(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

test("constructor is inert and reconcile without intent awaits explicit preparation", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-result-publication-"));
	const faux = await startFauxServer({
		experiment: null,
		run: null,
		history: new Map(),
		historyPages: new Map(),
		logBatches: [],
		logMode: "ack",
	});
	const publisher = new MlflowResultPublisher(agentDir);
	const evaluationId = "11111111-1111-4111-8111-111111111111";
	try {
		assert.deepEqual(await readdir(agentDir), []);
		assert.deepEqual(faux.requests, []);
		assert.deepEqual(
			await publisher.reconcile({ evaluationId, baseUrl: faux.url, signal: new AbortController().signal }),
			{ kind: "awaiting_explicit_prepare", evaluationId, stage: "intent" },
		);
		assert.deepEqual(faux.requests, []);
		assert.equal(
			await pathExists(join(agentDir, "ml", "evaluation", "mlflow-result-publications", "operations")),
			false,
		);
	} finally {
		await publisher.settle();
		await faux.close();
		await removeTemporaryDirectory(agentDir);
	}
});

test("publishes one fixed result and confirms it only after complete readback", async () => {
	const fixture = await seedLinkedFixture();
	const secondPublisher = new MlflowResultPublisher(fixture.agentDir);
	try {
		const projection = projectMlflowResult(fixture.localRun, remoteRunId);
		assert.equal(projection.payload.params.length, 8);
		assert.deepEqual(await fixture.publisher.publish(publicationInput(fixture)), {
			kind: "confirmed",
			evaluationId: fixture.evaluationId,
			remoteRunId,
			payloadHash: projection.payloadHash,
		});
		assert.equal(fixture.state.logBatches.length, 1);
		assert.deepEqual(fixture.state.logBatches[0], {
			runId: remoteRunId,
			metrics: projection.payload.metrics,
			params: projection.payload.params,
		});
		const stored = await new MlflowResultStore(fixture.agentDir).read(fixture.evaluationId);
		assert.equal(stored.kind, "confirmed");
		if (stored.kind === "confirmed") assert.deepEqual(stored.projection, projection);
		assert.equal(routeRequests(fixture, "POST", "/api/2.0/mlflow/experiments/create").length, 0);
		assert.equal(routeRequests(fixture, "POST", "/api/2.0/mlflow/runs/create").length, 0);
		assert.equal(routeRequests(fixture, "POST", "/api/2.0/mlflow/runs/log-batch").length, 1);
		assert.equal(routeRequests(fixture, "GET", "/api/2.0/mlflow/metrics/get-history").length, 4);

		const runReadsBeforeReconcile = routeRequests(fixture, "GET", "/api/2.0/mlflow/runs/get").length;
		assert.deepEqual(await secondPublisher.reconcile(publicationInput(fixture)), {
			kind: "confirmed",
			evaluationId: fixture.evaluationId,
			remoteRunId,
			payloadHash: projection.payloadHash,
		});
		assert.equal(routeRequests(fixture, "GET", "/api/2.0/mlflow/runs/get").length, runReadsBeforeReconcile + 2);
		assert.equal(routeRequests(fixture, "GET", "/api/2.0/mlflow/metrics/get-history").length, 6);
		assert.equal(routeRequests(fixture, "POST", "/api/2.0/mlflow/runs/log-batch").length, 1);
	} finally {
		await secondPublisher.settle();
		await closeFixture(fixture);
	}
});

test("reconcile never claims or writes when the result is missing", async () => {
	const fixture = await seedLinkedFixture();
	try {
		assert.deepEqual(await fixture.publisher.reconcile(publicationInput(fixture)), {
			kind: "awaiting_explicit_publish",
			evaluationId: fixture.evaluationId,
		});
		assert.equal((await new MlflowResultStore(fixture.agentDir).read(fixture.evaluationId)).kind, "missing");
		assert.equal(routeRequests(fixture, "POST", "/api/2.0/mlflow/runs/log-batch").length, 0);
		assert.equal(routeRequests(fixture, "GET", "/api/2.0/mlflow/metrics/get-history").length, 0);
		assert.equal(
			await pathExists(join(fixture.agentDir, "ml", "evaluation", "mlflow-result-publications", "operations")),
			false,
		);
	} finally {
		await closeFixture(fixture);
	}
});

test("rejects invalid input and requests after settle with safe statuses", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "mlflow-result-publication-"));
	const faux = await startFauxServer({
		experiment: null,
		run: null,
		history: new Map(),
		historyPages: new Map(),
		logBatches: [],
		logMode: "ack",
	});
	const publisher = new MlflowResultPublisher(agentDir);
	const signal = new AbortController().signal;
	try {
		await assert.rejects(
			publisher.publish({ evaluationId: "invalid-id", baseUrl: faux.url, signal }),
			(error: unknown) => error instanceof MlflowResultPublicationError && error.status === 400,
		);
		await assert.rejects(
			publisher.reconcile({
				evaluationId: "11111111-1111-4111-8111-111111111111",
				baseUrl: "not-a-url",
				signal,
			}),
			(error: unknown) => error instanceof MlflowResultPublicationError && error.status === 400,
		);
		assert.deepEqual(faux.requests, []);
		await publisher.settle();
		await assert.rejects(
			publisher.publish({ evaluationId: "11111111-1111-4111-8111-111111111111", baseUrl: faux.url, signal }),
			(error: unknown) =>
				error instanceof MlflowResultPublicationError &&
				error.status === 503 &&
				error.message === "MLflow result publication service is closing",
		);
		await assert.rejects(
			publisher.publish({ evaluationId: "invalid-id", baseUrl: faux.url, signal }),
			(error: unknown) => error instanceof MlflowResultPublicationError && error.status === 503,
		);
		assert.deepEqual(faux.requests, []);
	} finally {
		await publisher.settle();
		await faux.close();
		await removeTemporaryDirectory(agentDir);
	}
});

test("preserves B's explicit preparation stage and rejects an origin binding mismatch", async () => {
	for (const stage of ["experiment", "run"] as const) {
		const agentDir = await mkdtemp(join(tmpdir(), "mlflow-result-publication-"));
		const evaluationId = randomUUID();
		await seedEvaluation(agentDir, evaluationId);
		const state: FauxMlflowState = {
			experiment: null,
			run: null,
			history: new Map(),
			historyPages: new Map(),
			logBatches: [],
			logMode: "ack",
		};
		const faux = await startFauxServer(state);
		const publicationStore = new MlflowPublicationStore(agentDir);
		const { intent } = await publicationStore.createIntent(evaluationId, new URL(faux.url).origin);
		if (stage === "run") {
			await publicationStore.claimExperiment(evaluationId);
			await publicationStore.linkExperiment(evaluationId, experimentId);
			state.experiment = {
				experiment_id: experimentId,
				name: intent.experimentName,
				lifecycle_stage: "active",
				tags: [
					{ key: "personal_agent_e2_kind", value: "classification_evaluation" },
					{ key: "personal_agent_schema_version", value: "1" },
				],
			};
		}
		const publisher = new MlflowResultPublisher(agentDir);
		try {
			assert.deepEqual(
				await publisher.reconcile({ evaluationId, baseUrl: faux.url, signal: new AbortController().signal }),
				{ kind: "awaiting_explicit_prepare", evaluationId, stage },
			);
			assert.equal(
				faux.requests.filter(
					(request) =>
						request.method === "POST" &&
						new URL(request.path, faux.url).pathname === "/api/2.0/mlflow/experiments/create",
				).length,
				0,
			);
			assert.equal(state.logBatches.length, 0);
		} finally {
			await publisher.settle();
			await faux.close();
			await removeTemporaryDirectory(agentDir);
		}
	}

	const fixture = await seedLinkedFixture();
	try {
		const requestCount = fixture.faux.requests.length;
		await assert.rejects(
			fixture.publisher.publish({
				evaluationId: fixture.evaluationId,
				baseUrl: "http://127.0.0.1:1",
				signal: new AbortController().signal,
			}),
			(error: unknown) => error instanceof MlflowResultPublicationError && error.status === 409,
		);
		assert.equal(fixture.faux.requests.length, requestCount);
	} finally {
		await closeFixture(fixture);
	}
});

test("does not replace an A binding exception with an awaiting result", async () => {
	const fixture = await seedLinkedFixture();
	const originalReadRun = MlflowPublicationStore.prototype.readRun;
	const descriptor = Object.getOwnPropertyDescriptor(MlflowPublicationStore.prototype, "readRun");
	let readCount = 0;
	Object.defineProperty(MlflowPublicationStore.prototype, "readRun", {
		configurable: true,
		writable: true,
		value: async function (this: MlflowPublicationStore, evaluationId: string) {
			readCount++;
			if (readCount === 2) return { kind: "missing" };
			return originalReadRun.call(this, evaluationId);
		},
	});
	try {
		await assert.rejects(
			fixture.publisher.publish(publicationInput(fixture)),
			(error: unknown) => error instanceof MlflowResultPublicationError && error.status === 409,
		);
		assert.equal(readCount, 2);
		assert.equal(fixture.state.logBatches.length, 0);
	} finally {
		if (descriptor) Object.defineProperty(MlflowPublicationStore.prototype, "readRun", descriptor);
		else Object.defineProperty(MlflowPublicationStore.prototype, "readRun", { value: originalReadRun });
		await closeFixture(fixture);
	}
});

test("refuses existing C params and any preexisting history before claiming", async () => {
	for (const conflict of ["param", "history"] as const) {
		const fixture = await seedLinkedFixture();
		try {
			const projection = projectMlflowResult(fixture.localRun, remoteRunId);
			if (conflict === "param") {
				assert.ok(fixture.state.run);
				const expected = projection.payload.params[0];
				assert.ok(expected);
				fixture.state.run.data.params.push({ key: expected.key, value: "different" });
			} else {
				const expected = projection.payload.metrics[0];
				assert.ok(expected);
				fixture.state.history.set(expected.key, [expected]);
			}
			assert.deepEqual(await fixture.publisher.publish(publicationInput(fixture)), {
				kind: "outcome_unknown",
				evaluationId: fixture.evaluationId,
				stage: "verification",
				reason: "result_conflict",
			});
			assert.equal((await new MlflowResultStore(fixture.agentDir).read(fixture.evaluationId)).kind, "missing");
			assert.equal(fixture.state.logBatches.length, 0);
		} finally {
			await closeFixture(fixture);
		}
	}
});

test("reads empty pages through tokens and accepts one exact tuple on the next page", async () => {
	const fixture = await seedLinkedFixture();
	try {
		const projection = projectMlflowResult(fixture.localRun, remoteRunId);
		const pages = new Map<string, FauxHistoryPage[]>();
		for (const metric of projection.payload.metrics) {
			pages.set(metric.key, [
				{ requestToken: null, metrics: [], nextPageToken: "next" },
				{ requestToken: "next", metrics: [metric], nextPageToken: null },
			]);
		}
		fixture.state.historyPagesAfterLog = pages;
		assert.equal((await fixture.publisher.publish(publicationInput(fixture))).kind, "confirmed");
		assert.equal(routeRequests(fixture, "GET", "/api/2.0/mlflow/metrics/get-history").length, 6);
	} finally {
		await closeFixture(fixture);
	}
});

test("classifies duplicate, extra, missing, looping, overlong, and malformed-size histories", async () => {
	for (const scenario of ["duplicate", "extra", "missing", "token_loop", "fifth_page_token", "101_wire"] as const) {
		const fixture = await seedLinkedFixture();
		try {
			const projection = projectMlflowResult(fixture.localRun, remoteRunId);
			const expected = projection.payload.metrics[0];
			assert.ok(expected);
			let pages: FauxHistoryPage[];
			switch (scenario) {
				case "duplicate":
					pages = [{ requestToken: null, metrics: [expected, expected], nextPageToken: null }];
					break;
				case "extra":
					pages = [
						{
							requestToken: null,
							metrics: [expected, { ...expected, value: expected.value + 0.01 }],
							nextPageToken: null,
						},
					];
					break;
				case "missing":
					pages = [{ requestToken: null, metrics: [], nextPageToken: null }];
					break;
				case "token_loop":
					pages = [
						{ requestToken: null, metrics: [], nextPageToken: "repeat" },
						{ requestToken: "repeat", metrics: [], nextPageToken: "repeat" },
					];
					break;
				case "fifth_page_token":
					pages = Array.from({ length: 5 }, (_, index) => ({
						requestToken: index === 0 ? null : `page-${index}`,
						metrics: [],
						nextPageToken: `page-${index + 1}`,
					}));
					break;
				case "101_wire":
					pages = [
						{ requestToken: null, metrics: Array.from({ length: 101 }, () => expected), nextPageToken: null },
					];
					break;
			}
			fixture.state.historyPagesAfterLog = new Map([[expected.key, pages]]);
			const expectedReason =
				scenario === "duplicate" || scenario === "extra" || scenario === "missing"
					? "result_conflict"
					: "incomplete_history";
			assert.deepEqual(await fixture.publisher.publish(publicationInput(fixture)), {
				kind: "outcome_unknown",
				evaluationId: fixture.evaluationId,
				stage: "verification",
				reason: expectedReason,
			});
			assert.equal(
				(await new MlflowResultStore(fixture.agentDir).read(fixture.evaluationId)).kind,
				"outcome_unknown",
			);
			assert.equal(fixture.state.logBatches.length, 1);
			assert.ok(fixture.state.run);
			const latest = fixture.state.run.data.metrics.find((metric) => metric.key === expected.key);
			assert.deepEqual(latest, expected);
		} finally {
			await closeFixture(fixture);
		}
	}
});

test("requires every C parameter to match after an acknowledged write", async () => {
	for (const omission of [false, true]) {
		const fixture = await seedLinkedFixture();
		try {
			const projection = projectMlflowResult(fixture.localRun, remoteRunId);
			const first = projection.payload.params[0];
			assert.ok(first);
			fixture.state.paramsAfterLog = omission
				? projection.payload.params.slice(1)
				: [{ key: first.key, value: "different" }, ...projection.payload.params.slice(1)];
			assert.deepEqual(await fixture.publisher.publish(publicationInput(fixture)), {
				kind: "outcome_unknown",
				evaluationId: fixture.evaluationId,
				stage: "verification",
				reason: "result_conflict",
			});
			assert.equal(
				(await new MlflowResultStore(fixture.agentDir).read(fixture.evaluationId)).kind,
				"outcome_unknown",
			);
			assert.equal(fixture.state.logBatches.length, 1);
		} finally {
			await closeFixture(fixture);
		}
	}
});

test("checks remote run identity again after B reconciliation", async () => {
	const fixture = await seedLinkedFixture();
	try {
		let runReads = 0;
		fixture.state.beforeRunReply = async () => {
			runReads++;
			if (runReads === 2 && fixture.state.run) fixture.state.run.info.run_name = "different-run";
		};
		assert.deepEqual(await fixture.publisher.publish(publicationInput(fixture)), {
			kind: "outcome_unknown",
			evaluationId: fixture.evaluationId,
			stage: "verification",
			reason: "identity_conflict",
		});
		assert.equal((await new MlflowResultStore(fixture.agentDir).read(fixture.evaluationId)).kind, "missing");
		assert.equal(fixture.state.logBatches.length, 0);
	} finally {
		await closeFixture(fixture);
	}
});

test("checks every bound run marker and lifecycle field on the fresh C3 read", async () => {
	for (const mutation of [
		"kind",
		"schema",
		"hash",
		"evaluation",
		"name",
		"start",
		"parent",
		"lifecycle",
		"status",
		"end_time",
		"run_id",
	] as const) {
		const fixture = await seedLinkedFixture();
		try {
			let runReads = 0;
			fixture.state.beforeRunReply = async () => {
				runReads++;
				if (runReads !== 2 || !fixture.state.run) return;
				const run = fixture.state.run;
				switch (mutation) {
					case "kind":
						run.data.tags.find((tag) => tag.key === "personal_agent_e2_kind")!.value = "other";
						break;
					case "schema":
						run.data.tags.find((tag) => tag.key === "personal_agent_schema_version")!.value = "2";
						break;
					case "hash":
						run.data.tags.find((tag) => tag.key === "personal_agent_run_content_hash")!.value = "c".repeat(64);
						break;
					case "evaluation":
						run.data.tags.find((tag) => tag.key === "personal_agent_eval_id")!.value = randomUUID();
						break;
					case "name":
						run.info.run_name = "different-run";
						break;
					case "start":
						run.info.start_time++;
						break;
					case "parent":
						run.info.experiment_id = "different_experiment";
						break;
					case "lifecycle":
						run.info.lifecycle_stage = "deleted";
						break;
					case "status":
						run.info.status = "FINISHED";
						break;
					case "end_time":
						run.info.end_time = 123;
						break;
					case "run_id":
						run.info.run_id = "other_run";
						break;
				}
			};
			const expectedReason =
				mutation === "lifecycle" || mutation === "status" || mutation === "end_time"
					? "inactive"
					: mutation === "run_id"
						? "remote_unavailable"
						: "identity_conflict";
			assert.deepEqual(await fixture.publisher.publish(publicationInput(fixture)), {
				kind: "outcome_unknown",
				evaluationId: fixture.evaluationId,
				stage: "verification",
				reason: expectedReason,
			});
			assert.equal((await new MlflowResultStore(fixture.agentDir).read(fixture.evaluationId)).kind, "missing");
			assert.equal(fixture.state.logBatches.length, 0);
		} finally {
			await closeFixture(fixture);
		}
	}
});

test("allows an existing active terminal run during read-only recovery", async () => {
	const fixture = await seedLinkedFixture();
	const secondPublisher = new MlflowResultPublisher(fixture.agentDir);
	try {
		fixture.state.logMode = "bad_ack";
		assert.equal((await fixture.publisher.publish(publicationInput(fixture))).kind, "outcome_unknown");
		assert.ok(fixture.state.run);
		fixture.state.run.info.status = "FINISHED";
		fixture.state.run.info.end_time = 123;
		assert.equal((await secondPublisher.reconcile(publicationInput(fixture))).kind, "confirmed");
		assert.equal(fixture.state.logBatches.length, 1);
		assert.equal(routeRequests(fixture, "POST", "/api/2.0/mlflow/runs/update").length, 0);
	} finally {
		await secondPublisher.settle();
		await closeFixture(fixture);
	}
});

test("requires a running remote run before creating the permanent claim", async () => {
	const fixture = await seedLinkedFixture();
	try {
		let runReads = 0;
		fixture.state.beforeRunReply = async () => {
			runReads++;
			if (runReads === 2 && fixture.state.run) fixture.state.run.info.status = "FINISHED";
		};
		assert.deepEqual(await fixture.publisher.publish(publicationInput(fixture)), {
			kind: "outcome_unknown",
			evaluationId: fixture.evaluationId,
			stage: "verification",
			reason: "inactive",
		});
		assert.equal((await new MlflowResultStore(fixture.agentDir).read(fixture.evaluationId)).kind, "missing");
		assert.equal(fixture.state.logBatches.length, 0);
	} finally {
		await closeFixture(fixture);
	}
});

test("maps only the exact missing-run wire response to remote_missing", async () => {
	for (const [errorCode, expectedReason] of [
		["RESOURCE_DOES_NOT_EXIST", "remote_missing"],
		["OTHER_NOT_FOUND", "remote_unavailable"],
	] as const) {
		const fixture = await seedLinkedFixture();
		try {
			let runReads = 0;
			fixture.state.missingRunErrorCode = errorCode;
			fixture.state.beforeRunReply = async () => {
				runReads++;
				if (runReads === 2) fixture.state.run = null;
			};
			assert.deepEqual(await fixture.publisher.publish(publicationInput(fixture)), {
				kind: "outcome_unknown",
				evaluationId: fixture.evaluationId,
				stage: "verification",
				reason: expectedReason,
			});
			assert.equal(fixture.state.logBatches.length, 0);
		} finally {
			await closeFixture(fixture);
		}
	}
});

test("preserves a B preparation unknown reason without advancing to result publication", async () => {
	const fixture = await seedLinkedFixture();
	try {
		fixture.state.run = null;
		assert.deepEqual(await fixture.publisher.publish(publicationInput(fixture)), {
			kind: "outcome_unknown",
			evaluationId: fixture.evaluationId,
			stage: "preparation",
			reason: "remote_missing",
		});
		assert.equal(fixture.state.logBatches.length, 0);
		assert.equal(routeRequests(fixture, "GET", "/api/2.0/mlflow/metrics/get-history").length, 0);
	} finally {
		await closeFixture(fixture);
	}
});

test("returns caller cancellation before remote reads and after the fresh run await", async () => {
	const preaborted = await seedLinkedFixture();
	try {
		const controller = new AbortController();
		controller.abort();
		assert.deepEqual(await preaborted.publisher.publish(publicationInput(preaborted, controller.signal)), {
			kind: "cancelled",
			evaluationId: preaborted.evaluationId,
		});
		assert.deepEqual(preaborted.faux.requests, []);
	} finally {
		await closeFixture(preaborted);
	}

	for (const gatedRead of [1, 2]) {
		const fixture = await seedLinkedFixture();
		const entered = gate();
		const release = gate();
		const controller = new AbortController();
		let reads = 0;
		fixture.state.beforeRunReply = async () => {
			reads++;
			if (reads === gatedRead) {
				entered.release();
				await release.promise;
			}
		};
		try {
			const originalPromise = fixture.publisher.publish(publicationInput(fixture, controller.signal));
			const observed = originalPromise.then((result) => result);
			await entered.promise;
			controller.abort();
			release.release();
			const result = await originalPromise;
			assert.deepEqual(result, { kind: "cancelled", evaluationId: fixture.evaluationId });
			assert.deepEqual(await observed, result);
			assert.equal(fixture.state.logBatches.length, 0);
		} finally {
			release.release();
			await closeFixture(fixture);
		}
	}
});

test("observes caller cancellation after the fresh GetRun value returns", async () => {
	const fixture = await seedLinkedFixture();
	const controller = new AbortController();
	const originalGetRun = MlflowTrackingClient.prototype.getRun;
	const descriptor = Object.getOwnPropertyDescriptor(MlflowTrackingClient.prototype, "getRun");
	let reads = 0;
	// Timing injection: return the real GetRun value before cancelling its parent await.
	Object.defineProperty(MlflowTrackingClient.prototype, "getRun", {
		configurable: true,
		writable: true,
		value: async function (this: MlflowTrackingClient, runId: string) {
			const run = await originalGetRun.call(this, runId);
			reads++;
			if (reads === 2) queueMicrotask(() => queueMicrotask(() => controller.abort()));
			return run;
		},
	});
	try {
		const originalPromise = fixture.publisher.publish(publicationInput(fixture, controller.signal));
		const observed = originalPromise.then((result) => result);
		assert.deepEqual(await originalPromise, { kind: "cancelled", evaluationId: fixture.evaluationId });
		assert.deepEqual(await observed, { kind: "cancelled", evaluationId: fixture.evaluationId });
		assert.equal(reads, 2);
		assert.equal(fixture.state.logBatches.length, 0);
	} finally {
		if (descriptor) Object.defineProperty(MlflowTrackingClient.prototype, "getRun", descriptor);
		else Object.defineProperty(MlflowTrackingClient.prototype, "getRun", { value: originalGetRun });
		await closeFixture(fixture);
	}
});

test("observes caller cancellation after the first readback history page returns", async () => {
	const fixture = await seedLinkedFixture();
	const controller = new AbortController();
	const originalHistory = MlflowTrackingClient.prototype.getMetricHistoryPage;
	const descriptor = Object.getOwnPropertyDescriptor(MlflowTrackingClient.prototype, "getMetricHistoryPage");
	let reads = 0;
	// Timing injection: return real history pages before cancelling the parent history await.
	Object.defineProperty(MlflowTrackingClient.prototype, "getMetricHistoryPage", {
		configurable: true,
		writable: true,
		value: async function (this: MlflowTrackingClient, runId: string, metricKey: string, pageToken?: string) {
			const page = await originalHistory.call(this, runId, metricKey, pageToken);
			reads++;
			if (reads === 3) queueMicrotask(() => queueMicrotask(() => controller.abort()));
			return page;
		},
	});
	try {
		const originalPromise = fixture.publisher.publish(publicationInput(fixture, controller.signal));
		const observed = originalPromise.then((result) => result);
		assert.deepEqual(await originalPromise, { kind: "cancelled", evaluationId: fixture.evaluationId });
		assert.deepEqual(await observed, { kind: "cancelled", evaluationId: fixture.evaluationId });
		assert.equal(reads, 3);
		assert.equal((await new MlflowResultStore(fixture.agentDir).read(fixture.evaluationId)).kind, "outcome_unknown");
		assert.equal(fixture.state.logBatches.length, 1);
	} finally {
		if (descriptor) Object.defineProperty(MlflowTrackingClient.prototype, "getMetricHistoryPage", descriptor);
		else Object.defineProperty(MlflowTrackingClient.prototype, "getMetricHistoryPage", { value: originalHistory });
		await closeFixture(fixture);
	}
});

test("keeps the post-claim cancellation as a permanent claim without posting", async () => {
	const fixture = await seedLinkedFixture();
	const controller = new AbortController();
	const originalClaim = MlflowResultStore.prototype.claim;
	const descriptor = Object.getOwnPropertyDescriptor(MlflowResultStore.prototype, "claim");
	// Timing injection: persist a real claim, then cancel between the child and publishMissing continuations.
	Object.defineProperty(MlflowResultStore.prototype, "claim", {
		configurable: true,
		writable: true,
		value: async function (this: MlflowResultStore, evaluationId: string) {
			const claim = await originalClaim.call(this, evaluationId);
			queueMicrotask(() => queueMicrotask(() => controller.abort()));
			return claim;
		},
	});
	try {
		const originalPromise = fixture.publisher.publish(publicationInput(fixture, controller.signal));
		const observed = originalPromise.then((result) => result);
		const result = await originalPromise;
		assert.deepEqual(result, { kind: "cancelled", evaluationId: fixture.evaluationId });
		assert.deepEqual(await observed, result);
		assert.equal((await new MlflowResultStore(fixture.agentDir).read(fixture.evaluationId)).kind, "outcome_unknown");
		assert.equal(routeRequests(fixture, "POST", "/api/2.0/mlflow/runs/log-batch").length, 0);
	} finally {
		if (descriptor) Object.defineProperty(MlflowResultStore.prototype, "claim", descriptor);
		else delete (MlflowResultStore.prototype as Partial<MlflowResultStore>).claim;
		await closeFixture(fixture);
	}
});

test("caller cancellation after the C2 confirmation await is reported without erasing its receipt", async () => {
	const fixture = await seedLinkedFixture();
	const controller = new AbortController();
	const originalConfirm = MlflowResultStore.prototype.confirm;
	const descriptor = Object.getOwnPropertyDescriptor(MlflowResultStore.prototype, "confirm");
	// Timing injection: persist the real receipt, then cancel before confirm's parent continuation.
	Object.defineProperty(MlflowResultStore.prototype, "confirm", {
		configurable: true,
		writable: true,
		value: async function (this: MlflowResultStore, evaluationId: string) {
			const confirmed = await originalConfirm.call(this, evaluationId);
			queueMicrotask(() => queueMicrotask(() => controller.abort()));
			return confirmed;
		},
	});
	try {
		const originalPromise = fixture.publisher.publish(publicationInput(fixture, controller.signal));
		const observed = originalPromise.then((result) => result);
		assert.deepEqual(await originalPromise, { kind: "cancelled", evaluationId: fixture.evaluationId });
		assert.deepEqual(await observed, { kind: "cancelled", evaluationId: fixture.evaluationId });
		assert.equal((await new MlflowResultStore(fixture.agentDir).read(fixture.evaluationId)).kind, "confirmed");
		assert.equal(fixture.state.logBatches.length, 1);
	} finally {
		if (descriptor) Object.defineProperty(MlflowResultStore.prototype, "confirm", descriptor);
		else Object.defineProperty(MlflowResultStore.prototype, "confirm", { value: originalConfirm });
		await closeFixture(fixture);
	}
});

test("honors the publisher's total deadline while native request deadlines stay intact", async () => {
	const fixture = await seedLinkedFixture();
	const entered = gate();
	const release = gate();
	const deadlineControllers: AbortController[] = [];
	const timeoutValues: number[] = [];
	const originalTimeout = AbortSignal.timeout;
	const timeoutDescriptor = Object.getOwnPropertyDescriptor(AbortSignal, "timeout");
	let runReads = 0;
	fixture.state.beforeRunReply = async () => {
		runReads++;
		if (runReads === 2) {
			entered.release();
			await release.promise;
		}
	};
	Object.defineProperty(AbortSignal, "timeout", {
		configurable: true,
		writable: true,
		value: (milliseconds: number) => {
			timeoutValues.push(milliseconds);
			if (milliseconds === 30_000) {
				const deadline = new AbortController();
				deadlineControllers.push(deadline);
				return deadline.signal;
			}
			return originalTimeout.call(AbortSignal, milliseconds);
		},
	});
	try {
		const caller = new AbortController();
		const originalPromise = fixture.publisher.publish(publicationInput(fixture, caller.signal));
		const observed = originalPromise.then((result) => result);
		assert.equal(deadlineControllers.length, 1);
		await entered.promise;
		assert.ok(deadlineControllers.length >= 2);
		deadlineControllers[0]?.abort();
		release.release();
		const result = await originalPromise;
		assert.deepEqual(result, {
			kind: "outcome_unknown",
			evaluationId: fixture.evaluationId,
			stage: "verification",
			reason: "deadline",
		});
		assert.deepEqual(await observed, result);
		assert.equal(caller.signal.aborted, false);
		assert.ok(timeoutValues.includes(5_000));
		assert.equal(timeoutValues.filter((milliseconds) => milliseconds === 30_000).length, 2);
	} finally {
		release.release();
		if (timeoutDescriptor) Object.defineProperty(AbortSignal, "timeout", timeoutDescriptor);
		await closeFixture(fixture);
	}
});

test("gives caller cancellation priority when caller and total deadline expire together", async () => {
	const fixture = await seedLinkedFixture();
	const entered = gate();
	const release = gate();
	const deadlineControllers: AbortController[] = [];
	const originalTimeout = AbortSignal.timeout;
	const timeoutDescriptor = Object.getOwnPropertyDescriptor(AbortSignal, "timeout");
	fixture.state.beforeRunReply = async () => {
		entered.release();
		await release.promise;
	};
	Object.defineProperty(AbortSignal, "timeout", {
		configurable: true,
		writable: true,
		value: (milliseconds: number) => {
			if (milliseconds === 30_000) {
				const deadline = new AbortController();
				deadlineControllers.push(deadline);
				return deadline.signal;
			}
			return originalTimeout.call(AbortSignal, milliseconds);
		},
	});
	try {
		const caller = new AbortController();
		const originalPromise = fixture.publisher.publish(publicationInput(fixture, caller.signal));
		const observed = originalPromise.then((result) => result);
		assert.equal(deadlineControllers.length, 1);
		await entered.promise;
		deadlineControllers[0]?.abort();
		caller.abort();
		release.release();
		const result = await originalPromise;
		assert.deepEqual(result, { kind: "cancelled", evaluationId: fixture.evaluationId });
		assert.deepEqual(await observed, result);
		assert.equal(caller.signal.aborted, true);
	} finally {
		release.release();
		if (timeoutDescriptor) Object.defineProperty(AbortSignal, "timeout", timeoutDescriptor);
		await closeFixture(fixture);
	}
});

test("settle drains both accepted operations, rejects new work, and leaves no rejected promise", async () => {
	const fixture = await seedLinkedFixture();
	const firstEntered = gate();
	const firstRelease = gate();
	const secondEntered = gate();
	const secondRelease = gate();
	let reads = 0;
	fixture.state.beforeRunReply = async () => {
		reads++;
		if (reads === 1) {
			firstEntered.release();
			await firstRelease.promise;
		} else if (reads === 2) {
			secondEntered.release();
			await secondRelease.promise;
		}
	};
	try {
		const first = fixture.publisher.publish(publicationInput(fixture));
		const second = fixture.publisher.reconcile(publicationInput(fixture));
		const firstObserved = first.then((result) => result);
		const secondObserved = second.then((result) => result);
		await Promise.all([firstEntered.promise, secondEntered.promise]);
		let settled = false;
		const settling = fixture.publisher.settle().then(() => {
			settled = true;
		});
		await assert.rejects(
			fixture.publisher.publish(publicationInput(fixture)),
			(error: unknown) => error instanceof MlflowResultPublicationError && error.status === 503,
		);
		firstRelease.release();
		await Promise.race([firstObserved, secondObserved]);
		assert.equal(settled, false);
		secondRelease.release();
		const [firstResult, secondResult] = await Promise.all([first, second]);
		assert.equal(firstResult.kind, "confirmed");
		assert.ok(secondResult.kind === "confirmed" || secondResult.kind === "awaiting_explicit_publish");
		assert.deepEqual(await firstObserved, firstResult);
		assert.deepEqual(await secondObserved, secondResult);
		await settling;
		assert.equal(settled, true);
	} finally {
		firstRelease.release();
		secondRelease.release();
		await fixture.publisher.settle();
		await fixture.faux.close();
		await removeTemporaryDirectory(fixture.agentDir);
	}
});

test("same-tick publishes share one permanent claim and at most one LogBatch", async () => {
	const fixture = await seedLinkedFixture();
	const entered = gate();
	const release = gate();
	fixture.state.beforeLogReply = async () => {
		entered.release();
		await release.promise;
	};
	try {
		const first = fixture.publisher.publish(publicationInput(fixture));
		const second = fixture.publisher.publish(publicationInput(fixture));
		const firstObserved = first.then((result) => result);
		const secondObserved = second.then((result) => result);
		await entered.promise;
		await waitUntil(() => fixture.state.logBatches.length === 1);
		release.release();
		const [firstResult, secondResult] = await Promise.all([first, second]);
		assert.ok(
			firstResult.kind === "confirmed" ||
				(firstResult.kind === "outcome_unknown" && firstResult.reason === "result_conflict"),
		);
		assert.ok(
			secondResult.kind === "confirmed" ||
				(secondResult.kind === "outcome_unknown" && secondResult.reason === "result_conflict"),
		);
		assert.ok(firstResult.kind === "confirmed" || secondResult.kind === "confirmed");
		assert.deepEqual(await firstObserved, firstResult);
		assert.deepEqual(await secondObserved, secondResult);
		assert.equal(routeRequests(fixture, "POST", "/api/2.0/mlflow/runs/log-batch").length, 1);
		assert.equal((await new MlflowResultStore(fixture.agentDir).read(fixture.evaluationId)).kind, "confirmed");
	} finally {
		release.release();
		await closeFixture(fixture);
	}
});

test("does not retry a full bad acknowledgement; a new publisher verifies the existing claim", async () => {
	const fixture = await seedLinkedFixture();
	const secondPublisher = new MlflowResultPublisher(fixture.agentDir);
	try {
		fixture.state.logMode = "bad_ack";
		assert.deepEqual(await fixture.publisher.publish(publicationInput(fixture)), {
			kind: "outcome_unknown",
			evaluationId: fixture.evaluationId,
			stage: "write",
			reason: "write_unconfirmed",
		});
		assert.equal((await new MlflowResultStore(fixture.agentDir).read(fixture.evaluationId)).kind, "outcome_unknown");
		assert.equal(fixture.state.logBatches.length, 1);
		assert.deepEqual(await secondPublisher.publish(publicationInput(fixture)), {
			kind: "confirmed",
			evaluationId: fixture.evaluationId,
			remoteRunId,
			payloadHash: projectMlflowResult(fixture.localRun, remoteRunId).payloadHash,
		});
		assert.equal(fixture.state.logBatches.length, 1);
		assert.equal(routeRequests(fixture, "POST", "/api/2.0/mlflow/runs/log-batch").length, 1);
	} finally {
		await secondPublisher.settle();
		await closeFixture(fixture);
	}
});

test("keeps a partial 503 claim read-only and reports the incomplete result conflict", async () => {
	const fixture = await seedLinkedFixture();
	const secondPublisher = new MlflowResultPublisher(fixture.agentDir);
	try {
		fixture.state.logMode = "http_503_partial";
		assert.deepEqual(await fixture.publisher.publish(publicationInput(fixture)), {
			kind: "outcome_unknown",
			evaluationId: fixture.evaluationId,
			stage: "write",
			reason: "write_unconfirmed",
		});
		assert.equal((await new MlflowResultStore(fixture.agentDir).read(fixture.evaluationId)).kind, "outcome_unknown");
		assert.deepEqual(await secondPublisher.publish(publicationInput(fixture)), {
			kind: "outcome_unknown",
			evaluationId: fixture.evaluationId,
			stage: "verification",
			reason: "result_conflict",
		});
		assert.equal(fixture.state.logBatches.length, 1);
		assert.equal(routeRequests(fixture, "POST", "/api/2.0/mlflow/runs/log-batch").length, 1);
	} finally {
		await secondPublisher.settle();
		await closeFixture(fixture);
	}
});

test("a request timeout keeps the claim and does not resend an ambiguous full write", async () => {
	const fixture = await seedLinkedFixture();
	const secondPublisher = new MlflowResultPublisher(fixture.agentDir);
	const entered = gate();
	const release = gate();
	fixture.state.beforeLogReply = async () => {
		entered.release();
		await release.promise;
	};
	try {
		const publishing = fixture.publisher.publish(publicationInput(fixture));
		const observed = publishing.then((result) => result);
		await entered.promise;
		const result = await publishing;
		assert.deepEqual(result, {
			kind: "outcome_unknown",
			evaluationId: fixture.evaluationId,
			stage: "write",
			reason: "write_unconfirmed",
		});
		assert.deepEqual(await observed, result);
		release.release();
		assert.equal((await new MlflowResultStore(fixture.agentDir).read(fixture.evaluationId)).kind, "outcome_unknown");
		assert.equal((await secondPublisher.publish(publicationInput(fixture))).kind, "confirmed");
		assert.equal(fixture.state.logBatches.length, 1);
		assert.equal(routeRequests(fixture, "POST", "/api/2.0/mlflow/runs/log-batch").length, 1);
	} finally {
		release.release();
		await secondPublisher.settle();
		await closeFixture(fixture);
	}
});

test("failure injection with writeEffect none still preserves the one-time claim", async () => {
	const fixture = await seedLinkedFixture();
	const originalLogBatch = MlflowTrackingClient.prototype.logBatch;
	const descriptor = Object.getOwnPropertyDescriptor(MlflowTrackingClient.prototype, "logBatch");
	// This valid stored payload does not naturally produce writeEffect none through the real 0040 client.
	Object.defineProperty(MlflowTrackingClient.prototype, "logBatch", {
		configurable: true,
		writable: true,
		value: async () => {
			throw new MlflowTrackingError({ kind: "unavailable" }, "none");
		},
	});
	try {
		assert.deepEqual(await fixture.publisher.publish(publicationInput(fixture)), {
			kind: "outcome_unknown",
			evaluationId: fixture.evaluationId,
			stage: "write",
			reason: "write_unconfirmed",
		});
		assert.equal((await new MlflowResultStore(fixture.agentDir).read(fixture.evaluationId)).kind, "outcome_unknown");
		assert.equal(fixture.state.logBatches.length, 0);
		assert.equal(routeRequests(fixture, "POST", "/api/2.0/mlflow/runs/log-batch").length, 0);
	} finally {
		if (descriptor) Object.defineProperty(MlflowTrackingClient.prototype, "logBatch", descriptor);
		else Object.defineProperty(MlflowTrackingClient.prototype, "logBatch", { value: originalLogBatch });
		await closeFixture(fixture);
	}
});

test("captures both valid identifiers and the original signal synchronously", async () => {
	const fixture = await seedLinkedFixture();
	try {
		const originalSignal = new AbortController();
		const replacementSignal = new AbortController();
		replacementSignal.abort();
		const replacementEvaluationId = randomUUID();
		assert.notEqual(replacementEvaluationId, fixture.evaluationId);
		const input = publicationInput(fixture, originalSignal.signal);
		const publishing = fixture.publisher.publish(input);
		input.evaluationId = replacementEvaluationId;
		input.baseUrl = "http://127.0.0.1:1";
		input.signal = replacementSignal.signal;

		const result = await publishing;
		assert.equal(result.kind, "confirmed");
		if (result.kind === "confirmed") assert.equal(result.evaluationId, fixture.evaluationId);
		assert.equal(fixture.state.logBatches.length, 1);
		assert.equal(fixture.state.logBatches[0]?.runId, remoteRunId);
	} finally {
		await closeFixture(fixture);
	}
});
