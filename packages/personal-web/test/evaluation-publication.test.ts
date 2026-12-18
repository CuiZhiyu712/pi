import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EvaluationTaskSetPublisher } from "../src/evaluation/publication.ts";
import { EvaluationTaskSetPublicationStore } from "../src/evaluation/publication-store.ts";
import { EvaluationSnapshotStore } from "../src/evaluation/snapshot-store.ts";
import { EvaluationTaskSetStore } from "../src/evaluation/task-set.ts";
import type { EvaluationTarget, EvaluationTaskSetSample } from "../src/evaluation/types.ts";
import { EvaluationWriteClaimStore } from "../src/evaluation/write-claims.ts";
import { OpikEvaluationWriteClient } from "../src/platforms/opik-evaluation-write.ts";

const project = { id: "019a1234-5678-7000-8000-000000000001", name: "evaluation-project" };
const versionId = "019a1234-5678-7000-8000-000000000002";
const versionHash = "first-publication-version";

interface FauxRequest {
	method: string;
	path: string;
	body: unknown;
}

interface FauxState {
	project: { id: string; name: string };
	projectRetrieveMode: "normal" | "stall";
	dataset: Record<string, unknown> | null;
	versions: Record<string, unknown>[];
	itemsByVersionHash: Map<string, Record<string, unknown>[]>;
	datasetMode: "normal" | "saved_disconnect" | "not_saved_disconnect" | "saved_stall";
	itemsMode: "normal" | "saved_disconnect" | "not_saved_disconnect" | "partial" | "no_version" | "saved_stall";
	lastItemBody: unknown;
	versionReadbackOverride: Record<string, unknown> | null;
}

interface FauxOpikFixture {
	target: EvaluationTarget;
	requests: FauxRequest[];
	state: FauxState;
	projectRetrieveStarted: Promise<void>;
	datasetMutationStarted: Promise<void>;
	itemsMutationStarted: Promise<void>;
	close(): Promise<void>;
}

async function startFauxOpik(): Promise<FauxOpikFixture> {
	const state: FauxState = {
		project,
		projectRetrieveMode: "normal",
		dataset: null,
		versions: [],
		itemsByVersionHash: new Map(),
		datasetMode: "normal",
		itemsMode: "normal",
		lastItemBody: null,
		versionReadbackOverride: null,
	};
	const requests: FauxRequest[] = [];
	const projectRetrieveStarted = Promise.withResolvers<void>();
	const datasetMutationStarted = Promise.withResolvers<void>();
	const itemsMutationStarted = Promise.withResolvers<void>();
	let baseUrl = "";
	const server = createServer((incoming, response) => {
		void readRequest(incoming)
			.then((request) => {
				requests.push(request);
				return handleRequest(
					state,
					request,
					response,
					baseUrl,
					() => projectRetrieveStarted.resolve(),
					() => datasetMutationStarted.resolve(),
					() => itemsMutationStarted.resolve(),
				);
			})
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
	return {
		target: { url: baseUrl, workspace: "publication-test" },
		requests,
		state,
		projectRetrieveStarted: projectRetrieveStarted.promise,
		datasetMutationStarted: datasetMutationStarted.promise,
		itemsMutationStarted: itemsMutationStarted.promise,
		async close() {
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()));
			});
		},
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

function handleRequest(
	state: FauxState,
	request: FauxRequest,
	response: ServerResponse,
	baseUrl: string,
	onProjectRetrieve: () => void,
	onDatasetMutation: () => void,
	onItemsMutation: () => void,
): void {
	const url = new URL(request.path, baseUrl);
	const path = url.pathname;
	if (request.method === "POST" && path === "/api/v1/private/projects/retrieve") {
		onProjectRetrieve();
		if (state.projectRetrieveMode === "stall") {
			response.writeHead(200, { "content-type": "application/json" });
			response.write("{");
			response.flushHeaders();
			return;
		}
		if (isRecord(request.body) && request.body.name === state.project.name) sendJson(response, 200, state.project);
		else sendJson(response, 404, {});
		return;
	}
	if (request.method === "GET" && path === `/api/v1/private/projects/${state.project.id}`) {
		sendJson(response, 200, state.project);
		return;
	}
	if (request.method === "GET" && /^\/api\/v1\/private\/datasets\/[^/]+$/.test(path)) {
		if (state.dataset && state.dataset.id === path.split("/").at(-1)) sendJson(response, 200, state.dataset);
		else sendJson(response, 404, {});
		return;
	}
	if (request.method === "POST" && path === "/api/v1/private/datasets") {
		onDatasetMutation();
		if (state.datasetMode === "saved_disconnect") state.dataset = datasetFromBody(request.body);
		if (state.datasetMode === "saved_stall") {
			state.dataset = datasetFromBody(request.body);
			response.writeHead(201, { location: `${baseUrl}/api/v1/private/datasets/${state.dataset.id}` });
			response.write("pending");
			response.flushHeaders();
			return;
		}
		if (state.datasetMode !== "normal") {
			response.destroy();
			return;
		}
		state.dataset = datasetFromBody(request.body);
		response.writeHead(201, { location: `${baseUrl}/api/v1/private/datasets/${state.dataset.id}` }).end();
		return;
	}
	if (request.method === "GET" && path === `/api/v1/private/datasets/${datasetIdFromState(state)}/versions`) {
		const pageNumber = Number(url.searchParams.get("page"));
		sendJson(response, 200, page(state.versions, pageNumber, 100));
		return;
	}
	const hashPath = /^\/api\/v1\/private\/datasets\/([^/]+)\/versions\/hash\/([^/]+)$/.exec(path);
	if (request.method === "GET" && hashPath) {
		const hash = decodeURIComponent(hashPath[2] ?? "");
		const version = state.versions.find((item) => item.version_hash === hash);
		if (state.versionReadbackOverride) sendJson(response, 200, state.versionReadbackOverride);
		else if (version) sendJson(response, 200, version);
		else sendJson(response, 404, {});
		return;
	}
	const itemsPath = /^\/api\/v1\/private\/datasets\/([^/]+)\/items$/.exec(path);
	if (request.method === "GET" && itemsPath) {
		const hash = url.searchParams.get("version") ?? "";
		const rows = state.itemsByVersionHash.get(hash) ?? [];
		const pageNumber = Number(url.searchParams.get("page"));
		const content = rows.slice((pageNumber - 1) * 25, pageNumber * 25);
		sendJson(response, 200, {
			content,
			page: pageNumber,
			size: content.length,
			total: rows.length,
			columns: [],
			sortable_by: [],
		});
		return;
	}
	if (request.method === "PUT" && path === "/api/v1/private/datasets/items") {
		state.lastItemBody = request.body;
		if (state.itemsMode === "saved_stall") {
			saveItemBody(state, request.body, true);
			onItemsMutation();
			return;
		}
		if (state.itemsMode === "saved_disconnect") saveItemBody(state, request.body, true);
		if (state.itemsMode === "partial") saveItemBody(state, request.body, false);
		if (state.itemsMode === "normal") saveItemBody(state, request.body, true);
		if (state.itemsMode === "no_version") saveItemBody(state, request.body, false, false);
		if (state.itemsMode !== "normal" && state.itemsMode !== "partial" && state.itemsMode !== "no_version") {
			response.destroy();
			return;
		}
		response.writeHead(204).end();
		return;
	}
	response.writeHead(404).end();
}

