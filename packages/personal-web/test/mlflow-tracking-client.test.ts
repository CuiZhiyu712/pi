// Verifies the bounded MLflow Tracking client against a local faux HTTP server.

import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { type TestContext, test } from "node:test";
import {
	type MlflowExperiment,
	MlflowTrackingClient,
	MlflowTrackingError,
	type MlflowTrackingFailure,
} from "../src/ml/evaluation/mlflow-tracking-client.ts";

interface FauxRequest {
	method: string;
	path: string;
	headers: IncomingHttpHeaders;
	body: unknown;
}

interface FauxServer {
	url: string;
	requests: FauxRequest[];
	close(): Promise<void>;
}

type FauxHandler = (request: FauxRequest, response: ServerResponse) => void | Promise<void>;

const experimentId = "exp-1";
const runId = "run-1";
const evaluationId = "5d6f4a10-2b7c-4e9a-8f01-23456789abcd";
const metric = { key: "accuracy", value: 0.75, timestamp: 0, step: 0 };
const experimentWire = {
	experiment_id: experimentId,
	name: "personal evaluation",
	lifecycle_stage: "active",
	tags: [{ key: "purpose", value: "evaluation" }],
	artifact_location: "private artifact location",
};
const runWire = {
	info: {
		run_id: runId,
		experiment_id: experimentId,
		status: "RUNNING",
		lifecycle_stage: "active",
		start_time: 0,
		end_time: 0,
	},
	data: {
		metrics: [{ key: metric.key, value: metric.value, timestamp: metric.timestamp }],
		params: [],
		tags: [{ key: "personal_agent_eval_id", value: evaluationId }],
		inputs: [{ private: "must not be projected" }],
	},
	artifact_uri: "private artifact uri",
};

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
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return {
		url: `http://127.0.0.1:${address.port}`,
		requests,
		close: async () => {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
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

function isFauxRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireFauxRecord(value: unknown): Record<string, unknown> {
	if (!isFauxRecord(value)) {
		throw new Error("Expected a JSON object from the faux HTTP request");
	}
	return value;
}

function requireFauxArray(value: unknown): unknown[] {
	if (!Array.isArray(value)) throw new Error("Expected a JSON array from the faux HTTP request");
	return value;
}

async function assertFailure(
	promise: Promise<unknown>,
	failure: MlflowTrackingFailure,
	writeEffect: "none" | "unknown",
): Promise<void> {
	await assert.rejects(promise, (error: unknown) => {
		assert.ok(error instanceof MlflowTrackingError);
		assert.deepEqual(error.failure, failure);
		assert.equal(error.writeEffect, writeEffect);
		assert.equal(error.message, expectedFailureMessage(failure));
		return true;
	});
}

function expectedFailureMessage(failure: MlflowTrackingFailure): string {
	switch (failure.kind) {
		case "invalid_input":
			return "Invalid MLflow Tracking input";
		case "aborted":
			return "MLflow Tracking request aborted";
		case "timeout":
			return "MLflow Tracking request timed out";
		case "unavailable":
			return "MLflow Tracking is unavailable";
		case "invalid_response":
			return "Invalid MLflow Tracking response";
		case "response_limit":
			return "MLflow Tracking response exceeds size limit";
		case "http":
			return "MLflow Tracking HTTP request failed";
	}
}

interface FetchBodyObservation {
	responseReturned: Promise<void>;
	firstChunkDelivered: Promise<void>;
}

function observeFetchBody(context: TestContext): FetchBodyObservation {
	const responseReturned = Promise.withResolvers<void>();
	const firstChunkDelivered = Promise.withResolvers<void>();
	const nativeFetch = globalThis.fetch.bind(globalThis);
	context.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
		const response = await nativeFetch(input, init);
		responseReturned.resolve();
		if (response.body === null) throw new Error("Expected the faux HTTP response to have a body");
		const sourceReader = response.body.getReader();
		let deliveredFirstChunk = false;
		const observedBody = new ReadableStream<Uint8Array>(
			{
				async pull(controller) {
					try {
						const chunk = await sourceReader.read();
						if (chunk.done) {
							controller.close();
							sourceReader.releaseLock();
							return;
						}
						controller.enqueue(chunk.value);
						if (!deliveredFirstChunk) {
							deliveredFirstChunk = true;
							await Promise.resolve();
							firstChunkDelivered.resolve();
						}
					} catch (error: unknown) {
						try {
							sourceReader.releaseLock();
						} catch {
							// Preserve the source stream error if its reader is already released.
						}
						controller.error(error);
					}
				},
				async cancel(reason: unknown) {
					try {
						await sourceReader.cancel(reason);
					} finally {
						try {
							sourceReader.releaseLock();
						} catch {
							// The source reader may already be released after cancellation.
						}
					}
				},
			},
			{ highWaterMark: 0 },
		);
		return new Response(observedBody, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		});
	});
	return {
		responseReturned: responseReturned.promise,
		firstChunkDelivered: firstChunkDelivered.promise,
	};
}

test("gets an experiment by its exact name over the fixed Tracking route", async () => {
	const server = await startFauxServer((_request, response) => {
		response.writeHead(200, { "content-type": "application/json; charset=utf-8" }).end(
			JSON.stringify({
				experiment: {
					experiment_id: "exp-1",
					name: "personal evaluation",
					lifecycle_stage: "active",
					tags: [],
				},
			}),
		);
	});
	const client = new MlflowTrackingClient(server.url, new AbortController().signal);
	try {
		assert.deepEqual(await client.getExperimentByName("personal evaluation"), {
			experimentId: "exp-1",
			name: "personal evaluation",
			lifecycleStage: "active",
			tags: [],
		});
		assert.equal(server.requests.length, 1);
		assert.equal(server.requests[0].method, "GET");
		const requestUrl = new URL(server.requests[0].path, server.url);
		assert.equal(requestUrl.pathname, "/api/2.0/mlflow/experiments/get-by-name");
		assert.equal(requestUrl.searchParams.get("experiment_name"), "personal evaluation");
	} finally {
		await server.close();
	}
});

