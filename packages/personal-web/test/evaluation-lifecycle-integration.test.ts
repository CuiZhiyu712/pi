import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { EvaluationExperimentFinalizer } from "../src/evaluation/experiment-finalization.ts";
import { EvaluationExperimentPreparer } from "../src/evaluation/experiment-preparation.ts";
import { FAUX_FIXTURE_CONTENT } from "../src/evaluation/faux-provider.ts";
import { createPiSdkEvaluationRunner } from "../src/evaluation/pi-sdk-runner.ts";
import { LocalRunController } from "../src/evaluation/run-controller.ts";
import { EvaluationRunItemResultPublisher } from "../src/evaluation/run-item-results.ts";
import { EvaluationRunStore } from "../src/evaluation/run-store.ts";
import { EvaluationSnapshotStore } from "../src/evaluation/snapshot-store.ts";
import type { EvaluationDatasetSnapshotDraft, EvaluationTarget } from "../src/evaluation/types.ts";

const datasetId = uuidV7("lifecycle-dataset");
const projectId = uuidV7("lifecycle-project");
const versionId = uuidV7("lifecycle-version");
const versionHash = "lifecycle-fixed-version";
const datasetName = "Controller lifecycle fixture";
const projectName = "Controller lifecycle project";
const input = "Read the fixed fixture and return its exact contents.";
const expectedOutput = `faux-e1-v1:${FAUX_FIXTURE_CONTENT}`;

interface FauxRequest {
	method: string;
	path: string;
	body: unknown;
}

interface FauxState {
	items: Record<string, unknown>[];
	experiment: Record<string, unknown> | null;
	traces: Map<string, Record<string, unknown>>;
	experimentItems: Map<string, Record<string, unknown>>;
	events: string[];
	patchStatuses: string[];
}

interface FauxOpik {
	target: EvaluationTarget;
	state: FauxState;
	close(): Promise<void>;
}

test(
	"Opik lifecycle persists and publishes the first Pi result before the next sample runs",
	{ timeout: 20000 },
	async () => {
		const opik = await startFauxOpik();
		try {
			const agentDir = await mkdtemp(join(tmpdir(), "evaluation-lifecycle-integration-"));
			try {
				const runStore = new EvaluationRunStore(agentDir);
				const snapshotStore = new EvaluationSnapshotStore(join(agentDir, "snapshots"));
				const snapshot = await snapshotStore.publish(makeDraft(opik.target));
				let runnerCalls = 0;
				const nativeFetch = globalThis.fetch;
				const fauxResponses: Array<{ url: string; status: number }> = [];
				const confirmedItemReadbacks: string[] = [];
				let controller: LocalRunController | undefined;
				try {
					globalThis.fetch = async (request, init) => {
						const response = await nativeFetch(request, init);
						const url = request instanceof Request ? request.url : request.toString();
						const path = new URL(url).pathname;
						if (path === "/v1/chat/completions") {
							fauxResponses.push({ url, status: response.status });
						}
						const itemReadback = /^\/api\/v1\/private\/experiments\/items\/([^/]+)$/.exec(path);
						if (response.status === 200 && itemReadback) {
							const item = opik.state.experimentItems.get(itemReadback[1] ?? "");
							if (typeof item?.dataset_item_id === "string") confirmedItemReadbacks.push(item.dataset_item_id);
						}
						return response;
					};
					const piRunner = createPiSdkEvaluationRunner();
					const runner = {
						run: async (request: Parameters<typeof piRunner.run>[0]) => {
							const index = runnerCalls++;
							if (index === 1) {
								const firstItemId = snapshot.itemIds[0]!;
								assert.deepEqual(
									confirmedItemReadbacks,
									[firstItemId],
									"first sample item readback must return before runner 2 starts",
								);
							}
							opik.state.events.push(`runner:${index}`);
							return piRunner.run(request);
						},
					};
					const preparer = new EvaluationExperimentPreparer(agentDir, runStore, snapshotStore);
					const finalizer = new EvaluationExperimentFinalizer(agentDir, runStore, snapshotStore);
					const publisher = new EvaluationRunItemResultPublisher(agentDir, runStore, snapshotStore);
					controller = new LocalRunController(runStore, snapshotStore, runner, {
						kind: "opik",
						target: opik.target,
						preparer,
						publisher,
						finalizer,
					});
					const run = await controller.create(snapshot.snapshotId);
					const completed = await (await controller.start(run.runId)).completion;
					assert.deepEqual(
						completed.state,
						{ kind: "completed" },
						JSON.stringify({ items: completed.items, events: opik.state.events }),
					);
					assert.deepEqual(
						fauxResponses.map((entry) => entry.status),
						[200, 200, 200, 200],
					);
					assert.ok(fauxResponses.every((entry) => new URL(entry.url).hostname === "127.0.0.1"));
					assert.deepEqual(confirmedItemReadbacks, [...snapshot.itemIds, ...snapshot.itemIds]);
					assert.deepEqual(opik.state.patchStatuses, ["completed"]);
					assert.equal(opik.state.experiment?.status, "completed");
					assert.deepEqual(
						completed.items.map((item) => item.state.kind),
						["scored", "scored"],
					);
					for (const item of completed.items) {
						if (item.state.kind !== "scored") assert.fail("each Pi faux result should be scored");
						assert.equal(item.state.output, expectedOutput);
						assert.equal(item.state.score, 1);
					}
					assert.deepEqual(opik.state.events, [
						"experiment_create",
						"runner:0",
						`trace:${snapshot.itemIds[0]}`,
						`score:${snapshot.itemIds[0]}`,
						`item:${snapshot.itemIds[0]}`,
						"runner:1",
						`trace:${snapshot.itemIds[1]}`,
						`score:${snapshot.itemIds[1]}`,
						`item:${snapshot.itemIds[1]}`,
						"experiment_finalize:completed",
					]);
				} finally {
					if (controller) await controller.settle().catch(() => undefined);
					globalThis.fetch = nativeFetch;
				}
			} finally {
				assert.equal(dirname(agentDir), tmpdir());
				assert.ok(basename(agentDir).startsWith("evaluation-lifecycle-integration-"));
				await rm(agentDir, { recursive: true, force: true });
			}
		} finally {
			await opik.close();
		}
	},
);