function datasetFromBody(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) throw new Error("Expected dataset create DTO");
	return { id: value.id, name: value.name, project_id: value.project_id, description: value.description };
}

function saveItemBody(state: FauxState, value: unknown, complete: boolean, createVersion = true): void {
	if (!isRecord(value) || !Array.isArray(value.items)) throw new Error("Expected dataset items DTO");
	const items = value.items.filter(isRecord);
	const visible = complete ? items : items.slice(0, 1);
	const rows = visible.map((item) => {
		const row: Record<string, unknown> = {
			id: item.id,
			dataset_id: value.dataset_id,
			source: item.source,
			data: item.data,
		};
		if (item.trace_id !== null && item.trace_id !== undefined) row.trace_id = item.trace_id;
		if (item.span_id !== null && item.span_id !== undefined) row.span_id = item.span_id;
		return row;
	});
	state.itemsByVersionHash.set(versionHash, rows);
	state.versions = createVersion ? [version(state.dataset?.id, rows.length)] : [];
}

function datasetIdFromState(state: FauxState): string {
	return typeof state.dataset?.id === "string" ? state.dataset.id : "missing";
}

function version(datasetId: unknown, itemsTotal: number): Record<string, unknown> {
	return {
		id: versionId,
		dataset_id: datasetId,
		version_hash: versionHash,
		version_name: "first",
		items_total: itemsTotal,
	};
}

function page(content: unknown[], pageNumber: number, size: number): Record<string, unknown> {
	return { content, page: pageNumber, size, total: content.length };
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
	response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function temporaryAgentDir(): Promise<{ agentDir: string; dispose: () => Promise<void> }> {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-publication-"));
	return { agentDir, dispose: () => rm(agentDir, { recursive: true, force: true }) };
}

async function createTaskSet(agentDir: string) {
	return new EvaluationTaskSetStore(agentDir).create({
		schemaVersion: 1,
		name: "private manual name",
		samples: [
			{ sampleId: "sample-a", input: "first question", expectedOutput: "first answer" },
			{ sampleId: "sample-b", input: "second question", expectedOutput: "second answer" },
		],
	});
}

function largeRequestSamples(): EvaluationTaskSetSample[] {
	const sampleCount = 200;
	const maximumTaskSetBytes = 8 * 1024 * 1024 - 512;
	let minimumFieldLength = 3000;
	let maximumFieldLength = 4000;
	let selected: EvaluationTaskSetSample[] = [];
	while (minimumFieldLength <= maximumFieldLength) {
		const fieldLength = Math.floor((minimumFieldLength + maximumFieldLength) / 2);
		const samples = Array.from({ length: sampleCount }, (_, index) => ({
			sampleId: `sample-${index}`,
			input: "\u0000".repeat(fieldLength),
			expectedOutput: "\u0000".repeat(fieldLength),
		}));
		const size = Buffer.byteLength(JSON.stringify({ schemaVersion: 1, name: "large request", samples }), "utf8");
		if (size <= maximumTaskSetBytes) {
			selected = samples;
			minimumFieldLength = fieldLength + 1;
		} else {
			maximumFieldLength = fieldLength - 1;
		}
	}
	return selected;
}

async function filesIn(directory: string): Promise<string[]> {
	try {
		return await readdir(directory);
	} catch (error) {
		if (isRecord(error) && error.code === "ENOENT") return [];
		throw error;
	}
}

async function installRemoteDataset(
	agentDir: string,
	fixture: FauxOpikFixture,
	taskSet: Awaited<ReturnType<typeof createTaskSet>>,
	dataChange?: (sample: EvaluationTaskSetSample, index: number) => Record<string, unknown>,
	metadataMode: "omit_both" | "omit_trace" | "omit_span" | "explicit_nulls" = "omit_both",
): Promise<void> {
	const { intent } = await new EvaluationTaskSetPublicationStore(agentDir).createIntent(
		taskSet,
		fixture.target,
		project,
	);
	fixture.state.dataset = {
		id: intent.datasetId,
		name: intent.datasetName,
		project_id: intent.projectId,
		description: `personal-agent:task-set:v1:${taskSet.taskSetId}`,
	};
	fixture.state.versions = [version(intent.datasetId, taskSet.samples.length)];
	fixture.state.itemsByVersionHash.set(
		versionHash,
		taskSet.samples.map((sample, index) => {
			const row: Record<string, unknown> = {
				id: intent.rowIds[index],
				dataset_id: intent.datasetId,
				source: "sdk",
				data: dataChange
					? dataChange(sample, index)
					: {
							sample_id: sample.sampleId,
							input: sample.input,
							expected_output: sample.expectedOutput,
						},
			};
			if (metadataMode === "omit_span" || metadataMode === "explicit_nulls") row.trace_id = null;
			if (metadataMode === "omit_trace" || metadataMode === "explicit_nulls") row.span_id = null;
			return row;
		}),
	);
}

function completePartialItems(state: FauxState): void {
	if (
		!isRecord(state.lastItemBody) ||
		!Array.isArray(state.lastItemBody.items) ||
		typeof state.dataset?.id !== "string"
	)
		throw new Error("The faux fixture has no saved item request");
	const rows = state.lastItemBody.items.filter(isRecord).map((item) => ({
		id: item.id,
		dataset_id: state.dataset?.id,
		source: item.source,
		data: item.data,
		trace_id: item.trace_id,
		span_id: item.span_id,
	}));
	state.itemsByVersionHash.set(versionHash, rows);
	state.versions = [version(state.dataset.id, rows.length)];
}

function publisherInput(taskSetId: string, fixture: FauxOpikFixture, signal = new AbortController().signal) {
	return { taskSetId, target: fixture.target, projectName: project.name, signal };
}

function mutationRequests(fixture: FauxOpikFixture): FauxRequest[] {
	return fixture.requests.filter(
		(request) =>
			(request.method === "POST" && request.path === "/api/v1/private/datasets") ||
			(request.method === "PUT" && request.path === "/api/v1/private/datasets/items"),
	);
}

test("publishes one manually authored task set and reuses its verified receipt", async () => {
	const temporary = await temporaryAgentDir();
	const fixture = await startFauxOpik();
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		const publisher = new EvaluationTaskSetPublisher(temporary.agentDir);
		const result = await publisher.publish(publisherInput(taskSet.taskSetId, fixture));
		assert.equal(result.kind, "published");
		if (result.kind !== "published") throw new Error("Expected publication receipt");
		assert.equal(result.receipt.taskSetId, taskSet.taskSetId);
		assert.equal(result.receipt.itemsTotal, taskSet.samples.length);
		assert.equal(
			fixture.requests.filter((request) => request.method === "POST" && request.path.endsWith("/projects/retrieve"))
				.length,
			1,
		);
		assert.equal(mutationRequests(fixture).length, 2);
		assert.equal(mutationRequests(fixture).filter((request) => request.method === "POST").length, 1);
		assert.equal(mutationRequests(fixture).filter((request) => request.method === "PUT").length, 1);
		assert.equal(
			fixture.requests.some((request) => /experiments|traces|feedback-scores/.test(request.path)),
			false,
		);
		assert.notEqual(new URL(fixture.target.url).port, "5173");
		assert.notEqual(new URL(fixture.target.url).port, "8081");
		const itemRequest = mutationRequests(fixture).find((request) => request.method === "PUT");
		assert.ok(itemRequest && isRecord(itemRequest.body) && Array.isArray(itemRequest.body.items));
		assert.deepEqual(
			itemRequest.body.items.map((item) => (isRecord(item) ? item.data : undefined)),
			taskSet.samples.map((sample) => ({
				sample_id: sample.sampleId,
				input: sample.input,
				expected_output: sample.expectedOutput,
			})),
		);
		const receipt = await new EvaluationTaskSetPublicationStore(temporary.agentDir).readReceipt(taskSet);
		assert.deepEqual(receipt, result.receipt);
		const snapshot = await new EvaluationSnapshotStore(join(temporary.agentDir, "snapshots")).read(
			result.receipt.snapshotId,
		);
		assert.equal(snapshot?.contentHash, result.receipt.snapshotContentHash);
		const requestCount = fixture.requests.length;
		const repeated = await new EvaluationTaskSetPublisher(temporary.agentDir).publish(
			publisherInput(taskSet.taskSetId, fixture),
		);
		assert.deepEqual(repeated, result);
		assert.equal(fixture.requests.length, requestCount);
	} finally {
		await fixture.close();
		await temporary.dispose();
	}
});