test("uses the nine fixed routes and projects only the Tracking DTO fields", async () => {
	const requests: Array<[string, string]> = [];
	const server = await startFauxServer((request, response) => {
		const parsed = new URL(request.path, "http://local");
		requests.push([request.method, parsed.pathname]);
		if (parsed.pathname === "/api/2.0/mlflow/experiments/get-by-name") {
			response
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify({ experiment: experimentWire }));
		} else if (parsed.pathname === "/api/2.0/mlflow/experiments/create") {
			response
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify({ experiment_id: experimentId }));
		} else if (parsed.pathname === "/api/2.0/mlflow/experiments/get") {
			response
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify({ experiment: experimentWire }));
		} else if (parsed.pathname === "/api/2.0/mlflow/runs/create" || parsed.pathname === "/api/2.0/mlflow/runs/get") {
			response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ run: runWire }));
		} else if (parsed.pathname === "/api/2.0/mlflow/runs/search") {
			response
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify({ runs: [runWire], next_page_token: "next-page" }));
		} else if (parsed.pathname === "/api/2.0/mlflow/runs/log-batch") {
			response.writeHead(200, { "content-type": "application/json" }).end("{}");
		} else if (parsed.pathname === "/api/2.0/mlflow/metrics/get-history") {
			response
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify({ metrics: [metric, metric], next_page_token: "history-next" }));
		} else if (parsed.pathname === "/api/2.0/mlflow/runs/update") {
			response
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify({ run_info: { ...runWire.info, status: "FINISHED", end_time: 9 } }));
		} else {
			response.writeHead(404).end();
		}
	});
	const client = new MlflowTrackingClient(server.url, new AbortController().signal);
	const metricWithPrivateField = Object.assign({ ...metric }, { privateNote: "do not send" });
	const tagWithPrivateField = Object.assign({ key: "team", value: "research" }, { privateNote: "do not send" });
	try {
		assert.deepEqual(await client.getExperimentByName("personal evaluation"), {
			experimentId,
			name: "personal evaluation",
			lifecycleStage: "active",
			tags: [{ key: "purpose", value: "evaluation" }],
		});
		assert.equal(
			await client.createExperiment("personal evaluation", [{ key: "purpose", value: "evaluation" }]),
			experimentId,
		);
		assert.deepEqual(await client.getExperiment(experimentId), {
			experimentId,
			name: "personal evaluation",
			lifecycleStage: "active",
			tags: [{ key: "purpose", value: "evaluation" }],
		});
		assert.deepEqual(
			await client.createRun({
				experimentId,
				evaluationId,
				runName: "run one",
				startTime: 0,
				tags: [tagWithPrivateField],
			}),
			{
				info: {
					runId,
					experimentId,
					status: "RUNNING",
					lifecycleStage: "active",
					startTime: 0,
					endTime: null,
					runName: null,
				},
				metrics: [{ ...metric, step: 0 }],
				params: [],
				tags: [{ key: "personal_agent_eval_id", value: evaluationId }],
			},
		);
		assert.deepEqual(await client.getRun(runId), {
			info: {
				runId,
				experimentId,
				status: "RUNNING",
				lifecycleStage: "active",
				startTime: 0,
				endTime: null,
				runName: null,
			},
			metrics: [{ ...metric, step: 0 }],
			params: [],
			tags: [{ key: "personal_agent_eval_id", value: evaluationId }],
		});
		assert.deepEqual(await client.searchRunsPage(experimentId, evaluationId, "page one"), {
			runs: [
				{
					info: {
						runId,
						experimentId,
						status: "RUNNING",
						lifecycleStage: "active",
						startTime: 0,
						endTime: null,
						runName: null,
					},
					metrics: [{ ...metric, step: 0 }],
					params: [],
					tags: [{ key: "personal_agent_eval_id", value: evaluationId }],
				},
			],
			nextPageToken: "next-page",
		});
		await client.logBatch({ runId, metrics: [metricWithPrivateField], params: [], tags: [] });
		assert.deepEqual(await client.getMetricHistoryPage(runId, "accuracy", "history token"), {
			metrics: [
				{ ...metric, step: 0 },
				{ ...metric, step: 0 },
			],
			nextPageToken: "history-next",
		});
		assert.deepEqual(await client.updateRun({ runId, status: "FINISHED", endTime: 9 }), {
			runId,
			experimentId,
			status: "FINISHED",
			lifecycleStage: "active",
			startTime: 0,
			endTime: 9,
			runName: null,
		});
		assert.deepEqual(requests, [
			["GET", "/api/2.0/mlflow/experiments/get-by-name"],
			["POST", "/api/2.0/mlflow/experiments/create"],
			["GET", "/api/2.0/mlflow/experiments/get"],
			["POST", "/api/2.0/mlflow/runs/create"],
			["GET", "/api/2.0/mlflow/runs/get"],
			["POST", "/api/2.0/mlflow/runs/search"],
			["POST", "/api/2.0/mlflow/runs/log-batch"],
			["GET", "/api/2.0/mlflow/metrics/get-history"],
			["POST", "/api/2.0/mlflow/runs/update"],
		]);
		const searchBody = server.requests[5].body;
		assert.deepEqual(searchBody, {
			experiment_ids: [experimentId],
			filter: `tags.personal_agent_eval_id = '${evaluationId}'`,
			run_view_type: "ALL",
			max_results: 100,
			order_by: ["attributes.start_time ASC", "attributes.run_id ASC"],
			page_token: "page one",
		});
		assert.deepEqual(server.requests[1].body, {
			name: "personal evaluation",
			tags: [{ key: "purpose", value: "evaluation" }],
		});
		assert.deepEqual(server.requests[3].body, {
			experiment_id: experimentId,
			run_name: "run one",
			start_time: 0,
			tags: [
				{ key: "team", value: "research" },
				{ key: "personal_agent_eval_id", value: evaluationId },
			],
		});
		assert.deepEqual(server.requests[6].body, {
			run_id: runId,
			metrics: [metric],
			params: [],
			tags: [],
		});
		assert.deepEqual(server.requests[8].body, { run_id: runId, status: "FINISHED", end_time: 9 });
		const historyQuery = new URL(server.requests[7].path, server.url).searchParams;
		assert.deepEqual(
			[...historyQuery.entries()],
			[
				["run_id", runId],
				["metric_key", "accuracy"],
				["max_results", "100"],
				["page_token", "history token"],
			],
		);
		for (const request of server.requests) {
			assert.equal(request.headers.accept, "application/json");
			assert.equal(request.headers.authorization, undefined);
			assert.equal(request.headers.cookie, undefined);
			assert.equal(request.headers["content-type"], request.method === "POST" ? "application/json" : undefined);
		}
	} finally {
		await server.close();
	}
});

test("accepts only raw loopback HTTP origins and legal nonzero ports", () => {
	const signal = new AbortController().signal;
	for (const url of [
		"http://127.0.0.1",
		"http://127.0.0.1:80/",
		"http://localhost:65535",
		"http://LOCALHOST:00080/",
	]) {
		assert.doesNotThrow(() => new MlflowTrackingClient(url, signal));
	}
	for (const url of [
		"http://127.0.0.1:0",
		"http://127.0.0.1:65536",
		"http://127.0.0.1:",
		"http://127.0.0.1/path",
		"http://127.0.0.1/./",
		"http://127.0.0.1//",
		"http://127.0.0.1?query=1",
		"http://127.0.0.1#fragment",
		"http://user@127.0.0.1",
		"http://127.0.0.1\\@example.invalid",
		"http://127.0.0.1%2f@example.invalid",
		"http://127.0.0.01",
		"http://127.1",
		"http://[::1]",
		"http://example.invalid",
		"https://localhost",
		" http://localhost",
		"http://localhost ",
	]) {
		assert.throws(() => new MlflowTrackingClient(url, signal), {
			name: "TypeError",
			message: "Invalid MLflow Tracking base URL",
		});
	}
});