async function startFauxOpik(): Promise<FauxOpik> {
	const state: FauxState = {
		items: [],
		experiment: null,
		traces: new Map(),
		experimentItems: new Map(),
		events: [],
		patchStatuses: [],
	};
	let baseUrl = "";
	const server = createServer((incoming, response) => {
		void readRequest(incoming)
			.then((request) => handleRequest(state, request, response, baseUrl))
			.catch(() => {
				if (!response.headersSent) response.writeHead(500).end();
			});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address() as AddressInfo;
	baseUrl = `http://127.0.0.1:${address.port}`;
	const target = { url: baseUrl, workspace: "e1-lifecycle-integration" };
	state.items = makeDraft(target).items.map((item) => ({
		id: item.id,
		dataset_id: datasetId,
		source: "sdk",
		data: { input, expected_output: expectedOutput },
	}));
	return {
		target,
		state,
		async close() {
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()));
			});
		},
	};
}

function makeDraft(target: EvaluationTarget): EvaluationDatasetSnapshotDraft {
	const itemIds = [uuidV7("lifecycle-item-1"), uuidV7("lifecycle-item-2")];
	return {
		schemaVersion: 1,
		target,
		datasetId,
		datasetName,
		projectId,
		projectName,
		versionId,
		versionHash,
		itemsTotal: itemIds.length,
		itemIds,
		items: itemIds.map((id) => ({
			id,
			data: { input, expected_output: expectedOutput },
			validation: { kind: "valid", input, expectedOutput },
		})),
	};
}

async function readRequest(request: IncomingMessage): Promise<FauxRequest> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(Buffer.from(chunk));
	const raw = Buffer.concat(chunks).toString("utf8");
	return {
		method: request.method ?? "",
		path: request.url ?? "/",
		body: raw.length === 0 ? undefined : (JSON.parse(raw) as unknown),
	};
}