test("reconcile never creates a missing dataset and reports the next explicit publish stage", async () => {
	const temporary = await temporaryAgentDir();
	const fixture = await startFauxOpik();
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		const result = await new EvaluationTaskSetPublisher(temporary.agentDir).reconcile(
			publisherInput(taskSet.taskSetId, fixture),
		);
		assert.deepEqual(result, { kind: "awaiting_explicit_publish", stage: "dataset" });
		const intent = await new EvaluationTaskSetPublicationStore(temporary.agentDir).readIntent(taskSet);
		assert.ok(intent);
		fixture.state.dataset = {
			id: intent.datasetId,
			name: intent.datasetName,
			project_id: intent.projectId,
			description: `personal-agent:task-set:v1:${taskSet.taskSetId}`,
		};
		const nextStage = await new EvaluationTaskSetPublisher(temporary.agentDir).reconcile(
			publisherInput(taskSet.taskSetId, fixture),
		);
		assert.deepEqual(nextStage, { kind: "awaiting_explicit_publish", stage: "items" });
		assert.equal(mutationRequests(fixture).length, 0);
		assert.equal(fixture.requests.filter((request) => request.path.endsWith("/projects/retrieve")).length, 2);
		const claims = join(temporary.agentDir, "platforms", "opik", "evaluations", "write-claims");
		assert.equal((await readdir(claims)).length, 2, "only the verified dataset has local claim markers");
	} finally {
		await fixture.close();
		await temporary.dispose();
	}
});

test("an exact project lookup miss stops before dataset creation", async () => {
	const temporary = await temporaryAgentDir();
	const fixture = await startFauxOpik();
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		await assert.rejects(
			new EvaluationTaskSetPublisher(temporary.agentDir).publish({
				...publisherInput(taskSet.taskSetId, fixture),
				projectName: "missing-project",
			}),
			/project|identity/i,
		);
		assert.equal(fixture.requests.filter((request) => request.method === "POST").length, 1);
		assert.equal(mutationRequests(fixture).length, 0);
		assert.deepEqual(await filesIn(join(temporary.agentDir, "platforms", "opik", "evaluations", "publications")), []);
	} finally {
		await fixture.close();
		await temporary.dispose();
	}
});

test("a saved item write with a lost response is reconciled without another PUT", async () => {
	const temporary = await temporaryAgentDir();
	const fixture = await startFauxOpik();
	fixture.state.itemsMode = "saved_disconnect";
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		const publisher = new EvaluationTaskSetPublisher(temporary.agentDir);
		const first = await publisher.publish(publisherInput(taskSet.taskSetId, fixture));
		assert.deepEqual(first, { kind: "outcome_unknown", stage: "items" });
		assert.equal(mutationRequests(fixture).filter((request) => request.method === "PUT").length, 1);
		fixture.state.itemsMode = "normal";
		const reconciled = await new EvaluationTaskSetPublisher(temporary.agentDir).reconcile(
			publisherInput(taskSet.taskSetId, fixture),
		);
		assert.equal(reconciled.kind, "published");
		assert.equal(mutationRequests(fixture).filter((request) => request.method === "PUT").length, 1);
	} finally {
		await fixture.close();
		await temporary.dispose();
	}
});

test("a missing result after a lost item write remains unknown and cannot be resent", async () => {
	const temporary = await temporaryAgentDir();
	const fixture = await startFauxOpik();
	fixture.state.itemsMode = "not_saved_disconnect";
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		const publisher = new EvaluationTaskSetPublisher(temporary.agentDir);
		const first = await publisher.publish(publisherInput(taskSet.taskSetId, fixture));
		assert.deepEqual(first, { kind: "outcome_unknown", stage: "items" });
		const second = await publisher.reconcile(publisherInput(taskSet.taskSetId, fixture));
		assert.deepEqual(second, { kind: "outcome_unknown", stage: "items" });
		const third = await publisher.publish(publisherInput(taskSet.taskSetId, fixture));
		assert.deepEqual(third, { kind: "outcome_unknown", stage: "items" });
		assert.equal(mutationRequests(fixture).filter((request) => request.method === "PUT").length, 1);
	} finally {
		await fixture.close();
		await temporary.dispose();
	}
});

test("an existing dataset with no items claim can be verified without remote mutation", async () => {
	const temporary = await temporaryAgentDir();
	const fixture = await startFauxOpik();
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		await installRemoteDataset(temporary.agentDir, fixture, taskSet);
		const result = await new EvaluationTaskSetPublisher(temporary.agentDir).publish(
			publisherInput(taskSet.taskSetId, fixture),
		);
		assert.equal(result.kind, "published");
		assert.equal(mutationRequests(fixture).length, 0);
	} finally {
		await fixture.close();
		await temporary.dispose();
	}
});

test("dataset-item readback accepts independently omitted trace and span IDs and explicit nulls", async () => {
	for (const metadataMode of ["omit_trace", "omit_span", "explicit_nulls"] as const) {
		const temporary = await temporaryAgentDir();
		const fixture = await startFauxOpik();
		try {
			const taskSet = await createTaskSet(temporary.agentDir);
			await installRemoteDataset(temporary.agentDir, fixture, taskSet, undefined, metadataMode);
			const result = await new EvaluationTaskSetPublisher(temporary.agentDir).publish(
				publisherInput(taskSet.taskSetId, fixture),
			);
			assert.equal(result.kind, "published");
			if (result.kind === "published")
				assert.deepEqual(
					await new EvaluationTaskSetPublicationStore(temporary.agentDir).readReceipt(taskSet),
					result.receipt,
				);
		} finally {
			await fixture.close();
			await temporary.dispose();
		}
	}
});