test("rejects invalid typed input before a request with a stable failure", async () => {
	let received = 0;
	const server = await startFauxServer((_request, response) => {
		received++;
		response.writeHead(200, { "content-type": "application/json" }).end("{}");
	});
	const client = new MlflowTrackingClient(server.url, new AbortController().signal);
	const validRun = {
		runId,
		metrics: [metric],
		params: [],
		tags: [],
	};
	try {
		for (const name of ["", "\u0085", "\u001c", "\u001f", " \t\u00a0", "x".repeat(501), "\ud800"]) {
			await assertFailure(client.getExperimentByName(name), { kind: "invalid_input" }, "none");
		}
		await assertFailure(client.getExperiment("e".repeat(65)), { kind: "invalid_input" }, "none");
		await assertFailure(client.getRun("r".repeat(129)), { kind: "invalid_input" }, "none");
		await assertFailure(
			client.createExperiment(
				"run",
				Array.from({ length: 21 }, (_, index) => ({ key: `tag_${index}`, value: "" })),
			),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(
			client.createExperiment("run", [
				{ key: "same", value: "one" },
				{ key: "same", value: "two" },
			]),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(
			client.createExperiment("run", [{ key: "bad/key", value: "value" }]),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(
			client.createRun({
				experimentId,
				evaluationId: evaluationId.toUpperCase(),
				runName: "run",
				startTime: 0,
				tags: [],
			}),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(
			client.createRun({
				experimentId,
				evaluationId,
				runName: "run",
				startTime: 0,
				tags: [{ key: "personal_agent_eval_id", value: "replacement" }],
			}),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(
			client.createRun({
				experimentId,
				evaluationId,
				runName: "r".repeat(251),
				startTime: 0,
				tags: [],
			}),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(
			client.createRun({
				experimentId,
				evaluationId,
				runName: "run",
				startTime: Number.MAX_SAFE_INTEGER + 1,
				tags: [],
			}),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(
			client.createRun({
				experimentId,
				evaluationId,
				runName: "run",
				startTime: 0,
				tags: Array.from({ length: 20 }, (_, index) => ({ key: `tag_${index}`, value: "" })),
			}),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(client.searchRunsPage(experimentId, evaluationId, ""), { kind: "invalid_input" }, "none");
		await assertFailure(
			client.searchRunsPage(experimentId, evaluationId, "x".repeat(4097)),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(client.getMetricHistoryPage(runId, "bad/key"), { kind: "invalid_input" }, "none");
		await assertFailure(client.getMetricHistoryPage(runId, "accuracy", "\ud800"), { kind: "invalid_input" }, "none");
		await assertFailure(client.logBatch({ ...validRun, metrics: [] }), { kind: "invalid_input" }, "none");
		await assertFailure(
			client.logBatch({ ...validRun, metrics: [{ ...metric, value: Number.NaN }] }),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(
			client.logBatch({ ...validRun, metrics: [{ ...metric, value: Number.POSITIVE_INFINITY }] }),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(
			client.logBatch({ ...validRun, metrics: [{ ...metric, timestamp: Number.MAX_SAFE_INTEGER + 1 }] }),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(
			client.logBatch({ ...validRun, metrics: [{ ...metric, step: -1 }] }),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(
			client.logBatch({ ...validRun, metrics: [metric, metric] }),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(
			client.logBatch({ ...validRun, metrics: [{ ...metric, key: "m".repeat(251) }] }),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(
			client.logBatch({ ...validRun, params: [{ key: "p", value: "x".repeat(251) }] }),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(
			client.updateRun({ runId, status: "FINISHED", endTime: 0 }),
			{ kind: "invalid_input" },
			"none",
		);
		assert.equal(received, 0);
		assert.equal(server.requests.length, 0);
	} finally {
		await server.close();
	}
});

test("rejects line terminators in regex-constrained inputs before any request", async () => {
	const server = await startFauxServer((_request, response) => {
		response.writeHead(200, { "content-type": "application/json" }).end("{}");
	});
	const client = new MlflowTrackingClient(server.url, new AbortController().signal);
	try {
		for (const lineTerminator of ["\n", "\r", "\u2028", "\u2029"]) {
			await assertFailure(
				client.getExperiment(`${experimentId}${lineTerminator}`),
				{ kind: "invalid_input" },
				"none",
			);
			await assertFailure(client.getRun(`${runId}${lineTerminator}`), { kind: "invalid_input" }, "none");
			await assertFailure(
				client.getMetricHistoryPage(runId, `accuracy${lineTerminator}`),
				{ kind: "invalid_input" },
				"none",
			);
			await assertFailure(
				client.createExperiment("experiment", [{ key: `tag${lineTerminator}`, value: "" }]),
				{ kind: "invalid_input" },
				"none",
			);
			await assertFailure(
				client.createRun({
					experimentId,
					evaluationId: `${evaluationId}${lineTerminator}`,
					runName: "run",
					startTime: 0,
					tags: [],
				}),
				{ kind: "invalid_input" },
				"none",
			);
			await assertFailure(
				client.searchRunsPage(experimentId, `${evaluationId}${lineTerminator}`),
				{ kind: "invalid_input" },
				"none",
			);
			await assertFailure(
				client.logBatch({
					runId,
					metrics: [{ ...metric, key: `accuracy${lineTerminator}` }],
					params: [],
					tags: [],
				}),
				{ kind: "invalid_input" },
				"none",
			);
		}
		assert.equal(server.requests.length, 0);
	} finally {
		await server.close();
	}
});

test("preserves experiment names and accepts Python-strip edge cases correctly", async () => {
	const server = await startFauxServer((request, response) => {
		const name = new URL(request.path, "http://local").searchParams.get("experiment_name") ?? "";
		response
			.writeHead(200, { "content-type": "application/json" })
			.end(JSON.stringify({ experiment: { experiment_id: experimentId, name, lifecycle_stage: "active" } }));
	});
	const client = new MlflowTrackingClient(server.url, new AbortController().signal);
	try {
		for (const name of ["  team name  ", "\ufeff", "😀".repeat(500)]) {
			assert.equal((await client.getExperimentByName(name)).name, name);
		}
		const whitespaceCodePoints = [
			...Array.from({ length: 5 }, (_, index) => 0x0009 + index),
			...Array.from({ length: 5 }, (_, index) => 0x001c + index),
			0x0085,
			0x00a0,
			0x1680,
			...Array.from({ length: 11 }, (_, index) => 0x2000 + index),
			0x2028,
			0x2029,
			0x202f,
			0x205f,
			0x3000,
		];
		for (const codePoint of whitespaceCodePoints) {
			await assertFailure(
				client.getExperimentByName(String.fromCodePoint(codePoint)),
				{ kind: "invalid_input" },
				"none",
			);
		}
		await assertFailure(client.getExperimentByName("😀".repeat(501)), { kind: "invalid_input" }, "none");
		assert.equal(server.requests.length, 3);
		assert.equal(new URL(server.requests[0].path, server.url).searchParams.get("experiment_name"), "  team name  ");
		assert.equal(new URL(server.requests[1].path, server.url).searchParams.get("experiment_name"), "\ufeff");
	} finally {
		await server.close();
	}
});

test("rejects response identity, marker, status, and lifecycle mismatches", async () => {
	let reply: unknown = { run: runWire };
	const server = await startFauxServer((_request, response) => {
		response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
	});
	const client = new MlflowTrackingClient(server.url, new AbortController().signal);
	const createInput = {
		experimentId,
		evaluationId,
		runName: "run one",
		startTime: 0,
		tags: [],
	};
	try {
		reply = { experiment: { ...experimentWire, name: "different name" } };
		await assertFailure(client.getExperimentByName("personal evaluation"), { kind: "invalid_response" }, "none");
		reply = { experiment: { ...experimentWire, experiment_id: "other" } };
		await assertFailure(client.getExperiment(experimentId), { kind: "invalid_response" }, "none");
		reply = { run: { ...runWire, info: { ...runWire.info, run_id: "other" } } };
		await assertFailure(client.getRun(runId), { kind: "invalid_response" }, "none");
		for (const run of [
			{ ...runWire, info: { ...runWire.info, experiment_id: "other" } },
			{ ...runWire, data: { ...runWire.data, tags: [] } },
			{
				...runWire,
				data: { ...runWire.data, tags: [{ key: "personal_agent_eval_id", value: "other-id" }] },
			},
			{ ...runWire, info: { ...runWire.info, status: "FINISHED" } },
			{ ...runWire, info: { ...runWire.info, lifecycle_stage: "deleted" } },
		]) {
			reply = { run };
			await assertFailure(client.createRun(createInput), { kind: "invalid_response" }, "unknown");
		}
		reply = { run_info: { ...runWire.info, status: "FAILED" } };
		await assertFailure(
			client.updateRun({ runId, status: "FINISHED", endTime: 7 }),
			{ kind: "invalid_response" },
			"unknown",
		);
		assert.equal(server.requests.length, 9);
	} finally {
		await server.close();
	}
});

test("requires absolute ends for wire IDs and error codes", async () => {
	type ResponseMode = "experiment-id" | "run-id" | "error-code";
	let mode: ResponseMode = "experiment-id";
	let lineTerminator = "\n";
	const server = await startFauxServer((_request, response) => {
		if (mode === "experiment-id") {
			response
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify({ experiment_id: `${experimentId}${lineTerminator}` }));
		} else if (mode === "run-id") {
			response.writeHead(200, { "content-type": "application/json" }).end(
				JSON.stringify({
					run: {
						...runWire,
						info: { ...runWire.info, run_id: `${runId}${lineTerminator}` },
					},
				}),
			);
		} else {
			response
				.writeHead(503, { "content-type": "application/json" })
				.end(JSON.stringify({ error_code: `RESOURCE_ALREADY_EXISTS${lineTerminator}` }));
		}
	});
	const client = new MlflowTrackingClient(server.url, new AbortController().signal);
	try {
		for (const terminator of ["\n", "\r", "\u2028", "\u2029"]) {
			lineTerminator = terminator;
			mode = "experiment-id";
			await assertFailure(client.createExperiment("experiment", []), { kind: "invalid_response" }, "unknown");
			mode = "run-id";
			await assertFailure(
				client.createRun({ experimentId, evaluationId, runName: "run", startTime: 0, tags: [] }),
				{ kind: "invalid_response" },
				"unknown",
			);
			mode = "error-code";
			await assertFailure(client.getExperimentByName("experiment"), { kind: "http", status: 503 }, "none");
		}
		assert.equal(server.requests.length, 12);
	} finally {
		await server.close();
	}
});

test("applies proto defaults but rejects explicit null where a field is repeated or optional", async () => {
	let reply: unknown = {};
	const server = await startFauxServer((_request, response) => {
		response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
	});
	const client = new MlflowTrackingClient(server.url, new AbortController().signal);
	try {
		reply = {
			run: {
				info: {
					run_id: runId,
					experiment_id: experimentId,
					status: "RUNNING",
					lifecycle_stage: "active",
					start_time: 0,
				},
				artifact_uri: "private",
			},
		};
		assert.deepEqual(await client.getRun(runId), {
			info: {
				runId,
				experimentId,
				status: "RUNNING",
				lifecycleStage: "active",
				startTime: 0,
				endTime: null,
				runName: null,
			},
			metrics: [],
			params: [],
			tags: [],
		});
		reply = {
			run: {
				info: {
					run_id: runId,
					experiment_id: experimentId,
					status: "RUNNING",
					lifecycle_stage: "active",
					start_time: 0,
					run_name: "",
				},
				data: { metrics: [{ key: "zero", value: 0, timestamp: 0 }], params: [], tags: [] },
			},
		};
		const zeroRun = await client.getRun(runId);
		assert.equal(zeroRun.info.startTime, 0);
		assert.equal(zeroRun.info.endTime, null);
		assert.equal(zeroRun.info.runName, "");
		assert.deepEqual(zeroRun.metrics, [{ key: "zero", value: 0, timestamp: 0, step: 0 }]);
		reply = { experiment: { experiment_id: experimentId, name: "name", lifecycle_stage: "active" } };
		assert.deepEqual(await client.getExperiment(experimentId), {
			experimentId,
			name: "name",
			lifecycleStage: "active",
			tags: [],
		});
		reply = {
			run: {
				info: {
					run_id: runId,
					experiment_id: experimentId,
					status: "RUNNING",
					lifecycle_stage: "active",
					start_time: 0,
				},
				data: {},
			},
		};
		assert.deepEqual((await client.getRun(runId)).metrics, []);
		for (const run of [
			{
				info: {
					run_id: runId,
					experiment_id: experimentId,
					status: "RUNNING",
					lifecycle_stage: "active",
					start_time: 0,
				},
				data: null,
			},
			{
				info: {
					run_id: runId,
					experiment_id: experimentId,
					status: "RUNNING",
					lifecycle_stage: "active",
					start_time: 0,
				},
				data: { metrics: null },
			},
			{
				info: {
					run_id: runId,
					experiment_id: experimentId,
					status: "RUNNING",
					lifecycle_stage: "active",
					start_time: 0,
					run_name: null,
				},
			},
		]) {
			reply = { run };
			await assertFailure(client.getRun(runId), { kind: "invalid_response" }, "none");
		}
		reply = { experiment: { experiment_id: experimentId, name: "name", lifecycle_stage: "active", tags: null } };
		await assertFailure(client.getExperiment(experimentId), { kind: "invalid_response" }, "none");
		reply = { runs: null };
		await assertFailure(client.searchRunsPage(experimentId, evaluationId), { kind: "invalid_response" }, "none");
		assert.equal(server.requests.length, 9);
	} finally {
		await server.close();
	}
});

test("search and history stay on one page and preserve empty-page tokens and repeated history", async () => {
	let searchReply: unknown = { runs: [], next_page_token: "more-runs" };
	let historyReply: unknown = { metrics: [metric, metric], next_page_token: "more-history" };
	const server = await startFauxServer((request, response) => {
		const path = new URL(request.path, "http://local").pathname;
		const body = path.endsWith("/runs/search") ? searchReply : historyReply;
		response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
	});
	const client = new MlflowTrackingClient(server.url, new AbortController().signal);
	try {
		assert.deepEqual(await client.searchRunsPage(experimentId, evaluationId), {
			runs: [],
			nextPageToken: "more-runs",
		});
		assert.deepEqual(await client.getMetricHistoryPage(runId, "accuracy"), {
			metrics: [metric, metric],
			nextPageToken: "more-history",
		});
		assert.equal(server.requests.length, 2, "page tokens are returned without automatic pagination");
		historyReply = { metrics: [], next_page_token: "" };
		assert.deepEqual(await client.getMetricHistoryPage(runId, "accuracy"), { metrics: [], nextPageToken: null });
		assert.equal(server.requests.length, 3);
		const manyRuns = Array.from({ length: 100 }, (_, index) => ({
			...runWire,
			info: { ...runWire.info, run_id: `run-${index}` },
		}));
		searchReply = { runs: manyRuns, next_page_token: "page-2" };
		assert.equal((await client.searchRunsPage(experimentId, evaluationId)).runs.length, 100);
		searchReply = { runs: [...manyRuns, runWire] };
		await assertFailure(client.searchRunsPage(experimentId, evaluationId), { kind: "invalid_response" }, "none");
		searchReply = { runs: [runWire, runWire] };
		await assertFailure(client.searchRunsPage(experimentId, evaluationId), { kind: "invalid_response" }, "none");
		searchReply = { runs: [{ ...runWire, info: { ...runWire.info, experiment_id: "other" } }] };
		await assertFailure(client.searchRunsPage(experimentId, evaluationId), { kind: "invalid_response" }, "none");
		searchReply = {
			runs: [{ ...runWire, data: { ...runWire.data, tags: [{ key: "personal_agent_eval_id", value: "other" }] } }],
		};
		await assertFailure(client.searchRunsPage(experimentId, evaluationId), { kind: "invalid_response" }, "none");
		searchReply = {};
		assert.deepEqual(await client.searchRunsPage(experimentId, evaluationId), { runs: [], nextPageToken: null });
		historyReply = {};
		assert.deepEqual(await client.getMetricHistoryPage(runId, "accuracy"), { metrics: [], nextPageToken: null });
		historyReply = { metrics: [{ ...metric, key: "other" }] };
		await assertFailure(client.getMetricHistoryPage(runId, "accuracy"), { kind: "invalid_response" }, "none");
		assert.equal(server.requests.length, 11);
	} finally {
		await server.close();
	}
});

test("keeps known HTTP status ahead of unsafe or unreadable error bodies and never follows redirects", async () => {
	let mode:
		| "missing"
		| "duplicate"
		| "bad-code"
		| "non-json"
		| "bad-utf8"
		| "oversized-error"
		| "redirect"
		| "redirect-target" = "missing";
	let redirectHits = 0;
	const server = await startFauxServer((_request, response) => {
		switch (mode) {
			case "missing":
				response.writeHead(404, { "content-type": "application/json" }).end('{"message":"private not found"}');
				return;
			case "duplicate":
				response.writeHead(400, { "content-type": "application/json; charset=utf-8" });
				response.end('{"error_code":"RESOURCE_ALREADY_EXISTS","message":"private conflict"}');
				return;
			case "bad-code":
				response.writeHead(400, { "content-type": "application/json" }).end('{"error_code":"private_code"}');
				return;
			case "non-json":
				response.writeHead(503, { "content-type": "text/plain" }).end("private server body");
				return;
			case "bad-utf8":
				response.writeHead(503, { "content-type": "application/json" }).end(Buffer.from([0xff, 0xfe]));
				return;
			case "oversized-error":
				response.writeHead(503, { "content-type": "application/json" }).end(Buffer.alloc(64 * 1024 + 1, 32));
				return;
			case "redirect":
				response.writeHead(302, { location: "/redirect-target" }).end("private redirect body");
				return;
			case "redirect-target":
				redirectHits++;
				response
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ experiment: experimentWire }));
				return;
		}
	});
	const client = new MlflowTrackingClient(server.url, new AbortController().signal);
	try {
		await assertFailure(client.getExperimentByName("missing"), { kind: "http", status: 404 }, "none");
		mode = "duplicate";
		await assertFailure(
			client.createExperiment("duplicate", []),
			{ kind: "http", status: 400, errorCode: "RESOURCE_ALREADY_EXISTS" },
			"unknown",
		);
		mode = "bad-code";
		await assertFailure(client.getExperimentByName("bad-code"), { kind: "http", status: 400 }, "none");
		mode = "non-json";
		await assertFailure(client.getExperimentByName("503"), { kind: "http", status: 503 }, "none");
		mode = "bad-utf8";
		await assertFailure(client.getExperimentByName("bad-bytes"), { kind: "http", status: 503 }, "none");
		mode = "oversized-error";
		await assertFailure(client.getExperimentByName("large-error"), { kind: "http", status: 503 }, "none");
		mode = "redirect";
		await assertFailure(client.getExperimentByName("redirect"), { kind: "http", status: 302 }, "none");
		assert.equal(redirectHits, 0);
		assert.equal(server.requests.length, 7);
	} finally {
		await server.close();
	}
});

test("rejects invalid successful JSON, UTF-8, content types, and over-limit streams", async () => {
	type ResponseMode = "content-type" | "json" | "utf8" | "null" | "schema" | "oversized";
	let mode: ResponseMode = "content-type";
	const responseClosed = Promise.withResolvers<void>();
	let responseFinished = false;
	const server = await startFauxServer((_request, response) => {
		if (mode === "content-type") {
			response.writeHead(200, { "content-type": "text/plain" }).end(JSON.stringify({ experiment: experimentWire }));
		} else if (mode === "json") {
			response.writeHead(200, { "content-type": "application/json" }).end("private malformed JSON");
		} else if (mode === "utf8") {
			response.writeHead(200, { "content-type": "application/json" }).end(Buffer.from([0xc3, 0x28]));
		} else if (mode === "null") {
			response.writeHead(200, { "content-type": "application/json" }).end("null");
		} else if (mode === "schema") {
			response
				.writeHead(200, { "content-type": "application/json" })
				.end('{"experiment":{"experiment_id":"bad/id"}}');
		} else {
			response.on("close", responseClosed.resolve);
			response.on("finish", () => {
				responseFinished = true;
			});
			response.writeHead(200, { "content-type": "application/json" });
			response.write(Buffer.alloc(4 * 1024 * 1024 + 1, 32));
		}
	});
	const client = new MlflowTrackingClient(server.url, new AbortController().signal);
	try {
		const failureModes: ResponseMode[] = ["content-type", "json", "utf8", "null", "schema"];
		for (const failureMode of failureModes) {
			mode = failureMode;
			await assertFailure(client.getExperimentByName("response"), { kind: "invalid_response" }, "none");
		}
		mode = "oversized";
		await assertFailure(client.getExperimentByName("large"), { kind: "response_limit" }, "none");
		await responseClosed.promise;
		assert.equal(responseFinished, false, "the reader cancellation closes the unfinished response");
		assert.equal(server.requests.length, 6);
	} finally {
		await server.close();
	}
});

test("accepts only the exact empty JSON object as a LogBatch acknowledgement", async () => {
	let body = "{}";
	const server = await startFauxServer((_request, response) => {
		response.writeHead(200, { "content-type": "application/json" }).end(body);
	});
	const client = new MlflowTrackingClient(server.url, new AbortController().signal);
	const input = { runId, metrics: [metric], params: [], tags: [] };
	try {
		await client.logBatch(input);
		for (const invalidAck of ["", "[]", "null", '{"message":"private ack detail"}']) {
			body = invalidAck;
			await assertFailure(client.logBatch(input), { kind: "invalid_response" }, "unknown");
		}
		assert.equal(server.requests.length, 5);
	} finally {
		await server.close();
	}
});

test("classifies mutation failures as unknown and sends each operation only once", async () => {
	const paths: string[] = [];
	const server = await startFauxServer((request, response) => {
		paths.push(new URL(request.path, "http://local").pathname);
		response.writeHead(503, { "content-type": "application/json" }).end('{"message":"private write state"}');
	});
	const client = new MlflowTrackingClient(server.url, new AbortController().signal);
	const createInput = { experimentId, evaluationId, runName: "run", startTime: 0, tags: [] };
	const batchInput = { runId, metrics: [metric], params: [], tags: [] };
	try {
		await assertFailure(client.createExperiment("experiment", []), { kind: "http", status: 503 }, "unknown");
		await assertFailure(client.createRun(createInput), { kind: "http", status: 503 }, "unknown");
		await assertFailure(client.logBatch(batchInput), { kind: "http", status: 503 }, "unknown");
		await assertFailure(
			client.updateRun({ runId, status: "FAILED", endTime: 1 }),
			{ kind: "http", status: 503 },
			"unknown",
		);
		await assertFailure(client.searchRunsPage(experimentId, evaluationId), { kind: "http", status: 503 }, "none");
		assert.deepEqual(paths, [
			"/api/2.0/mlflow/experiments/create",
			"/api/2.0/mlflow/runs/create",
			"/api/2.0/mlflow/runs/log-batch",
			"/api/2.0/mlflow/runs/update",
			"/api/2.0/mlflow/runs/search",
		]);
		assert.equal(server.requests.length, 5);
	} finally {
		await server.close();
	}
});

test("does not retry a mutation after the faux server accepts its request and drops the response", async () => {
	let acceptedWrites = 0;
	const server = await startFauxServer((_request, response) => {
		acceptedWrites++;
		response.destroy();
	});
	const client = new MlflowTrackingClient(server.url, new AbortController().signal);
	try {
		await assertFailure(
			client.createRun({ experimentId, evaluationId, runName: "run", startTime: 0, tags: [] }),
			{ kind: "unavailable" },
			"unknown",
		);
		assert.equal(acceptedWrites, 1);
		assert.equal(server.requests.length, 1);
	} finally {
		await server.close();
	}
});

test("checks invalid input before an already-aborted parent signal", async () => {
	let received = 0;
	const server = await startFauxServer((_request, response) => {
		received++;
		response.writeHead(200, { "content-type": "application/json" }).end("{}");
	});
	const controller = new AbortController();
	controller.abort();
	const client = new MlflowTrackingClient(server.url, controller.signal);
	try {
		await assertFailure(client.getExperiment("bad/id"), { kind: "invalid_input" }, "none");
		await assertFailure(client.createExperiment("valid", []), { kind: "aborted" }, "none");
		await assertFailure(
			client.createRun({ experimentId, evaluationId, runName: "run", startTime: 0, tags: [] }),
			{ kind: "aborted" },
			"none",
		);
		assert.equal(received, 0);
		assert.equal(server.requests.length, 0);
	} finally {
		await server.close();
	}
});

test("parent cancellation interrupts the observed response body read", { timeout: 10000 }, async (context) => {
	const responseClosed = Promise.withResolvers<void>();
	const server = await startFauxServer((_request, response) => {
		response.on("close", responseClosed.resolve);
		response.writeHead(200, { "content-type": "application/json" });
		response.write("{");
		response.flushHeaders();
	});
	const controller = new AbortController();
	const client = new MlflowTrackingClient(server.url, controller.signal);
	const observation = observeFetchBody(context);
	let pending: Promise<MlflowExperiment> | undefined;
	try {
		pending = client.getExperimentByName("abort");
		await observation.responseReturned;
		await observation.firstChunkDelivered;
		controller.abort();
		await assertFailure(pending, { kind: "aborted" }, "none");
		pending = undefined;
		await responseClosed.promise;
	} finally {
		controller.abort();
		context.mock.restoreAll();
		if (pending !== undefined) await Promise.allSettled([pending]);
		await server.close();
	}
});

test(
	"marks a write as unknown when parent cancellation interrupts its response body",
	{ timeout: 10000 },
	async (context) => {
		const responseClosed = Promise.withResolvers<void>();
		const server = await startFauxServer((_request, response) => {
			response.on("close", responseClosed.resolve);
			response.writeHead(200, { "content-type": "application/json" });
			response.write('{"run":');
			response.flushHeaders();
		});
		const controller = new AbortController();
		const client = new MlflowTrackingClient(server.url, controller.signal);
		const observation = observeFetchBody(context);
		let pending: Promise<unknown> | undefined;
		try {
			pending = client.createRun({ experimentId, evaluationId, runName: "run", startTime: 0, tags: [] });
			await observation.responseReturned;
			await observation.firstChunkDelivered;
			controller.abort();
			await assertFailure(pending, { kind: "aborted" }, "unknown");
			pending = undefined;
			await responseClosed.promise;
			assert.equal(server.requests.length, 1);
		} finally {
			controller.abort();
			context.mock.restoreAll();
			if (pending !== undefined) await Promise.allSettled([pending]);
			await server.close();
		}
	},
);

test(
	"the five-second request timeout covers a stalled body after a witnessed first chunk",
	{ timeout: 10000 },
	async (context) => {
		const responseClosed = Promise.withResolvers<void>();
		const server = await startFauxServer((_request, response) => {
			response.on("close", responseClosed.resolve);
			response.writeHead(200, { "content-type": "application/json" });
			response.write("{");
			response.flushHeaders();
		});
		const controller = new AbortController();
		const client = new MlflowTrackingClient(server.url, controller.signal);
		const observation = observeFetchBody(context);
		let pending: Promise<MlflowExperiment> | undefined;
		try {
			pending = client.getExperimentByName("timeout");
			await observation.responseReturned;
			await observation.firstChunkDelivered;
			await assertFailure(pending, { kind: "timeout" }, "none");
			pending = undefined;
			await responseClosed.promise;
		} finally {
			controller.abort();
			context.mock.restoreAll();
			if (pending !== undefined) await Promise.allSettled([pending]);
			await server.close();
		}
	},
);

test(
	"preserves a received HTTP status when its error body is cancelled by the parent",
	{ timeout: 10000 },
	async (context) => {
		const responseClosed = Promise.withResolvers<void>();
		const server = await startFauxServer((_request, response) => {
			response.on("close", responseClosed.resolve);
			response.writeHead(503, { "content-type": "application/json" });
			response.write("{");
			response.flushHeaders();
		});
		const controller = new AbortController();
		const client = new MlflowTrackingClient(server.url, controller.signal);
		const observation = observeFetchBody(context);
		let pending: Promise<string> | undefined;
		try {
			pending = client.createExperiment("experiment", []).then(() => "unexpected success");
			await observation.responseReturned;
			await observation.firstChunkDelivered;
			controller.abort();
			await assertFailure(pending, { kind: "http", status: 503 }, "unknown");
			pending = undefined;
			await responseClosed.promise;
			assert.equal(server.requests.length, 1);
		} finally {
			controller.abort();
			context.mock.restoreAll();
			if (pending !== undefined) await Promise.allSettled([pending]);
			await server.close();
		}
	},
);

test("preserves a response-limit failure when stream cancellation rejects", { timeout: 10000 }, async (context) => {
	const responseClosed = Promise.withResolvers<void>();
	let cancelAttempted = false;
	const server = await startFauxServer((_request, response) => {
		response.on("close", responseClosed.resolve);
		response.writeHead(200, { "content-type": "application/json" });
		response.write(Buffer.alloc(4 * 1024 * 1024 + 1, 32));
	});
	const nativeFetch = globalThis.fetch.bind(globalThis);
	context.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
		const response = await nativeFetch(input, init);
		if (response.body === null) throw new Error("Expected the faux HTTP response to have a body");
		const sourceReader = response.body.getReader();
		const body = new ReadableStream<Uint8Array>(
			{
				async pull(controller) {
					const chunk = await sourceReader.read();
					if (chunk.done) {
						controller.close();
						sourceReader.releaseLock();
					} else {
						controller.enqueue(chunk.value);
					}
				},
				async cancel(reason: unknown) {
					cancelAttempted = true;
					try {
						await sourceReader.cancel(reason);
					} finally {
						try {
							sourceReader.releaseLock();
						} catch {
							// The native reader may already be released after cancellation.
						}
					}
					throw new Error("private cancellation failure");
				},
			},
			{ highWaterMark: 0 },
		);
		return new Response(body, { status: response.status, headers: response.headers });
	});
	const client = new MlflowTrackingClient(server.url, new AbortController().signal);
	try {
		await assertFailure(client.getExperimentByName("large"), { kind: "response_limit" }, "none");
		await responseClosed.promise;
		assert.equal(cancelAttempted, true);
	} finally {
		context.mock.restoreAll();
		await server.close();
	}
});

test("accepts exact ID, key, value, tag, metric, token, and timestamp boundaries", async () => {
	const longExperimentId = "e".repeat(64);
	const longRunId = "r".repeat(128);
	const longMetricKey = `m${"x".repeat(249)}`;
	const maxUtf8Value = `${"v".repeat(246)}😀`;
	const maxUtf8RunName = `${"n".repeat(246)}😀`;
	const maxPageToken = "p".repeat(4096);
	const bodies: unknown[] = [];
	const server = await startFauxServer((request, response) => {
		const url = new URL(request.path, "http://local");
		if (url.pathname === "/api/2.0/mlflow/experiments/get") {
			response.writeHead(200, { "content-type": "application/json" }).end(
				JSON.stringify({
					experiment: { experiment_id: longExperimentId, name: "n", lifecycle_stage: "active" },
				}),
			);
		} else if (url.pathname === "/api/2.0/mlflow/runs/get") {
			response
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify({ run: { ...runWire, info: { ...runWire.info, run_id: longRunId } } }));
		} else if (url.pathname === "/api/2.0/mlflow/experiments/create") {
			bodies.push(request.body);
			response
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify({ experiment_id: longExperimentId }));
		} else if (url.pathname === "/api/2.0/mlflow/runs/create") {
			bodies.push(request.body);
			response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ run: runWire }));
		} else if (url.pathname === "/api/2.0/mlflow/runs/log-batch") {
			bodies.push(request.body);
			response.writeHead(200, { "content-type": "application/json" }).end("{}");
		} else if (url.pathname === "/api/2.0/mlflow/runs/update") {
			bodies.push(request.body);
			const body = requireFauxRecord(request.body);
			response
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify({ run_info: { ...runWire.info, status: body.status, end_time: body.end_time } }));
		} else if (url.pathname === "/api/2.0/mlflow/metrics/get-history") {
			response.writeHead(200, { "content-type": "application/json" }).end('{"metrics":[]}');
		} else {
			response.writeHead(404).end();
		}
	});
	const client = new MlflowTrackingClient(server.url, new AbortController().signal);
	const twentyTags = Array.from({ length: 20 }, (_, index) => ({ key: `tag_${index}`, value: maxUtf8Value }));
	const nineteenRunTags = twentyTags.slice(0, 19);
	const metrics = Array.from({ length: 800 }, (_, index) => ({
		key: `metric_${index}`,
		value: 0,
		timestamp: Number.MAX_SAFE_INTEGER,
		step: Number.MAX_SAFE_INTEGER,
	}));
	const params = Array.from({ length: 100 }, (_, index) => ({ key: `param_${index}`, value: maxUtf8Value }));
	const tags = Array.from({ length: 100 }, (_, index) => ({ key: `batch_tag_${index}`, value: maxUtf8Value }));
	try {
		assert.equal((await client.getExperiment(longExperimentId)).experimentId, longExperimentId);
		assert.equal((await client.getRun(longRunId)).info.runId, longRunId);
		assert.equal(await client.createExperiment("n".repeat(500), twentyTags), longExperimentId);
		await client.createRun({
			experimentId,
			evaluationId,
			runName: maxUtf8RunName,
			startTime: Number.MAX_SAFE_INTEGER,
			tags: nineteenRunTags,
		});
		await client.logBatch({ runId, metrics, params, tags });
		await client.updateRun({ runId, status: "FINISHED", endTime: 1 });
		await client.getMetricHistoryPage(runId, longMetricKey, maxPageToken);
		await assertFailure(client.getExperiment("e".repeat(65)), { kind: "invalid_input" }, "none");
		await assertFailure(client.getRun("r".repeat(129)), { kind: "invalid_input" }, "none");
		await assertFailure(
			client.createExperiment("n", [...twentyTags, { key: "extra", value: "" }]),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(
			client.createRun({
				experimentId,
				evaluationId,
				runName: "run",
				startTime: 0,
				tags: [...nineteenRunTags, { key: "extra", value: "" }],
			}),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(
			client.logBatch({
				runId,
				metrics: Array.from({ length: 1001 }, (_, index) => ({
					key: `over_${index}`,
					value: 0,
					timestamp: 0,
					step: 0,
				})),
				params: [],
				tags: [],
			}),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(
			client.logBatch({
				runId,
				metrics: [metric],
				params: Array.from({ length: 101 }, (_, index) => ({ key: `over_${index}`, value: "" })),
				tags: [],
			}),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(
			client.logBatch({
				runId,
				metrics: [metric],
				params: [],
				tags: Array.from({ length: 101 }, (_, index) => ({ key: `over_${index}`, value: "" })),
			}),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(
			client.logBatch({
				runId,
				metrics: Array.from({ length: 801 }, (_, index) => ({
					key: `total_${index}`,
					value: 0,
					timestamp: 0,
					step: 0,
				})),
				params: Array.from({ length: 100 }, (_, index) => ({ key: `total_param_${index}`, value: "" })),
				tags: Array.from({ length: 100 }, (_, index) => ({ key: `total_tag_${index}`, value: "" })),
			}),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(
			client.logBatch({
				runId,
				metrics: [metric],
				params: [
					{ key: "same", value: "1" },
					{ key: "same", value: "2" },
				],
				tags: [],
			}),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(
			client.logBatch({ runId, metrics: [metric], params: [], tags: [{ key: "bad", value: "\ud800" }] }),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(
			client.logBatch({ runId, metrics: [{ ...metric, key: "m".repeat(251) }], params: [], tags: [] }),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(
			client.logBatch({ runId, metrics: [metric], params: [{ key: "p", value: `${"v".repeat(247)}😀` }], tags: [] }),
			{ kind: "invalid_input" },
			"none",
		);
		await assertFailure(
			client.updateRun({ runId, status: "FINISHED", endTime: Number.MAX_SAFE_INTEGER + 1 }),
			{ kind: "invalid_input" },
			"none",
		);
		assert.equal(server.requests.length, 7);
		assert.deepEqual(bodies[0], {
			name: "n".repeat(500),
			tags: twentyTags,
		});
		const runCreateBody = requireFauxRecord(bodies[1]);
		assert.equal(requireFauxArray(runCreateBody.tags).length, 20);
		const logBatchBody = requireFauxRecord(bodies[2]);
		assert.equal(requireFauxArray(logBatchBody.metrics).length, 800);
		assert.equal(requireFauxArray(logBatchBody.params).length, 100);
		assert.equal(requireFauxArray(logBatchBody.tags).length, 100);
		assert.deepEqual(bodies[3], { run_id: runId, status: "FINISHED", end_time: 1 });
		assert.equal(new URL(server.requests[6].path, server.url).searchParams.get("page_token"), maxPageToken);
	} finally {
		await server.close();
	}
});

test("enforces independent wire field, collection, token, and integer bounds", async () => {
	let reply: unknown = {};
	const server = await startFauxServer((_request, response) => {
		response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
	});
	const client = new MlflowTrackingClient(server.url, new AbortController().signal);
	const validInfo = {
		run_id: runId,
		experiment_id: experimentId,
		status: "RUNNING",
		lifecycle_stage: "active",
		start_time: Number.MAX_SAFE_INTEGER,
		end_time: Number.MAX_SAFE_INTEGER,
		run_name: "n".repeat(2000),
	};
	const manyMetrics = Array.from({ length: 1000 }, (_, index) => ({
		key: `metric_${index}`,
		value: 0,
		timestamp: 0,
	}));
	const manyParams = Array.from({ length: 1000 }, (_, index) => ({ key: `param_${index}`, value: "" }));
	const manyTags = Array.from({ length: 1000 }, (_, index) => ({ key: `tag_${index}`, value: "" }));
	try {
		const experimentTags = Array.from({ length: 1000 }, (_, index) => ({
			key: `tag_${index}`,
			value: index === 0 ? "v".repeat(80000) : "",
		}));
		reply = {
			experiment: {
				experiment_id: experimentId,
				name: "n".repeat(2000),
				lifecycle_stage: "active",
				tags: experimentTags,
			},
		};
		const experiment = await client.getExperiment(experimentId);
		assert.equal(experiment.name.length, 2000);
		assert.equal(experiment.tags.length, 1000);
		assert.equal(experiment.tags[0]?.key, "tag_0");
		assert.equal(experiment.tags[0]?.value.length, 80000);
		for (const invalidExperiment of [
			{ ...experiment, name: "n".repeat(2001) },
			{ ...experiment, tags: [{ key: "k".repeat(1001), value: "" }] },
			{ ...experiment, tags: [{ key: "k", value: "v".repeat(80001) }] },
			{ ...experiment, tags: Array.from({ length: 1001 }, (_, index) => ({ key: `k${index}`, value: "" })) },
		]) {
			reply = {
				experiment: {
					experiment_id: experimentId,
					name: invalidExperiment.name,
					lifecycle_stage: "active",
					tags: invalidExperiment.tags,
				},
			};
			await assertFailure(client.getExperiment(experimentId), { kind: "invalid_response" }, "none");
		}
		reply = { run: { info: validInfo, data: { metrics: manyMetrics, params: manyParams, tags: manyTags } } };
		const run = await client.getRun(runId);
		assert.equal(run.metrics.length, 1000);
		assert.equal(run.params.length, 1000);
		assert.equal(run.tags.length, 1000);
		for (const invalidRun of [
			{ info: { ...validInfo, start_time: "0" }, data: {} },
			{ info: { ...validInfo, start_time: Number.MAX_SAFE_INTEGER + 1 }, data: {} },
			{ info: { ...validInfo, status: "WAITING" }, data: {} },
			{ info: { ...validInfo, run_name: null }, data: {} },
			{ info: { ...validInfo, end_time: -1 }, data: {} },
			{ info: validInfo, data: { metrics: [{ key: "m", value: 1, timestamp: "0" }] } },
			{ info: validInfo, data: { metrics: [{ key: "m", value: 1, timestamp: 1.5 }] } },
			{ info: validInfo, data: { metrics: [...manyMetrics, { key: "overflow", value: 1, timestamp: 0 }] } },
			{
				info: validInfo,
				data: {
					metrics: [
						{ key: "same", value: 1, timestamp: 0 },
						{ key: "same", value: 2, timestamp: 1 },
					],
				},
			},
			{
				info: validInfo,
				data: {
					params: [
						{ key: "same", value: "one" },
						{ key: "same", value: "two" },
					],
				},
			},
			{
				info: validInfo,
				data: {
					tags: [
						{ key: "same", value: "one" },
						{ key: "same", value: "two" },
					],
				},
			},
		]) {
			reply = { run: invalidRun };
			await assertFailure(client.getRun(runId), { kind: "invalid_response" }, "none");
		}
		reply = { metrics: Array.from({ length: 100 }, () => ({ key: "accuracy", value: 0, timestamp: 0 })) };
		assert.equal((await client.getMetricHistoryPage(runId, "accuracy")).metrics.length, 100);
		reply = { metrics: Array.from({ length: 101 }, () => ({ key: "accuracy", value: 0, timestamp: 0 })) };
		await assertFailure(client.getMetricHistoryPage(runId, "accuracy"), { kind: "invalid_response" }, "none");
		reply = { metrics: [], next_page_token: "p".repeat(4096) };
		assert.equal((await client.getMetricHistoryPage(runId, "accuracy")).nextPageToken?.length, 4096);
		reply = { metrics: [], next_page_token: "p".repeat(4097) };
		await assertFailure(client.getMetricHistoryPage(runId, "accuracy"), { kind: "invalid_response" }, "none");
		reply = { metrics: [], next_page_token: null };
		await assertFailure(client.getMetricHistoryPage(runId, "accuracy"), { kind: "invalid_response" }, "none");
	} finally {
		await server.close();
	}
});
