// Verifies the fixed Opik 2.3.9 write and read routes without contacting Opik.

import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { type TestContext, test } from "node:test";
import type { EvaluationTarget } from "../src/evaluation/types.ts";
import { OpikEvaluationWriteClient } from "../src/platforms/opik-evaluation-write.ts";

const projectId = "019a1234-5678-7000-8000-000000000001";
const datasetId = "019a1234-5678-7000-8000-000000000002";
const versionId = "019a1234-5678-7000-8000-000000000003";
const datasetItemId = "019a1234-5678-7000-8000-000000000004";
const experimentId = "019a1234-5678-7000-8000-000000000005";
const traceId = "019a1234-5678-7000-8000-000000000006";
const experimentItemId = "019a1234-5678-7000-8000-000000000007";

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
	return {
		method: request.method ?? "",
		path: request.url ?? "/",
		headers: request.headers,
		body: rawBody.length === 0 ? undefined : (JSON.parse(rawBody) as unknown),
	};
}

function target(url: string): EvaluationTarget {
	return { url, workspace: "local-workspace" };
}

function created(response: ServerResponse, baseUrl: string, path: string, id: string, relative = false): void {
	const location = relative ? `${path}/${id}` : new URL(`${path}/${id}`, baseUrl).href;
	response.writeHead(201, { location }).end();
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
							// Keep the source stream error as the response error.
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
							// The source reader may already be released after its request aborts.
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

test("uses only the pinned write and read routes with bounded DTOs", async () => {
	const project = { id: projectId, name: "personal-evaluation" };
	const dataset = { id: datasetId, name: "task-set", project_id: projectId };
	const datasetItem = {
		id: datasetItemId,
		dataset_id: datasetId,
		source: "sdk",
		data: { sample_id: "local-sample-a", input: "question", expected_output: "answer" },
	};
	const experiment = { id: experimentId, dataset_id: datasetId, project_id: projectId, status: "running" };
	const trace = { id: traceId, project_id: projectId, feedback_scores: [] };
	const experimentItem = {
		id: experimentItemId,
		experiment_id: experimentId,
		dataset_item_id: datasetItemId,
		trace_id: traceId,
	};
	const comparison = { content: [], page: 1, size: 20, total: 0 };
	let baseUrl = "";
	const server = await startFauxServer((request, response) => {
		const path = new URL(request.path, "http://local").pathname;
		if (path === "/api/v1/private/projects/retrieve") {
			response.writeHead(200).end(JSON.stringify(project));
		} else if (path === "/api/v1/private/datasets" && request.method === "POST") {
			created(response, baseUrl, path, datasetId, true);
		} else if (path === `/api/v1/private/datasets/${datasetId}`) {
			response.writeHead(200).end(JSON.stringify(dataset));
		} else if (path === "/api/v1/private/datasets/items" && request.method === "PUT") {
			response.writeHead(204).end();
		} else if (path === `/api/v1/private/datasets/items/${datasetItemId}`) {
			response.writeHead(200).end(JSON.stringify(datasetItem));
		} else if (path === "/api/v1/private/experiments" && request.method === "POST") {
			created(response, baseUrl, path, experimentId);
		} else if (path === `/api/v1/private/experiments/${experimentId}` && request.method === "GET") {
			response.writeHead(200).end(JSON.stringify(experiment));
		} else if (path === `/api/v1/private/experiments/${experimentId}` && request.method === "PATCH") {
			response.writeHead(204).end();
		} else if (path === "/api/v1/private/traces" && request.method === "POST") {
			created(response, baseUrl, path, traceId);
		} else if (path === `/api/v1/private/traces/${traceId}` && request.method === "GET") {
			response.writeHead(200).end(JSON.stringify(trace));
		} else if (path === `/api/v1/private/traces/${traceId}/feedback-scores` && request.method === "PUT") {
			response.writeHead(204).end();
		} else if (path === "/api/v1/private/experiments/items" && request.method === "POST") {
			response.writeHead(204).end();
		} else if (path === `/api/v1/private/experiments/items/${experimentItemId}`) {
			response.writeHead(200).end(JSON.stringify(experimentItem));
		} else if (path === `/api/v1/private/datasets/${datasetId}/items/experiments/items`) {
			response.writeHead(200).end(JSON.stringify(comparison));
		} else {
			response.writeHead(404).end("unexpected route");
		}
	});
	baseUrl = server.url;
	const client = new OpikEvaluationWriteClient(target(server.url), new AbortController().signal);
	try {
		assert.deepEqual(await client.retrieveProject("personal-evaluation"), project);
		await client.createDataset({ id: datasetId, name: "task-set", projectId, description: "fixed task set" });
		assert.deepEqual(await client.getDataset(datasetId), dataset);
		await client.writeDatasetItems(datasetId, [
			{
				id: datasetItemId,
				data: { sample_id: "local-sample-a", input: "question", expected_output: "answer" },
			},
		]);
		assert.deepEqual(await client.getDatasetItem(datasetItemId), datasetItem);
		await client.createExperiment({
			id: experimentId,
			name: "run-1",
			datasetName: "task-set",
			projectId,
			datasetVersionId: versionId,
		});
		assert.deepEqual(await client.getExperiment(experimentId), experiment);
		await client.finalizeExperiment(experimentId, "completed");
		await client.createTrace({
			id: traceId,
			projectName: "personal-evaluation",
			name: "sample local-sample-a",
			startTime: "2026-12-03T10:00:00Z",
			input: { sample_id: "local-sample-a", input: "question" },
			output: { output: "answer", score: 1 },
			metadata: { run_id: "run-1" },
		});
		assert.deepEqual(await client.getTrace(traceId), trace);
		await client.writeFeedbackScore(traceId, { name: "exact_match", value: 1, reason: "same text" });
		await client.createExperimentItem({
			id: experimentItemId,
			experimentId,
			datasetItemId,
			traceId,
		});
		assert.deepEqual(await client.getExperimentItem(experimentItemId), experimentItem);
		assert.deepEqual(await client.getComparison(datasetId, [experimentId], 1, 20), comparison);

		assert.deepEqual(
			server.requests.map(({ method, path }) => [method, new URL(path, "http://local").pathname]),
			[
				["POST", "/api/v1/private/projects/retrieve"],
				["POST", "/api/v1/private/datasets"],
				["GET", `/api/v1/private/datasets/${datasetId}`],
				["PUT", "/api/v1/private/datasets/items"],
				["GET", `/api/v1/private/datasets/items/${datasetItemId}`],
				["POST", "/api/v1/private/experiments"],
				["GET", `/api/v1/private/experiments/${experimentId}`],
				["PATCH", `/api/v1/private/experiments/${experimentId}`],
				["POST", "/api/v1/private/traces"],
				["GET", `/api/v1/private/traces/${traceId}`],
				["PUT", `/api/v1/private/traces/${traceId}/feedback-scores`],
				["POST", "/api/v1/private/experiments/items"],
				["GET", `/api/v1/private/experiments/items/${experimentItemId}`],
				["GET", `/api/v1/private/datasets/${datasetId}/items/experiments/items`],
			],
		);
		assert.deepEqual(server.requests[0].body, { name: "personal-evaluation" });
		assert.deepEqual(server.requests[1].body, {
			id: datasetId,
			name: "task-set",
			project_id: projectId,
			description: "fixed task set",
		});
		assert.deepEqual(server.requests[3].body, {
			dataset_id: datasetId,
			items: [
				{
					id: datasetItemId,
					source: "sdk",
					data: { sample_id: "local-sample-a", input: "question", expected_output: "answer" },
					trace_id: null,
					span_id: null,
				},
			],
		});
		assert.deepEqual(server.requests[5].body, {
			id: experimentId,
			name: "run-1",
			dataset_name: "task-set",
			project_id: projectId,
			dataset_version_id: versionId,
			status: "running",
		});
		assert.deepEqual(server.requests[7].body, { status: "completed" });
		assert.deepEqual(server.requests[8].body, {
			id: traceId,
			project_name: "personal-evaluation",
			name: "sample local-sample-a",
			start_time: "2026-12-03T10:00:00Z",
			input: { sample_id: "local-sample-a", input: "question" },
			output: { output: "answer", score: 1 },
			metadata: { run_id: "run-1" },
		});
		assert.deepEqual(server.requests[10].body, {
			name: "exact_match",
			value: 1,
			source: "sdk",
			reason: "same text",
		});
		assert.deepEqual(server.requests[11].body, {
			experiment_items: [
				{ id: experimentItemId, experiment_id: experimentId, dataset_item_id: datasetItemId, trace_id: traceId },
			],
		});
		const comparisonQuery = new URLSearchParams(server.requests[13].path.split("?")[1]);
		assert.equal(comparisonQuery.get("experiment_ids"), JSON.stringify([experimentId]));
		assert.equal(comparisonQuery.has("dataset_versions"), false);
		for (const request of server.requests) {
			assert.equal(request.headers["content-type"], "application/json");
			assert.equal(request.headers["comet-workspace"], "local-workspace");
			assert.equal(request.headers.authorization, undefined);
			assert.equal(request.headers.cookie, undefined);
		}
	} finally {
		await server.close();
	}
});

test("singleton reads return null on 404 without exposing the body", async () => {
	const server = await startFauxServer((_request, response) => {
		response.writeHead(404).end("private server detail");
	});
	const client = new OpikEvaluationWriteClient(target(server.url), new AbortController().signal);
	try {
		assert.equal(await client.retrieveProject("missing"), null);
		assert.equal(await client.getDataset(datasetId), null);
		assert.equal(await client.getDatasetItem(datasetItemId), null);
		assert.equal(await client.getExperiment(experimentId), null);
		assert.equal(await client.getTrace(traceId), null);
		assert.equal(await client.getExperimentItem(experimentItemId), null);
		await assert.rejects(client.getComparison(datasetId, [experimentId], 1, 10), /Opik HTTP 404/);
		assert.equal(server.requests.length, 7);
	} finally {
		await server.close();
	}
});

test("singleton reads reject JSON null instead of treating it as a missing resource", async () => {
	const server = await startFauxServer((_request, response) => {
		response.writeHead(200, { "content-type": "application/json" }).end("null");
	});
	const client = new OpikEvaluationWriteClient(target(server.url), new AbortController().signal);
	try {
		await assert.rejects(client.getTrace(traceId), /Invalid Opik singleton response/);
		assert.equal(server.requests.length, 1);
	} finally {
		await server.close();
	}
});

test("rejects non-loopback targets, unsafe path IDs, UUIDv4 writes, and empty comparisons", async () => {
	const server = await startFauxServer((_request, response) => {
		response.writeHead(200).end("{}");
	});
	const controller = new AbortController();
	try {
		assert.throws(
			() =>
				new OpikEvaluationWriteClient(
					{ url: "http://example.invalid", workspace: "local-workspace" },
					controller.signal,
				),
			/Invalid Opik evaluation target/,
		);
		assert.throws(
			() => new OpikEvaluationWriteClient({ url: server.url, workspace: "bad workspace" }, controller.signal),
			/Invalid Opik evaluation target/,
		);
		const client = new OpikEvaluationWriteClient(target(server.url), controller.signal);
		await assert.rejects(
			client.createDataset({ id: "019a1234-5678-4000-8000-000000000001", name: "task-set", projectId }),
			/UUIDv7/,
		);
		assert.throws(() => client.getDataset("../datasets"), /Invalid Opik dataset UUID/);
		assert.throws(() => client.getComparison(datasetId, [], 1, 10), /at least one experiment/);
		assert.equal(server.requests.length, 0);
	} finally {
		await server.close();
	}
});

test("does not follow redirects or include server bodies in status and JSON errors", async () => {
	let mode: "redirect" | "status" | "json" = "redirect";
	let redirects = 0;
	let serverUrl = "";
	const server = await startFauxServer((request, response) => {
		if (mode === "redirect") {
			response.writeHead(302, { location: "http://127.0.0.1:1/redirect-target" }).end("secret redirect body");
		} else if (mode === "status") {
			response
				.writeHead(200, { location: new URL(`/api/v1/private/traces/${traceId}`, serverUrl).href })
				.end("secret accepted body");
		} else {
			response.writeHead(200).end("private malformed JSON detail");
		}
		if (request.path === "/redirect-target") redirects++;
	});
	serverUrl = server.url;
	const client = new OpikEvaluationWriteClient(target(server.url), new AbortController().signal);
	try {
		await assert.rejects(
			client.createTrace({
				id: traceId,
				projectName: "p",
				name: "n",
				startTime: "2026-12-03T10:00:00Z",
				input: {},
				output: {},
			}),
			(error: unknown) => error instanceof Error && error.message === "Opik HTTP 302",
		);
		mode = "status";
		await assert.rejects(
			client.createTrace({
				id: traceId,
				projectName: "p",
				name: "n",
				startTime: "2026-12-03T10:00:00Z",
				input: {},
				output: {},
			}),
			(error: unknown) => error instanceof Error && error.message === "Opik HTTP 200",
		);
		mode = "json";
		await assert.rejects(
			client.getDataset(datasetId),
			(error: unknown) => error instanceof Error && error.message === "Invalid Opik JSON response",
		);
		assert.equal(server.requests.length, 3, "each request is sent once");
		assert.equal(redirects, 0);
	} finally {
		await server.close();
	}
});

test("requires an empty 201 response and a same-origin resource Location", async () => {
	let mode: "body" | "location" = "body";
	let serverUrl = "";
	const server = await startFauxServer((_request, response) => {
		const location =
			mode === "body"
				? new URL(`/api/v1/private/traces/${traceId}`, serverUrl).href
				: `http://127.0.0.1:1/api/v1/private/traces/${traceId}`;
		response.writeHead(201, { location }).end(mode === "body" ? "unexpected response content" : "");
	});
	serverUrl = server.url;
	const client = new OpikEvaluationWriteClient(target(server.url), new AbortController().signal);
	try {
		const trace = {
			id: traceId,
			projectName: "p",
			name: "n",
			startTime: "2026-12-03T10:00:00Z",
			input: {},
			output: {},
		};
		await assert.rejects(client.createTrace(trace), /unexpected response body/);
		mode = "location";
		await assert.rejects(client.createTrace(trace), /invalid Location/);
		assert.equal(server.requests.length, 2);
	} finally {
		await server.close();
	}
});

test("a mutation whose response fails is never automatically resent", async () => {
	let mutations = 0;
	const server = await startFauxServer((_request, response) => {
		mutations++;
		response.writeHead(503).end("server may have accepted this write");
	});
	const client = new OpikEvaluationWriteClient(target(server.url), new AbortController().signal);
	try {
		await assert.rejects(
			client.writeDatasetItems(datasetId, [
				{ id: datasetItemId, data: { sample_id: "sample", input: "question", expected_output: "answer" } },
			]),
			(error: unknown) => error instanceof Error && error.message === "Opik HTTP 503",
		);
		assert.equal(mutations, 1);
	} finally {
		await server.close();
	}
});

test("a committed mutation with a lost response is sent only once", async () => {
	let persistedWrites = 0;
	let savedBody: unknown;
	const server = await startFauxServer((request, response) => {
		persistedWrites++;
		savedBody = request.body;
		response.destroy();
	});
	const client = new OpikEvaluationWriteClient(target(server.url), new AbortController().signal);
	try {
		await assert.rejects(
			client.writeDatasetItems(datasetId, [
				{ id: datasetItemId, data: { sample_id: "sample", input: "question", expected_output: "answer" } },
			]),
			/Opik is unavailable or timed out/,
		);
		assert.equal(persistedWrites, 1);
		assert.equal(server.requests.length, 1);
		assert.deepEqual(savedBody, {
			dataset_id: datasetId,
			items: [
				{
					id: datasetItemId,
					source: "sdk",
					data: { sample_id: "sample", input: "question", expected_output: "answer" },
					trace_id: null,
					span_id: null,
				},
			],
		});
	} finally {
		await server.close();
	}
});

test("rejects an oversized response and cancels its unfinished stream", { timeout: 10000 }, async () => {
	const responseClosed = Promise.withResolvers<void>();
	let responseFinished = false;
	const server = await startFauxServer((_request, response) => {
		response.on("close", responseClosed.resolve);
		response.on("finish", () => {
			responseFinished = true;
		});
		response.writeHead(200, { "content-type": "application/json" });
		response.write(Buffer.alloc(4 * 1024 * 1024 + 1, 32));
	});
	const client = new OpikEvaluationWriteClient(target(server.url), new AbortController().signal);
	try {
		await assert.rejects(
			client.getDataset(datasetId),
			(error: unknown) => error instanceof Error && error.message === "Opik response exceeds the size limit",
		);
		await responseClosed.promise;
		assert.equal(responseFinished, false);
	} finally {
		await server.close();
	}
});

test("caller cancellation interrupts a response body read", { timeout: 10000 }, async (context) => {
	const responseClosed = Promise.withResolvers<void>();
	const server = await startFauxServer((_request, response) => {
		response.on("close", responseClosed.resolve);
		response.writeHead(200, { "content-type": "application/json" });
		response.write("{");
		response.flushHeaders();
	});
	const controller = new AbortController();
	const client = new OpikEvaluationWriteClient(target(server.url), controller.signal);
	const observation = observeFetchBody(context);
	let pending: Promise<unknown | null> | undefined;
	try {
		pending = client.getDataset(datasetId);
		await observation.responseReturned;
		await observation.firstChunkDelivered;
		controller.abort();
		await assert.rejects(pending, /Opik request cancelled/);
		pending = undefined;
		await responseClosed.promise;
	} finally {
		controller.abort();
		context.mock.restoreAll();
		await pending?.catch(() => undefined);
		await server.close();
	}
});

test("the five-second request timeout covers a stalled response body", { timeout: 10000 }, async (context) => {
	const responseClosed = Promise.withResolvers<void>();
	const server = await startFauxServer((_request, response) => {
		response.on("close", responseClosed.resolve);
		response.writeHead(200, { "content-type": "application/json" });
		response.write("{");
		response.flushHeaders();
	});
	const controller = new AbortController();
	const client = new OpikEvaluationWriteClient(target(server.url), controller.signal);
	const observation = observeFetchBody(context);
	let pending: Promise<unknown | null> | undefined;
	try {
		pending = client.getDataset(datasetId);
		await observation.responseReturned;
		await observation.firstChunkDelivered;
		await assert.rejects(pending, /Opik is unavailable or timed out/);
		pending = undefined;
		await responseClosed.promise;
	} finally {
		controller.abort();
		context.mock.restoreAll();
		await pending?.catch(() => undefined);
		await server.close();
	}
});

test("rejects request JSON over eight MiB before sending it", async () => {
	let sent = 0;
	const server = await startFauxServer((_request, response) => {
		sent++;
		response.writeHead(204).end();
	});
	const client = new OpikEvaluationWriteClient(target(server.url), new AbortController().signal);
	try {
		await assert.rejects(
			client.createTrace({
				id: traceId,
				projectName: "p",
				name: "n",
				startTime: "2026-12-03T10:00:00Z",
				input: { text: "x".repeat(8 * 1024 * 1024) },
				output: {},
			}),
			/request exceeds the size limit/,
		);
		assert.equal(sent, 0);
	} finally {
		await server.close();
	}
});