test("dataset-item readback rejects every non-null trace and span value", async () => {
	for (const field of ["trace_id", "span_id"] as const) {
		for (const value of ["", false, 0, {}, "019a1234-5678-7000-8000-000000000096"] as const) {
			const temporary = await temporaryAgentDir();
			const fixture = await startFauxOpik();
			try {
				const taskSet = await createTaskSet(temporary.agentDir);
				await installRemoteDataset(temporary.agentDir, fixture, taskSet);
				const originalRows = fixture.state.itemsByVersionHash.get(versionHash);
				assert.ok(originalRows?.[0]);
				const rows = [...originalRows];
				const first = rows[0];
				assert.ok(first);
				rows[0] = { ...first, [field]: value };
				fixture.state.itemsByVersionHash.set(versionHash, rows);
				await assert.rejects(
					new EvaluationTaskSetPublisher(temporary.agentDir).publish(publisherInput(taskSet.taskSetId, fixture)),
					/trace metadata/i,
				);
				assert.deepEqual(await filesIn(join(temporary.agentDir, "snapshots")), []);
				assert.equal(await new EvaluationTaskSetPublicationStore(temporary.agentDir).readReceipt(taskSet), null);
			} finally {
				await fixture.close();
				await temporary.dispose();
			}
		}
	}
});

test("concurrent publishers share intent IDs and send each remote mutation at most once", async () => {
	const temporary = await temporaryAgentDir();
	const fixture = await startFauxOpik();
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		const left = new EvaluationTaskSetPublisher(temporary.agentDir);
		const right = new EvaluationTaskSetPublisher(temporary.agentDir);
		const results = await Promise.all([
			left.publish(publisherInput(taskSet.taskSetId, fixture)),
			right.publish(publisherInput(taskSet.taskSetId, fixture)),
		]);
		assert.equal(mutationRequests(fixture).filter((request) => request.method === "POST").length, 1);
		assert.equal(mutationRequests(fixture).filter((request) => request.method === "PUT").length, 1);
		const intent = await new EvaluationTaskSetPublicationStore(temporary.agentDir).readIntent(taskSet);
		assert.ok(intent);
		const datasetRequest = mutationRequests(fixture).find((request) => request.method === "POST");
		const itemsRequest = mutationRequests(fixture).find((request) => request.method === "PUT");
		assert.ok(datasetRequest && isRecord(datasetRequest.body));
		assert.ok(itemsRequest && isRecord(itemsRequest.body) && Array.isArray(itemsRequest.body.items));
		assert.equal(datasetRequest.body.id, intent.datasetId);
		assert.equal(datasetRequest.body.name, `pa-eval-${taskSet.taskSetId}`);
		assert.equal(datasetRequest.body.name === taskSet.name, false);
		assert.deepEqual(
			itemsRequest.body.items.map((item) => (isRecord(item) ? item.id : undefined)),
			intent.rowIds,
		);
		assert.ok(results.some((result) => result.kind === "published" || result.kind === "outcome_unknown"));
		const final = await left.reconcile(publisherInput(taskSet.taskSetId, fixture));
		assert.equal(final.kind, "published");
		assert.equal(mutationRequests(fixture).length, 2);
	} finally {
		await fixture.close();
		await temporary.dispose();
	}
});

test("a persisted dataset write is read back while an unsaved write remains unknown", async () => {
	for (const mode of ["saved_disconnect", "not_saved_disconnect"] as const) {
		const temporary = await temporaryAgentDir();
		const fixture = await startFauxOpik();
		fixture.state.datasetMode = mode;
		try {
			const taskSet = await createTaskSet(temporary.agentDir);
			const publisher = new EvaluationTaskSetPublisher(temporary.agentDir);
			const first = await publisher.publish(publisherInput(taskSet.taskSetId, fixture));
			assert.deepEqual(first, { kind: "outcome_unknown", stage: "dataset" });
			fixture.state.datasetMode = "normal";
			const second = await publisher.reconcile(publisherInput(taskSet.taskSetId, fixture));
			assert.equal(second.kind, mode === "saved_disconnect" ? "awaiting_explicit_publish" : "outcome_unknown");
			assert.equal(mutationRequests(fixture).filter((request) => request.method === "POST").length, 1);
			assert.equal(mutationRequests(fixture).filter((request) => request.method === "PUT").length, 0);
			const repeated = await publisher.publish(publisherInput(taskSet.taskSetId, fixture));
			if (mode === "not_saved_disconnect") assert.deepEqual(repeated, { kind: "outcome_unknown", stage: "dataset" });
			assert.equal(mutationRequests(fixture).filter((request) => request.method === "POST").length, 1);
		} finally {
			await fixture.close();
			await temporary.dispose();
		}
	}
});

test("a 204 with partial items never publishes a snapshot and read-only reconcile can finish that version", async () => {
	const temporary = await temporaryAgentDir();
	const fixture = await startFauxOpik();
	fixture.state.itemsMode = "partial";
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		const publisher = new EvaluationTaskSetPublisher(temporary.agentDir);
		await assert.rejects(publisher.publish(publisherInput(taskSet.taskSetId, fixture)), /item count|missing|row/i);
		assert.deepEqual(await filesIn(join(temporary.agentDir, "snapshots")), []);
		assert.deepEqual(await filesIn(join(temporary.agentDir, "platforms", "opik", "evaluations", "publications")), [
			`${taskSet.taskSetId}.intent.json`,
		]);
		completePartialItems(fixture.state);
		fixture.state.itemsMode = "normal";
		const result = await publisher.reconcile(publisherInput(taskSet.taskSetId, fixture));
		assert.equal(result.kind, "published");
		assert.equal(mutationRequests(fixture).filter((request) => request.method === "PUT").length, 1);
	} finally {
		await fixture.close();
		await temporary.dispose();
	}
});

test("same-version content drift stays unconfirmed and cannot publish a snapshot", async () => {
	const temporary = await temporaryAgentDir();
	const fixture = await startFauxOpik();
	fixture.state.itemsMode = "partial";
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		const publisher = new EvaluationTaskSetPublisher(temporary.agentDir);
		await assert.rejects(publisher.publish(publisherInput(taskSet.taskSetId, fixture)), /item count|missing|row/i);
		completePartialItems(fixture.state);
		const originalRows = fixture.state.itemsByVersionHash.get(versionHash);
		assert.ok(originalRows);
		const first = originalRows[0];
		assert.ok(first && isRecord(first.data));
		const changedRows = [...originalRows];
		changedRows[0] = {
			...first,
			data: { ...first.data, expected_output: "changed after first read" },
		};
		fixture.state.itemsByVersionHash.set(versionHash, changedRows);
		await assert.rejects(publisher.reconcile(publisherInput(taskSet.taskSetId, fixture)), /data|manual/i);
		assert.deepEqual(await filesIn(join(temporary.agentDir, "snapshots")), []);
		assert.equal(mutationRequests(fixture).filter((request) => request.method === "PUT").length, 1);
	} finally {
		await fixture.close();
		await temporary.dispose();
	}
});