function handleRequest(state: FauxState, request: FauxRequest, response: ServerResponse, baseUrl: string): void {
	const url = new URL(request.path, baseUrl);
	const path = url.pathname;
	if (request.method === "GET" && path === `/api/v1/private/datasets/${datasetId}`) {
		sendJson(response, 200, { id: datasetId, name: datasetName, project_id: projectId });
		return;
	}
	if (request.method === "GET" && path === `/api/v1/private/projects/${projectId}`) {
		sendJson(response, 200, { id: projectId, name: projectName });
		return;
	}
	if (request.method === "GET" && path === `/api/v1/private/datasets/${datasetId}/versions`) {
		const page = Number(url.searchParams.get("page"));
		sendJson(response, 200, {
			content: page === 1 ? [versionRecord(state.items.length)] : [],
			page,
			size: 100,
			total: 1,
		});
		return;
	}
	if (
		request.method === "GET" &&
		path === `/api/v1/private/datasets/${datasetId}/versions/hash/${encodeURIComponent(versionHash)}`
	) {
		sendJson(response, 200, versionRecord(state.items.length));
		return;
	}
	if (request.method === "GET" && path === `/api/v1/private/datasets/${datasetId}/items`) {
		const page = Number(url.searchParams.get("page"));
		const size = Number(url.searchParams.get("size"));
		const content = state.items.slice((page - 1) * size, page * size);
		sendJson(response, 200, {
			content,
			page,
			size: content.length,
			total: state.items.length,
			columns: [],
			sortable_by: [],
		});
		return;
	}
	const experimentPath = /^\/api\/v1\/private\/experiments\/([^/]+)$/.exec(path);
	if (request.method === "GET" && experimentPath) {
		if (!state.experiment) {
			response.writeHead(404).end();
			return;
		}
		sendJson(response, 200, { ...state.experiment, items_count: state.items.length });
		return;
	}
	if (request.method === "PATCH" && experimentPath) {
		if (!state.experiment || !isRecord(request.body) || typeof request.body.status !== "string") {
			response.writeHead(404).end();
			return;
		}
		state.patchStatuses.push(request.body.status);
		state.experiment.status = request.body.status;
		state.events.push(`experiment_finalize:${request.body.status}`);
		response.writeHead(204).end();
		return;
	}
	if (request.method === "POST" && path === "/api/v1/private/experiments") {
		if (!isRecord(request.body)) throw new Error("Experiment body is invalid");
		state.experiment = {
			id: request.body.id,
			name: request.body.name,
			dataset_id: datasetId,
			dataset_name: request.body.dataset_name,
			project_id: request.body.project_id,
			dataset_version_id: request.body.dataset_version_id,
			status: request.body.status,
			metadata: request.body.metadata,
		};
		state.events.push("experiment_create");
		response.writeHead(201, { location: `${baseUrl}${path}/${String(request.body.id)}` }).end();
		return;
	}
	const tracePath = /^\/api\/v1\/private\/traces\/([^/]+)$/.exec(path);
	if (request.method === "GET" && tracePath) {
		const trace = state.traces.get(tracePath[1] ?? "");
		if (!trace) {
			response.writeHead(404).end();
			return;
		}
		sendJson(response, 200, trace);
		return;
	}
	if (request.method === "POST" && path === "/api/v1/private/traces") {
		const body = request.body;
		if (
			!isRecord(body) ||
			typeof body.id !== "string" ||
			typeof body.name !== "string" ||
			typeof body.start_time !== "string" ||
			!isRecord(body.input) ||
			!isRecord(body.output) ||
			!isRecord(body.metadata)
		)
			throw new Error("Trace body is invalid");
		const traceId = body.id;
		const datasetItemId =
			isRecord(body.input) && typeof body.input.dataset_item_id === "string" ? body.input.dataset_item_id : "";
		state.traces.set(traceId, {
			id: traceId,
			project_id: projectId,
			name: body.name,
			start_time: body.start_time,
			input: body.input,
			output: body.output,
			metadata: body.metadata,
			created_by: "lifecycle-fixture-author",
			feedback_scores: [],
		});
		state.events.push(`trace:${datasetItemId}`);
		response.writeHead(201, { location: `${baseUrl}${path}/${traceId}` }).end();
		return;
	}
	const scorePath = /^\/api\/v1\/private\/traces\/([^/]+)\/feedback-scores$/.exec(path);
	if (request.method === "PUT" && scorePath) {
		const trace = state.traces.get(scorePath[1] ?? "");
		if (!trace || !isRecord(request.body)) {
			response.writeHead(404).end();
			return;
		}
		const body = request.body;
		trace.feedback_scores = [
			{
				name: body.name,
				value: body.value,
				source: body.source,
				reason: body.reason,
				created_by: "lifecycle-fixture-author",
				value_by_author: {
					"lifecycle-fixture-author": { value: body.value, source: body.source, reason: body.reason },
				},
			},
		];
		const dataItemId =
			isRecord(trace.input) && typeof trace.input.dataset_item_id === "string" ? trace.input.dataset_item_id : "";
		state.events.push(`score:${dataItemId}`);
		response.writeHead(204).end();
		return;
	}
	const experimentItemPath = /^\/api\/v1\/private\/experiments\/items\/([^/]+)$/.exec(path);
	if (request.method === "GET" && experimentItemPath) {
		const item = state.experimentItems.get(experimentItemPath[1] ?? "");
		if (!item) {
			response.writeHead(404).end();
			return;
		}
		sendJson(response, 200, item);
		return;
	}
	if (request.method === "POST" && path === "/api/v1/private/experiments/items") {
		if (!isRecord(request.body) || !Array.isArray(request.body.experiment_items))
			throw new Error("Experiment-item body is invalid");
		const item = request.body.experiment_items[0];
		if (!isRecord(item) || typeof item.id !== "string") throw new Error("Experiment-item row is invalid");
		state.experimentItems.set(item.id, item);
		state.events.push(`item:${String(item.dataset_item_id)}`);
		response.writeHead(204).end();
		return;
	}
	response.writeHead(404).end();
}

function versionRecord(itemsTotal: number): Record<string, unknown> {
	return {
		id: versionId,
		dataset_id: datasetId,
		version_hash: versionHash,
		version_name: "fixed",
		items_total: itemsTotal,
	};
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
	response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function uuidV7(label: string): string {
	const suffix = createHash("sha256").update(label).digest("hex").slice(0, 12);
	return `00000000-0000-7000-8000-${suffix}`;
}