test("a 204 without a visible version can later be reconciled without another item PUT", async () => {
	const temporary = await temporaryAgentDir();
	const fixture = await startFauxOpik();
	fixture.state.itemsMode = "no_version";
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		const result = await new EvaluationTaskSetPublisher(temporary.agentDir).publish(
			publisherInput(taskSet.taskSetId, fixture),
		);
		assert.deepEqual(result, { kind: "outcome_unknown", stage: "items" });
		assert.equal(mutationRequests(fixture).filter((request) => request.method === "PUT").length, 1);
		assert.deepEqual(await filesIn(join(temporary.agentDir, "snapshots")), []);
		completePartialItems(fixture.state);
		const reconciled = await new EvaluationTaskSetPublisher(temporary.agentDir).reconcile(
			publisherInput(taskSet.taskSetId, fixture),
		);
		assert.equal(reconciled.kind, "published");
		assert.equal(mutationRequests(fixture).filter((request) => request.method === "PUT").length, 1);
	} finally {
		await fixture.close();
		await temporary.dispose();
	}
});

test("cancellation prevents new work and never resends a claimed dataset or items mutation", async () => {
	const temporary = await temporaryAgentDir();
	const fixture = await startFauxOpik();
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		const cancelled = new AbortController();
		cancelled.abort();
		await assert.rejects(
			new EvaluationTaskSetPublisher(temporary.agentDir).publish(
				publisherInput(taskSet.taskSetId, fixture, cancelled.signal),
			),
			/cancel/i,
		);
		assert.equal(fixture.requests.length, 0);

		fixture.state.projectRetrieveMode = "stall";
		const active = new AbortController();
		const pending = new EvaluationTaskSetPublisher(temporary.agentDir).publish(
			publisherInput(taskSet.taskSetId, fixture, active.signal),
		);
		await fixture.projectRetrieveStarted;
		active.abort();
		await assert.rejects(pending, /cancel/i);
		assert.equal(mutationRequests(fixture).length, 0);

		fixture.state.projectRetrieveMode = "normal";
		fixture.state.datasetMode = "saved_stall";
		const writeController = new AbortController();
		const pendingWrite = new EvaluationTaskSetPublisher(temporary.agentDir).publish(
			publisherInput(taskSet.taskSetId, fixture, writeController.signal),
		);
		await fixture.datasetMutationStarted;
		writeController.abort();
		assert.deepEqual(await pendingWrite, { kind: "outcome_unknown", stage: "dataset" });
		fixture.state.datasetMode = "normal";
		assert.deepEqual(
			await new EvaluationTaskSetPublisher(temporary.agentDir).reconcile(publisherInput(taskSet.taskSetId, fixture)),
			{ kind: "awaiting_explicit_publish", stage: "items" },
		);
		assert.equal(mutationRequests(fixture).filter((request) => request.method === "POST").length, 1);
		assert.equal(mutationRequests(fixture).filter((request) => request.method === "PUT").length, 0);

		fixture.state.itemsMode = "saved_stall";
		const itemsController = new AbortController();
		const pendingItems = new EvaluationTaskSetPublisher(temporary.agentDir).publish(
			publisherInput(taskSet.taskSetId, fixture, itemsController.signal),
		);
		await fixture.itemsMutationStarted;
		itemsController.abort();
		assert.deepEqual(await pendingItems, { kind: "outcome_unknown", stage: "items" });
		fixture.state.itemsMode = "normal";
		const completed = await new EvaluationTaskSetPublisher(temporary.agentDir).reconcile(
			publisherInput(taskSet.taskSetId, fixture),
		);
		assert.equal(completed.kind, "published");
		assert.equal(mutationRequests(fixture).filter((request) => request.method === "PUT").length, 1);
	} finally {
		await fixture.close();
		await temporary.dispose();
	}
});

test("cancellation after matching dataset read and claim read does not create a local claim", async () => {
	const temporary = await temporaryAgentDir();
	const fixture = await startFauxOpik();
	const reached = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const originalRead = EvaluationWriteClaimStore.prototype.read;
	let paused = false;
	EvaluationWriteClaimStore.prototype.read = async function (operationId) {
		const result = await originalRead.call(this, operationId);
		if (!paused) {
			paused = true;
			reached.resolve();
			await resume.promise;
		}
		return result;
	};
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		await installRemoteDataset(temporary.agentDir, fixture, taskSet);
		const controller = new AbortController();
		const pending = new EvaluationTaskSetPublisher(temporary.agentDir).publish(
			publisherInput(taskSet.taskSetId, fixture, controller.signal),
		);
		await reached.promise;
		controller.abort();
		resume.resolve();
		await assert.rejects(pending, /cancel/i);
		assert.deepEqual(await filesIn(join(temporary.agentDir, "platforms", "opik", "evaluations", "write-claims")), []);
		assert.deepEqual(await filesIn(join(temporary.agentDir, "snapshots")), []);
		assert.equal(await new EvaluationTaskSetPublicationStore(temporary.agentDir).readReceipt(taskSet), null);
	} finally {
		resume.resolve();
		EvaluationWriteClaimStore.prototype.read = originalRead;
		await fixture.close();
		await temporary.dispose();
	}
});

test("cancellation after created dataset readback leaves its claim unconfirmed", async () => {
	const temporary = await temporaryAgentDir();
	const fixture = await startFauxOpik();
	const readbackCompleted = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const originalGetDataset = OpikEvaluationWriteClient.prototype.getDataset;
	let getCount = 0;
	let paused = false;
	OpikEvaluationWriteClient.prototype.getDataset = async function (datasetId) {
		const result = await originalGetDataset.call(this, datasetId);
		getCount++;
		if (!paused && getCount === 2) {
			paused = true;
			readbackCompleted.resolve();
			await resume.promise;
		}
		return result;
	};
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		const controller = new AbortController();
		const pending = new EvaluationTaskSetPublisher(temporary.agentDir).publish(
			publisherInput(taskSet.taskSetId, fixture, controller.signal),
		);
		await readbackCompleted.promise;
		controller.abort();
		resume.resolve();
		await assert.rejects(pending, /cancel/i);
		assert.equal(mutationRequests(fixture).filter((request) => request.method === "POST").length, 1);
		assert.equal(mutationRequests(fixture).filter((request) => request.method === "PUT").length, 0);
		const claims = await filesIn(join(temporary.agentDir, "platforms", "opik", "evaluations", "write-claims"));
		assert.equal(claims.filter((name) => name.endsWith(".claim.json")).length, 1);
		assert.equal(claims.filter((name) => name.endsWith(".confirmed.json")).length, 0);
	} finally {
		resume.resolve();
		OpikEvaluationWriteClient.prototype.getDataset = originalGetDataset;
		await fixture.close();
		await temporary.dispose();
	}
});

test("cancellation while an item claim returns keeps the claim but skips confirmation and snapshots", async () => {
	const temporary = await temporaryAgentDir();
	const fixture = await startFauxOpik();
	const claimPublished = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const originalClaim = EvaluationWriteClaimStore.prototype.claim;
	let paused = false;
	EvaluationWriteClaimStore.prototype.claim = async function (descriptor) {
		const result = await originalClaim.call(this, descriptor);
		if (!paused && descriptor.kind === "dataset_items") {
			paused = true;
			claimPublished.resolve();
			await resume.promise;
		}
		return result;
	};
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		await installRemoteDataset(temporary.agentDir, fixture, taskSet);
		const controller = new AbortController();
		const pending = new EvaluationTaskSetPublisher(temporary.agentDir).publish(
			publisherInput(taskSet.taskSetId, fixture, controller.signal),
		);
		await claimPublished.promise;
		controller.abort();
		resume.resolve();
		await assert.rejects(pending, /cancel/i);
		const claims = await filesIn(join(temporary.agentDir, "platforms", "opik", "evaluations", "write-claims"));
		assert.equal(claims.filter((name) => name.endsWith(".claim.json")).length, 2);
		assert.equal(claims.filter((name) => name.endsWith(".confirmed.json")).length, 1);
		assert.deepEqual(await filesIn(join(temporary.agentDir, "snapshots")), []);
		assert.equal(await new EvaluationTaskSetPublicationStore(temporary.agentDir).readReceipt(taskSet), null);
	} finally {
		resume.resolve();
		EvaluationWriteClaimStore.prototype.claim = originalClaim;
		await fixture.close();
		await temporary.dispose();
	}
});

test("cancellation while an existing item claim returns skips confirmation and snapshots", async () => {
	const temporary = await temporaryAgentDir();
	const fixture = await startFauxOpik();
	fixture.state.itemsMode = "saved_disconnect";
	const claimRead = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const originalClaim = EvaluationWriteClaimStore.prototype.claim;
	let paused = false;
	EvaluationWriteClaimStore.prototype.claim = async function (descriptor) {
		const result = await originalClaim.call(this, descriptor);
		if (!paused && descriptor.kind === "dataset_items" && result.kind === "existing") {
			paused = true;
			claimRead.resolve();
			await resume.promise;
		}
		return result;
	};
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		const publisher = new EvaluationTaskSetPublisher(temporary.agentDir);
		assert.deepEqual(await publisher.publish(publisherInput(taskSet.taskSetId, fixture)), {
			kind: "outcome_unknown",
			stage: "items",
		});
		fixture.state.itemsMode = "normal";
		const priorMutations = mutationRequests(fixture).length;
		const controller = new AbortController();
		const pending = publisher.publish(publisherInput(taskSet.taskSetId, fixture, controller.signal));
		await claimRead.promise;
		controller.abort();
		resume.resolve();
		await assert.rejects(pending, /cancel/i);
		assert.equal(mutationRequests(fixture).length, priorMutations);
		const claims = await filesIn(join(temporary.agentDir, "platforms", "opik", "evaluations", "write-claims"));
		assert.equal(claims.filter((name) => name.endsWith(".claim.json")).length, 2);
		assert.equal(claims.filter((name) => name.endsWith(".confirmed.json")).length, 1);
		assert.deepEqual(await filesIn(join(temporary.agentDir, "snapshots")), []);
		assert.equal(await new EvaluationTaskSetPublicationStore(temporary.agentDir).readReceipt(taskSet), null);
	} finally {
		resume.resolve();
		EvaluationWriteClaimStore.prototype.claim = originalClaim;
		await fixture.close();
		await temporary.dispose();
	}
});

test("cancellation after item confirmation does not publish a snapshot or receipt", async () => {
	const temporary = await temporaryAgentDir();
	const fixture = await startFauxOpik();
	const confirmed = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const originalConfirm = EvaluationWriteClaimStore.prototype.confirm;
	let paused = false;
	EvaluationWriteClaimStore.prototype.confirm = async function (descriptor) {
		const result = await originalConfirm.call(this, descriptor);
		if (!paused && descriptor.kind === "dataset_items") {
			paused = true;
			confirmed.resolve();
			await resume.promise;
		}
		return result;
	};
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		await installRemoteDataset(temporary.agentDir, fixture, taskSet);
		const controller = new AbortController();
		const pending = new EvaluationTaskSetPublisher(temporary.agentDir).publish(
			publisherInput(taskSet.taskSetId, fixture, controller.signal),
		);
		await confirmed.promise;
		controller.abort();
		resume.resolve();
		await assert.rejects(pending, /cancel/i);
		assert.deepEqual(await filesIn(join(temporary.agentDir, "snapshots")), []);
		assert.equal(await new EvaluationTaskSetPublicationStore(temporary.agentDir).readReceipt(taskSet), null);
	} finally {
		resume.resolve();
		EvaluationWriteClaimStore.prototype.confirm = originalConfirm;
		await fixture.close();
		await temporary.dispose();
	}
});

test("cancellation after snapshot publication keeps the snapshot but skips the receipt", async () => {
	const temporary = await temporaryAgentDir();
	const fixture = await startFauxOpik();
	const snapshotStored = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const originalPublish = EvaluationSnapshotStore.prototype.publish;
	let paused = false;
	EvaluationSnapshotStore.prototype.publish = async function (draft) {
		const snapshot = await originalPublish.call(this, draft);
		if (!paused) {
			paused = true;
			snapshotStored.resolve();
			await resume.promise;
		}
		return snapshot;
	};
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		const controller = new AbortController();
		const pending = new EvaluationTaskSetPublisher(temporary.agentDir).publish(
			publisherInput(taskSet.taskSetId, fixture, controller.signal),
		);
		await snapshotStored.promise;
		controller.abort();
		resume.resolve();
		await assert.rejects(pending, /cancel/i);
		assert.equal((await filesIn(join(temporary.agentDir, "snapshots"))).length, 1);
		assert.equal(await new EvaluationTaskSetPublicationStore(temporary.agentDir).readReceipt(taskSet), null);
	} finally {
		resume.resolve();
		EvaluationSnapshotStore.prototype.publish = originalPublish;
		await fixture.close();
		await temporary.dispose();
	}
});

test("cancellation after receipt publication preserves completed success", async () => {
	const temporary = await temporaryAgentDir();
	const fixture = await startFauxOpik();
	const receiptStored = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const originalCreateReceipt = EvaluationTaskSetPublicationStore.prototype.createReceipt;
	let paused = false;
	EvaluationTaskSetPublicationStore.prototype.createReceipt = async function (intent, snapshot) {
		const receipt = await originalCreateReceipt.call(this, intent, snapshot);
		if (!paused) {
			paused = true;
			receiptStored.resolve();
			await resume.promise;
		}
		return receipt;
	};
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		const controller = new AbortController();
		const pending = new EvaluationTaskSetPublisher(temporary.agentDir).publish(
			publisherInput(taskSet.taskSetId, fixture, controller.signal),
		);
		await receiptStored.promise;
		controller.abort();
		resume.resolve();
		const result = await pending;
		assert.equal(result.kind, "published");
		assert.deepEqual(
			await new EvaluationTaskSetPublicationStore(temporary.agentDir).readReceipt(taskSet),
			result.receipt,
		);
	} finally {
		resume.resolve();
		EvaluationTaskSetPublicationStore.prototype.createReceipt = originalCreateReceipt;
		await fixture.close();
		await temporary.dispose();
	}
});

test("an abort after dataset miss and claim read does not consume the dataset permit", async () => {
	const temporary = await temporaryAgentDir();
	const fixture = await startFauxOpik();
	const reached = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const originalRead = EvaluationWriteClaimStore.prototype.read;
	let paused = false;
	EvaluationWriteClaimStore.prototype.read = async function (operationId) {
		const result = await originalRead.call(this, operationId);
		if (!paused && result.kind === "missing") {
			paused = true;
			reached.resolve();
			await resume.promise;
		}
		return result;
	};
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		const controller = new AbortController();
		const pending = new EvaluationTaskSetPublisher(temporary.agentDir).publish(
			publisherInput(taskSet.taskSetId, fixture, controller.signal),
		);
		await reached.promise;
		controller.abort();
		resume.resolve();
		const result = (await Promise.allSettled([pending]))[0];
		assert.ok(result);
		assert.equal(result.status, "rejected");
		if (result.status === "rejected") assert.match(String(result.reason), /cancel/i);
		assert.equal(mutationRequests(fixture).filter((request) => request.method === "POST").length, 0);
		assert.deepEqual(await filesIn(join(temporary.agentDir, "platforms", "opik", "evaluations", "write-claims")), []);
	} finally {
		resume.resolve();
		EvaluationWriteClaimStore.prototype.read = originalRead;
		await fixture.close();
		await temporary.dispose();
	}
});

test("an abort after immutable claim publication keeps an unknown dataset outcome", async () => {
	const temporary = await temporaryAgentDir();
	const fixture = await startFauxOpik();
	const claimPublished = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const originalClaim = EvaluationWriteClaimStore.prototype.claim;
	let paused = false;
	EvaluationWriteClaimStore.prototype.claim = async function (descriptor) {
		const result = await originalClaim.call(this, descriptor);
		if (!paused && descriptor.kind === "dataset_create" && result.kind === "first_claim") {
			paused = true;
			claimPublished.resolve();
			await resume.promise;
		}
		return result;
	};
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		const controller = new AbortController();
		const pending = new EvaluationTaskSetPublisher(temporary.agentDir).publish(
			publisherInput(taskSet.taskSetId, fixture, controller.signal),
		);
		await claimPublished.promise;
		controller.abort();
		resume.resolve();
		assert.deepEqual(await pending, { kind: "outcome_unknown", stage: "dataset" });
		assert.equal(mutationRequests(fixture).filter((request) => request.method === "POST").length, 0);
		const claims = await filesIn(join(temporary.agentDir, "platforms", "opik", "evaluations", "write-claims"));
		assert.equal(claims.length, 1);
		assert.match(claims[0] ?? "", /\.claim\.json$/);
	} finally {
		resume.resolve();
		EvaluationWriteClaimStore.prototype.claim = originalClaim;
		await fixture.close();
		await temporary.dispose();
	}
});

test("a task-set binding cannot be changed to another destination or project identity", async () => {
	const temporary = await temporaryAgentDir();
	const fixture = await startFauxOpik();
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		const publisher = new EvaluationTaskSetPublisher(temporary.agentDir);
		assert.deepEqual(await publisher.reconcile(publisherInput(taskSet.taskSetId, fixture)), {
			kind: "awaiting_explicit_publish",
			stage: "dataset",
		});
		const before = fixture.requests.length;
		await assert.rejects(
			publisher.publish({
				...publisherInput(taskSet.taskSetId, fixture),
				target: { ...fixture.target, workspace: "other-workspace" },
			}),
			/conflict|destination/i,
		);
		await assert.rejects(
			publisher.publish({ ...publisherInput(taskSet.taskSetId, fixture), projectName: "different-project" }),
			/conflict|destination/i,
		);
		assert.equal(fixture.requests.length, before);

		fixture.state.project = { id: "019a1234-5678-7000-8000-000000000099", name: project.name };
		await assert.rejects(publisher.publish(publisherInput(taskSet.taskSetId, fixture)), /conflict|binding/i);
		assert.equal(mutationRequests(fixture).length, 0);
	} finally {
		await fixture.close();
		await temporary.dispose();
	}
});

test("oversized item request is rejected before either one-time write claim or mutation", async () => {
	const temporary = await temporaryAgentDir();
	const fixture = await startFauxOpik();
	try {
		const samples = largeRequestSamples();
		const wireSize = Buffer.byteLength(
			JSON.stringify({
				dataset_id: "019a1234-5678-7000-8000-000000000001",
				items: samples.map((sample, index) => ({
					id: `019a1234-5678-7000-8000-${String(index).padStart(12, "0")}`,
					source: "sdk",
					data: {
						sample_id: sample.sampleId,
						input: sample.input,
						expected_output: sample.expectedOutput,
					},
					trace_id: null,
					span_id: null,
				})),
			}),
			"utf8",
		);
		assert.ok(wireSize > 8 * 1024 * 1024);
		const taskSet = await new EvaluationTaskSetStore(temporary.agentDir).create({
			schemaVersion: 1,
			name: "large request",
			samples,
		});
		await assert.rejects(
			new EvaluationTaskSetPublisher(temporary.agentDir).publish(publisherInput(taskSet.taskSetId, fixture)),
			/request exceeds the 8 MiB size limit/i,
		);
		assert.equal(mutationRequests(fixture).length, 0);
		assert.deepEqual(await filesIn(join(temporary.agentDir, "platforms", "opik", "evaluations", "write-claims")), []);
	} finally {
		await fixture.close();
		await temporary.dispose();
	}
});

test("snapshot capacity is rejected before dataset or item claims and mutations", async () => {
	const temporary = await temporaryAgentDir();
	const fixture = await startFauxOpik();
	try {
		const samples = Array.from({ length: 200 }, (_, index) => ({
			sampleId: `sample-${index}`,
			input: "\u0000".repeat(1800),
			expectedOutput: "\u0000".repeat(1800),
		}));
		const requestBytes = Buffer.byteLength(
			JSON.stringify({
				dataset_id: "019a1234-5678-7000-8000-000000000001",
				items: samples.map((sample, index) => ({
					id: `019a1234-5678-7000-8000-${String(index).padStart(12, "0")}`,
					source: "sdk",
					data: { sample_id: sample.sampleId, input: sample.input, expected_output: sample.expectedOutput },
					trace_id: null,
					span_id: null,
				})),
			}),
			"utf8",
		);
		assert.ok(requestBytes < 8 * 1024 * 1024);
		const taskSet = await new EvaluationTaskSetStore(temporary.agentDir).create({
			schemaVersion: 1,
			name: "snapshot capacity boundary",
			samples,
		});
		await assert.rejects(
			new EvaluationTaskSetPublisher(temporary.agentDir).publish(publisherInput(taskSet.taskSetId, fixture)),
			/snapshot.*8 MiB|8 MiB.*snapshot/i,
		);
		assert.equal(mutationRequests(fixture).length, 0);
		assert.deepEqual(await filesIn(join(temporary.agentDir, "platforms", "opik", "evaluations", "write-claims")), []);
		assert.deepEqual(await filesIn(join(temporary.agentDir, "snapshots")), []);
		assert.equal(await new EvaluationTaskSetPublicationStore(temporary.agentDir).readReceipt(taskSet), null);
	} finally {
		await fixture.close();
		await temporary.dispose();
	}
});

test("a valid publication with 200 rows remains within snapshot capacity", async () => {
	const temporary = await temporaryAgentDir();
	const fixture = await startFauxOpik();
	try {
		const samples = Array.from({ length: 200 }, (_, index) => ({
			sampleId: `sample-${index}`,
			input: `question ${index}`,
			expectedOutput: `answer ${index}`,
		}));
		const taskSet = await new EvaluationTaskSetStore(temporary.agentDir).create({
			schemaVersion: 1,
			name: "ordinary 200 rows",
			samples,
		});
		const result = await new EvaluationTaskSetPublisher(temporary.agentDir).publish(
			publisherInput(taskSet.taskSetId, fixture),
		);
		assert.equal(result.kind, "published");
		assert.equal(mutationRequests(fixture).length, 2);
	} finally {
		await fixture.close();
		await temporary.dispose();
	}
});

test("publication storage failure prevents even a read-only project request", async () => {
	const temporary = await temporaryAgentDir();
	const fixture = await startFauxOpik();
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		const publicationParent = join(temporary.agentDir, "platforms", "opik", "evaluations");
		await mkdir(publicationParent, { recursive: true });
		await writeFile(join(publicationParent, "publications"), "blocked");
		await assert.rejects(
			new EvaluationTaskSetPublisher(temporary.agentDir).publish(publisherInput(taskSet.taskSetId, fixture)),
			/invalid|corrupt|publication/i,
		);
		assert.equal(fixture.requests.length, 0);
		assert.equal(mutationRequests(fixture).length, 0);
	} finally {
		await fixture.close();
		await temporary.dispose();
	}
});

test("complete readback rejects altered row data and protocol metadata before snapshot publication", async () => {
	for (const change of [
		(sample: EvaluationTaskSetSample) => ({
			sample_id: sample.sampleId,
			input: sample.input,
			expected_output: "changed gold",
		}),
		(sample: { sampleId: string; input: string; expectedOutput: string }) => ({
			sample_id: sample.sampleId,
			input: sample.input,
			expected_output: sample.expectedOutput,
			unexpected: true,
		}),
		(sample: { sampleId: string; input: string; expectedOutput: string }) => ({
			input: sample.input,
			expected_output: sample.expectedOutput,
		}),
	] as const) {
		const temporary = await temporaryAgentDir();
		const fixture = await startFauxOpik();
		try {
			const taskSet = await createTaskSet(temporary.agentDir);
			await installRemoteDataset(temporary.agentDir, fixture, taskSet, change);
			await assert.rejects(
				new EvaluationTaskSetPublisher(temporary.agentDir).publish(publisherInput(taskSet.taskSetId, fixture)),
				/data|sample|manual/i,
			);
			assert.deepEqual(await filesIn(join(temporary.agentDir, "snapshots")), []);
			assert.equal(mutationRequests(fixture).length, 0);
		} finally {
			await fixture.close();
			await temporary.dispose();
		}
	}
});

test("readback rejects wrong, duplicate, extra, missing, and non-SDK rows without publishing", async () => {
	for (const change of ["wrong_id", "duplicate_id", "extra", "missing", "source", "trace_id", "span_id"] as const) {
		const temporary = await temporaryAgentDir();
		const fixture = await startFauxOpik();
		try {
			const taskSet = await createTaskSet(temporary.agentDir);
			await installRemoteDataset(temporary.agentDir, fixture, taskSet);
			const originalRows = fixture.state.itemsByVersionHash.get(versionHash);
			const firstVersion = fixture.state.versions[0];
			assert.ok(originalRows && firstVersion && fixture.state.dataset);
			const rows = originalRows.map((row) => ({ ...row }));
			switch (change) {
				case "wrong_id":
					rows[0] = { ...rows[0], id: "019a1234-5678-7000-8000-000000000098" };
					break;
				case "duplicate_id":
					rows[1] = { ...rows[1], id: rows[0]?.id };
					break;
				case "extra":
					rows.push({
						id: "019a1234-5678-7000-8000-000000000097",
						dataset_id: fixture.state.dataset.id,
						source: "sdk",
						data: { sample_id: "extra", input: "extra", expected_output: "extra" },
						trace_id: null,
						span_id: null,
					});
					break;
				case "missing":
					rows.pop();
					break;
				case "source":
					rows[0] = { ...rows[0], source: "manual" };
					break;
				case "trace_id":
					rows[0] = { ...rows[0], trace_id: "019a1234-5678-7000-8000-000000000096" };
					break;
				case "span_id":
					rows[0] = { ...rows[0], span_id: "019a1234-5678-7000-8000-000000000095" };
					break;
			}
			fixture.state.itemsByVersionHash.set(versionHash, rows);
			fixture.state.versions = [{ ...firstVersion, items_total: rows.length }];
			await assert.rejects(
				new EvaluationTaskSetPublisher(temporary.agentDir).publish(publisherInput(taskSet.taskSetId, fixture)),
				/row|item|source|trace|count|missing|duplicate/i,
			);
			assert.deepEqual(await filesIn(join(temporary.agentDir, "snapshots")), []);
			assert.equal(mutationRequests(fixture).length, 0);
		} finally {
			await fixture.close();
			await temporary.dispose();
		}
	}
});

test("multiple versions and a mismatched dataset identity are rejected before items are sent", async () => {
	for (const failure of ["multiple_versions", "dataset_name"] as const) {
		const temporary = await temporaryAgentDir();
		const fixture = await startFauxOpik();
		try {
			const taskSet = await createTaskSet(temporary.agentDir);
			await installRemoteDataset(temporary.agentDir, fixture, taskSet);
			if (failure === "multiple_versions") {
				fixture.state.versions.push({
					...version(fixture.state.dataset?.id, 0),
					id: "019a1234-5678-7000-8000-000000000094",
					version_hash: "second-publication-version",
				});
			} else {
				fixture.state.dataset = { ...fixture.state.dataset, name: "changed name" };
			}
			await assert.rejects(
				new EvaluationTaskSetPublisher(temporary.agentDir).publish(publisherInput(taskSet.taskSetId, fixture)),
				/version|dataset|identity/i,
			);
			assert.equal(mutationRequests(fixture).length, 0);
			assert.deepEqual(await filesIn(join(temporary.agentDir, "snapshots")), []);
		} finally {
			await fixture.close();
			await temporary.dispose();
		}
	}
});

test("a fixed version hash response must preserve its enumerated UUID and content hash", async () => {
	for (const mismatch of ["id", "hash"] as const) {
		const temporary = await temporaryAgentDir();
		const fixture = await startFauxOpik();
		try {
			const taskSet = await createTaskSet(temporary.agentDir);
			await installRemoteDataset(temporary.agentDir, fixture, taskSet);
			const listed = fixture.state.versions[0];
			assert.ok(listed);
			fixture.state.versionReadbackOverride = {
				...listed,
				...(mismatch === "id"
					? { id: "019a1234-5678-7000-8000-000000000003" }
					: { version_hash: "different-fixed-version-hash" }),
			};
			await assert.rejects(
				new EvaluationTaskSetPublisher(temporary.agentDir).publish(publisherInput(taskSet.taskSetId, fixture)),
				/version/i,
			);
			assert.deepEqual(await filesIn(join(temporary.agentDir, "snapshots")), []);
			assert.equal(mutationRequests(fixture).length, 0);
		} finally {
			await fixture.close();
			await temporary.dispose();
		}
	}
});
