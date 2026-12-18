// Exercises the local ML evaluation controller and its safe dialog DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { MlEvaluationRunRecord } from "../src/ml/evaluation/run-store.ts";
import type { MlDatasetView } from "../src/ml/integration-types.ts";
import {
	MlEvaluationClientController,
	type MlEvaluationStorage,
	mountMlEvaluationPanel,
} from "../src/ml-evaluation-client.ts";

const datasetId = "a".repeat(64);
const annotationVersionId = "b".repeat(64);
const storedKey = "personal-agent:ml-evaluation:pending:v1";
const runId = "10000000-0000-4000-8000-000000000001";
const runIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const predictionJson = JSON.stringify({
	schemaVersion: 1,
	datasetId,
	annotationVersionId,
	predictions: [
		{ sample_id: "test-1", split: "test", predicted_label: "cat" },
		{ sample_id: "test-2", split: "test", predicted_label: "dog" },
	],
});

interface RecordedCall {
	path: string;
	method: string;
	body: unknown;
	cache: RequestCache | undefined;
}

type Reply =
	| { kind: "response"; response: Response }
	| { kind: "error"; error: Error }
	| { kind: "deferred"; response: Promise<Response> }
	| { kind: "create"; create: (call: RecordedCall) => Response | Promise<Response> };

function sourceView(): MlDatasetView {
	return {
		dataset: {
			schemaVersion: 1,
			id: datasetId,
			name: "animals.json",
			source: { format: "json", sha256: "c".repeat(64), bytes: 100 },
			createdAt: "2026-12-10T00:00:00.000Z",
			sampleCount: 4,
			classes: ["cat", "dog"],
			splitCounts: { train: 1, validation: 1, test: 2, unassigned: 0 },
		},
		sync: { kind: "local", datasetId },
		annotationVersions: [
			{
				id: annotationVersionId,
				datasetId,
				projectId: 12,
				createdAt: "2026-12-10T00:01:00.000Z",
				labeledCount: 2,
				unlabeledCount: 0,
				conflictCount: 0,
			},
		],
		pendingOperations: [],
	};
}

function runRecord(runId: string, predictionFileSha256 = "d".repeat(64)): MlEvaluationRunRecord {
	return {
		schemaVersion: 1,
		runId,
		createdAt: "2026-12-10T00:02:00.000Z",
		predictionFileSha256,
		result: {
			metricVersion: 1,
			datasetId,
			annotationVersionId,
			predictionSha256: "e".repeat(64),
			classOrderSha256: "f".repeat(64),
			classes: ["cat", "dog"],
			testCount: 2,
			predictionCoverage: 1,
			goldCoverage: 1,
			confusionMatrix: [
				[1, 0],
				[1, 0],
			],
			accuracy: 0.5,
			perClassF1: [
				{ label: "cat", f1: 2 / 3 },
				{ label: "dog", f1: 0 },
			],
			macroF1: 1 / 3,
			rows: [
				{ sample_id: "test-1", gold_label: "cat", predicted_label: "cat", correct: true },
				{
					sample_id: "<img src=x onerror=alert(1)>",
					gold_label: "dog",
					predicted_label: "cat",
					correct: false,
				},
			],
			provenance: { kind: "unknown" },
		},
		contentHash: "1".repeat(64),
	};
}

function response(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
}

function memoryStorage(
	initial: string | null = null,
	events: string[] = [],
): MlEvaluationStorage & {
	values: Map<string, string>;
} {
	const values = new Map<string, string>();
	if (initial !== null) values.set(storedKey, initial);
	return {
		values,
		getItem(key) {
			return values.get(key) ?? null;
		},
		setItem(key, value) {
			events.push("storage:set");
			values.set(key, value);
		},
		removeItem(key) {
			values.delete(key);
		},
	};
}

function storedRunId(storage: MlEvaluationStorage & { values: Map<string, string> }): string | undefined {
	const raw = storage.values.get(storedKey);
	if (raw === undefined) return undefined;
	const value: unknown = JSON.parse(raw);
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid stored run");
	const valueRunId = (value as Record<string, unknown>).runId;
	if (typeof valueRunId !== "string") throw new Error("Invalid stored run ID");
	return valueRunId;
}

function setup(replies: Reply[] = [], storage: MlEvaluationStorage = memoryStorage(), events: string[] = []) {
	const calls: RecordedCall[] = [];
	const transport: typeof fetch = async (input, init) => {
		const rawBody = init?.body;
		const call = {
			path: String(input),
			method: init?.method ?? "GET",
			body: rawBody === undefined ? undefined : (JSON.parse(String(rawBody)) as unknown),
			cache: init?.cache,
		};
		calls.push(call);
		events.push(`fetch:${call.method}:${call.path}`);
		const reply = replies.shift();
		if (!reply) throw new Error(`Unexpected HTTP request: ${call.method} ${call.path}`);
		switch (reply.kind) {
			case "response":
				return reply.response;
			case "error":
				throw reply.error;
			case "deferred":
				return reply.response;
			case "create":
				return reply.create(call);
		}
	};
	const controller = new MlEvaluationClientController(() => {}, storage, transport);
	return { controller, calls, replies, storage, events };
}

async function selectFixedSource(controller: MlEvaluationClientController, replies: Reply[]): Promise<void> {
	replies.push({ kind: "response", response: response([sourceView()]) });
	await controller.refresh();
	controller.selectDataset(datasetId);
	controller.selectAnnotationVersion(annotationVersionId);
}

async function sha256(bytes: Uint8Array): Promise<string> {
	const digestBytes = new Uint8Array(bytes.byteLength);
	digestBytes.set(bytes);
	const digest = await globalThis.crypto.subtle.digest("SHA-256", digestBytes.buffer);
	return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

function jsonFile(content = predictionJson, name = "predictions.json"): File {
	return new File([content], name, { type: "application/json" });
}

function runIdFromBody(value: unknown): string {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Missing POST body");
	const runId = (value as Record<string, unknown>).runId;
	if (typeof runId !== "string") throw new Error("Missing run ID");
	return runId;
}

function predictionJsonFromBody(value: unknown): string {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Missing POST body");
	const predictionJson = (value as Record<string, unknown>).predictionJson;
	if (typeof predictionJson !== "string") throw new Error("Missing prediction JSON");
	return predictionJson;
}

async function responseForPost(call: RecordedCall): Promise<Response> {
	const predictionJson = predictionJsonFromBody(call.body);
	const predictionFileSha256 = await sha256(new TextEncoder().encode(predictionJson));
	return response(runRecord(runIdFromBody(call.body), predictionFileSha256));
}

async function waitForCondition(predicate: () => boolean, description: string): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (predicate()) return;
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
	}
	throw new Error(`Timed out waiting for ${description}`);
}

test("new evaluation saves only its fixed retry identity before the exact POST", async () => {
	const events: string[] = [];
	const storage = memoryStorage(null, events);
	const { controller, calls, replies } = setup([], storage, events);
	await selectFixedSource(controller, replies);
	replies.push({ kind: "create", create: responseForPost });

	const firstStart = controller.startNew(jsonFile());
	assert.equal(controller.state.operation.kind, "reading_file");
	assert.equal(await controller.startNew(jsonFile()), false);
	assert.equal(await firstStart, true);
	const post = calls.find((call) => call.method === "POST");
	assert.ok(post);
	assert.equal(calls.filter((call) => call.method === "POST").length, 1);
	assert.equal(post.path, "/api/ml/evaluations/runs");
	assert.deepEqual(post.body, {
		runId: runIdFromBody(post.body),
		predictionJson,
	});
	assert.match(runIdFromBody(post.body), runIdPattern);
	const identity = JSON.parse(storage.values.get(storedKey) ?? "null") as unknown;
	assert.deepEqual(identity, {
		schemaVersion: 1,
		kind: "retryable",
		runId: runIdFromBody(post.body),
		datasetId,
		annotationVersionId,
		predictionFileSha256: await sha256(new TextEncoder().encode(predictionJson)),
	});
	assert.ok(events.indexOf("storage:set") < events.indexOf("fetch:POST:/api/ml/evaluations/runs"));
	assert.equal(controller.state.record?.runId, runIdFromBody(post.body));
});

test("same-run retry requires identical source and file bytes and reuses the original ID", async () => {
	const { controller, calls, replies } = setup();
	await selectFixedSource(controller, replies);
	replies.push({ kind: "error", error: new Error("response lost") });
	assert.equal(await controller.startNew(jsonFile()), false);
	const first = calls.find((call) => call.method === "POST");
	assert.ok(first);
	const originalId = runIdFromBody(first.body);
	assert.equal(controller.state.pendingRun?.runId, originalId);

	assert.equal(await controller.retry(jsonFile(`${predictionJson}\n`)), false);
	assert.equal(calls.filter((call) => call.method === "POST").length, 1);
	assert.match(controller.state.error, /完全相同/);

	replies.push({ kind: "create", create: responseForPost });
	assert.equal(await controller.retry(jsonFile()), true);
	const posts = calls.filter((call) => call.method === "POST");
	assert.equal(posts.length, 2);
	assert.deepEqual(posts[1]?.body, posts[0]?.body);
	assert.equal(controller.state.record?.runId, originalId);
});

test("refresh restores only by GET and keeps the saved run ID after a missing result", async () => {
	const predictionFileSha256 = await sha256(new TextEncoder().encode(predictionJson));
	const pending = {
		schemaVersion: 1,
		kind: "retryable",
		runId,
		datasetId,
		annotationVersionId,
		predictionFileSha256,
	};
	const storage = memoryStorage(JSON.stringify(pending));
	const { controller, calls, replies } = setup([], storage);
	replies.push(
		{ kind: "response", response: response([sourceView()]) },
		{ kind: "response", response: response(runRecord(runId, predictionFileSha256)) },
	);
	await controller.refresh();
	assert.deepEqual(
		calls.map((call) => [call.method, call.path, call.body, call.cache]),
		[
			["GET", "/api/ml/datasets", undefined, "no-store"],
			["GET", `/api/ml/evaluations/runs/${runId}`, undefined, "no-store"],
		],
	);
	assert.equal(controller.state.record?.runId, runId);
	assert.equal(controller.state.selectedDatasetId, datasetId);
	assert.equal(controller.state.selectedAnnotationVersionId, annotationVersionId);
	assert.equal(
		calls.some((call) => call.method === "POST"),
		false,
	);

	const missing = setup([], storage);
	missing.replies.push({ kind: "response", response: response({ error: "not found" }, 404) });
	assert.equal(await missing.controller.readRun(runId), false);
	assert.equal(missing.controller.state.pendingRun?.runId, runId);
	assert.match(missing.controller.state.error, /未找到/);
	assert.equal(missing.controller.state.error.includes(runId), true);
	missing.replies.push(
		{ kind: "response", response: response([sourceView()]) },
		{ kind: "response", response: response({ error: "not found" }, 404) },
		{ kind: "create", create: responseForPost },
	);
	await missing.controller.refresh();
	missing.controller.selectDataset(datasetId);
	missing.controller.selectAnnotationVersion(annotationVersionId);
	assert.equal(await missing.controller.retry(jsonFile()), true);
	assert.equal(missing.controller.state.record?.runId, runId);
	assert.equal(runIdFromBody(missing.calls.find((call) => call.method === "POST")?.body), runId);
});

test("storage failures block POST but leave manual GET available and can be recovered", async () => {
	const storage: MlEvaluationStorage = {
		getItem: () => null,
		setItem: () => {
			throw new Error("quota");
		},
		removeItem: () => {},
	};
	const { controller, calls, replies } = setup([], storage);
	await selectFixedSource(controller, replies);
	assert.equal(await controller.startNew(jsonFile()), false);
	assert.equal(
		calls.some((call) => call.method === "POST"),
		false,
	);
	assert.match(controller.state.storageError, /存储/);

	replies.push({ kind: "response", response: response(runRecord(runId)) });
	assert.equal(await controller.readRun(runId), true);
	assert.equal(calls.at(-1)?.path, `/api/ml/evaluations/runs/${runId}`);

	let readable = false;
	const recovering = setup([], {
		getItem: () => {
			if (!readable) throw new Error("storage unavailable");
			return null;
		},
		setItem: () => {},
		removeItem: () => {},
	});
	assert.match(recovering.controller.state.storageError, /读取/);
	readable = true;
	assert.equal(recovering.controller.recoverStorage(), true);
	assert.equal(recovering.controller.state.storageError, "");
});

test("file and source validation reject oversize, invalid UTF-8, and unselected IDs before POST", async () => {
	const { controller, calls, replies } = setup();
	await selectFixedSource(controller, replies);
	const wrongSource = JSON.stringify({
		schemaVersion: 1,
		datasetId,
		annotationVersionId: "c".repeat(64),
		predictions: [
			{ sample_id: "test-1", split: "test", predicted_label: "cat" },
			{ sample_id: "test-2", split: "test", predicted_label: "dog" },
		],
	});
	const invalidLabel = JSON.stringify({
		schemaVersion: 1,
		datasetId,
		annotationVersionId,
		predictions: [
			{ sample_id: "test-1", split: "test", predicted_label: "fox" },
			{ sample_id: "test-2", split: "test", predicted_label: "dog" },
		],
	});
	for (const file of [
		jsonFile("{}", "predictions.txt"),
		jsonFile("{}"),
		new File([new Uint8Array(1024 * 1024 + 1)], "large.json"),
		new File([Uint8Array.from([0xc3, 0x28])], "invalid.json"),
		jsonFile(wrongSource),
		jsonFile(invalidLabel),
	]) {
		assert.equal(await controller.startNew(file), false);
	}
	assert.equal(
		calls.some((call) => call.method === "POST"),
		false,
	);
	assert.equal(controller.state.pendingRun, undefined);
});

test("new evaluation stays disabled without a nonempty test split and declared classes", async () => {
	const noTestSplit = sourceView();
	noTestSplit.dataset.splitCounts = { train: 2, validation: 2, test: 0, unassigned: 0 };
	const noClasses = sourceView();
	noClasses.dataset.classes = [];
	for (const source of [noTestSplit, noClasses]) {
		const { controller, calls, replies } = setup();
		replies.push({ kind: "response", response: response([source]) });
		await controller.refresh();
		controller.selectDataset(datasetId);
		controller.selectAnnotationVersion(annotationVersionId);
		assert.equal(controller.canStartNew, false);
		assert.equal(await controller.startNew(jsonFile()), false);
		assert.equal(
			calls.some((call) => call.method === "POST"),
			false,
		);
	}
});

test("GET input errors and request failures do not prevent a later successful read", async () => {
	const { controller, calls, replies } = setup();
	assert.equal(await controller.readRun("not-a-uuid"), false);
	assert.equal(calls.length, 0);
	replies.push({ kind: "response", response: response({ error: "missing" }, 404) });
	assert.equal(await controller.readRun(runId), false);
	assert.match(controller.state.error, /未找到/);
	replies.push({ kind: "create", create: () => response(runRecord(runId)) });
	assert.equal(await controller.readRun(runId), true);
	assert.equal(controller.state.record?.runId, runId);
	assert.equal(calls.filter((call) => call.path === `/api/ml/evaluations/runs/${runId}`).length, 2);
});

test("close and reopen fence late GET responses without cancelling local work", async () => {
	const pending = {
		schemaVersion: 1,
		kind: "retryable",
		runId,
		datasetId,
		annotationVersionId,
		predictionFileSha256: "d".repeat(64),
	};
	const { controller, calls, replies } = setup([], memoryStorage(JSON.stringify(pending)));
	let finishOld!: (value: Response) => void;
	replies.push(
		{ kind: "response", response: response([sourceView()]) },
		{
			kind: "deferred",
			response: new Promise<Response>((resolve) => {
				finishOld = resolve;
			}),
		},
	);
	const oldRead = controller.open();
	controller.selectDataset("c".repeat(64));
	controller.setRunIdInput("20000000-0000-4000-8000-000000000002");
	assert.equal(controller.state.selectedDatasetId, datasetId);
	assert.equal(controller.state.runIdInput, runId);
	controller.close();
	replies.push(
		{ kind: "response", response: response([sourceView()]) },
		{ kind: "response", response: response({ ...runRecord(runId), contentHash: "2".repeat(64) }) },
	);
	await controller.open();
	assert.equal(controller.state.record?.contentHash, "2".repeat(64));
	finishOld(response(runRecord(runId)));
	await oldRead;
	assert.equal(controller.state.record?.contentHash, "2".repeat(64));
	assert.equal(calls.filter((call) => call.method === "POST").length, 0);
});

test("closing leaves an accepted POST running and reopening recovers it with GET", async () => {
	const predictionFileSha256 = await sha256(new TextEncoder().encode(predictionJson));
	const { controller, calls, replies } = setup();
	await selectFixedSource(controller, replies);
	replies.push({ kind: "response", response: response([sourceView()]) });
	await controller.open();
	let finishPost!: (value: Response) => void;
	replies.push({
		kind: "deferred",
		response: new Promise<Response>((resolve) => {
			finishPost = resolve;
		}),
	});
	const submitting = controller.startNew(jsonFile());
	await waitForCondition(() => calls.some((call) => call.method === "POST"), "accepted local POST");
	const postedRunId = runIdFromBody(calls.find((call) => call.method === "POST")?.body);
	controller.close();
	finishPost(response(runRecord(postedRunId, predictionFileSha256)));
	assert.equal(await submitting, false);
	const closedRecord = controller.state.record;
	assert.equal(closedRecord, undefined);

	replies.push(
		{ kind: "response", response: response([sourceView()]) },
		{ kind: "response", response: response(runRecord(postedRunId, predictionFileSha256)) },
	);
	await controller.open();
	assert.equal(controller.state.record?.runId, postedRunId);
	assert.equal(calls.filter((call) => call.method === "POST").length, 1);
	assert.equal(calls.at(-1)?.method, "GET");
});

class FakeNode {
	readonly children: FakeNode[] = [];
	readonly listeners = new Map<string, EventListener>();
	readonly attributes = new Map<string, string>();
	readonly dataset: Record<string, string> = {};
	private valueText = "";
	className = "";
	localName: string;
	id: string;
	type = "";
	value = "";
	files: FileList | null = null;
	hidden = false;
	disabled = false;
	href = "";
	target = "";
	rel = "";
	tabIndex = -1;
	innerHtmlAssigned = false;
	set innerHTML(_value: string) {
		this.innerHtmlAssigned = true;
	}
	get textContent(): string {
		return this.valueText + this.children.map((child) => child.textContent).join("");
	}
	set textContent(value: string) {
		this.valueText = value;
		this.children.length = 0;
	}

	constructor(localName: string, id = "") {
		this.localName = localName;
		this.id = id;
	}

	append(...nodes: FakeNode[]): void {
		this.children.push(...nodes);
	}

	replaceChildren(...nodes: FakeNode[]): void {
		this.valueText = "";
		this.children.splice(0, this.children.length, ...nodes);
	}

	setAttribute(name: string, value: string): void {
		this.attributes.set(name, value);
	}

	removeAttribute(name: string): void {
		this.attributes.delete(name);
	}

	addEventListener(type: string, listener: EventListener): void {
		this.listeners.set(type, listener);
	}

	removeEventListener(type: string): void {
		this.listeners.delete(type);
	}

	dispatch(type: string): void {
		this.listeners.get(type)?.(new Event(type));
	}
}

class FakeDocument {
	activeElement: FakeNode | null = null;
	readonly elements = new Map<string, FakeNode>(
		[
			["ml-dialog", "dialog"],
			["ml-data-open", "button"],
			["ml-evaluation-panel", "section"],
			["ml-evaluation-refresh", "button"],
			["ml-evaluation-dataset", "select"],
			["ml-evaluation-annotation", "select"],
			["ml-evaluation-file", "input"],
			["ml-evaluation-start", "button"],
			["ml-evaluation-retry", "button"],
			["ml-evaluation-run-id", "input"],
			["ml-evaluation-read", "button"],
			["ml-evaluation-storage-retry", "button"],
			["ml-evaluation-storage-clear", "button"],
			["ml-evaluation-status", "p"],
			["ml-evaluation-error", "p"],
			["ml-evaluation-storage-error", "p"],
			["ml-evaluation-record", "section"],
			["ml-evaluation-record-summary", "p"],
			["ml-evaluation-metrics", "dl"],
			["ml-evaluation-per-class", "div"],
			["ml-evaluation-confusion", "div"],
			["ml-evaluation-results-summary", "summary"],
			["ml-evaluation-results", "div"],
		].map(([id, tag]) => {
			const node = new FakeNode(tag, id);
			if (id === "ml-evaluation-results") node.tabIndex = 0;
			return [id, node] as const;
		}),
	);

	getElementById(id: string): FakeNode | null {
		return this.elements.get(id) ?? null;
	}

	createElement(tag: string): FakeNode {
		return new FakeNode(tag);
	}
}

function installPanelEnvironment(
	fakeDocument: FakeDocument,
	storage: MlEvaluationStorage,
	calls: RecordedCall[],
	runResponse: (runId: string) => Response,
	confirm: (message: string) => boolean,
): () => void {
	const oldDocument = globalThis.document;
	const oldFetch = globalThis.fetch;
	const oldStorage = globalThis.sessionStorage;
	const oldConfirm = globalThis.confirm;
	globalThis.document = fakeDocument as unknown as Document;
	globalThis.fetch = async (input, init) => {
		const rawBody = init?.body;
		const call = {
			path: String(input),
			method: init?.method ?? "GET",
			body: rawBody === undefined ? undefined : (JSON.parse(String(rawBody)) as unknown),
			cache: init?.cache,
		};
		calls.push(call);
		if (call.path === "/api/ml/datasets") return response([sourceView()]);
		const runPath = "/api/ml/evaluations/runs/";
		if (call.path.startsWith(runPath)) return runResponse(call.path.slice(runPath.length));
		if (call.path === "/api/ml/evaluations/runs" && call.method === "POST") return responseForPost(call);
		return response({ error: "not found" }, 404);
	};
	Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: storage });
	Object.defineProperty(globalThis, "confirm", { configurable: true, value: confirm });
	return () => {
		globalThis.document = oldDocument;
		globalThis.fetch = oldFetch;
		Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: oldStorage });
		Object.defineProperty(globalThis, "confirm", { configurable: true, value: oldConfirm });
	};
}

function setPanelPredictionFile(fakeDocument: FakeDocument): void {
	const fileInput = fakeDocument.getElementById("ml-evaluation-file");
	assert.ok(fileInput);
	const file = jsonFile();
	fileInput.files = { 0: file, length: 1, item: () => file } as unknown as FileList;
	fileInput.dispatch("change");
}

test("an unknown saved run requires confirmation before replacement and a confirmed run can start again", async () => {
	const pending = {
		schemaVersion: 1,
		kind: "retryable",
		runId,
		datasetId,
		annotationVersionId,
		predictionFileSha256: "d".repeat(64),
	};
	const storage = memoryStorage(JSON.stringify(pending));
	const fakeDocument = new FakeDocument();
	const calls: RecordedCall[] = [];
	const confirmationMessages: string[] = [];
	let shouldConfirm = false;
	const restore = installPanelEnvironment(
		fakeDocument,
		storage,
		calls,
		() => response({ error: "not found" }, 404),
		(message) => {
			confirmationMessages.push(message);
			return shouldConfirm;
		},
	);
	let panel: { dispose: () => void } | undefined;
	try {
		panel = mountMlEvaluationPanel();
		fakeDocument.getElementById("ml-data-open")?.dispatch("click");
		const error = fakeDocument.getElementById("ml-evaluation-error");
		const record = fakeDocument.getElementById("ml-evaluation-record");
		const startButton = fakeDocument.getElementById("ml-evaluation-start");
		const status = fakeDocument.getElementById("ml-evaluation-dataset");
		assert.ok(error);
		assert.ok(record);
		assert.ok(startButton);
		assert.ok(status);
		await waitForCondition(
			() => status.children.length > 1 && error.textContent.length > 0,
			"saved run 404 and source list",
		);
		setPanelPredictionFile(fakeDocument);

		startButton.dispatch("click");
		await waitForCondition(
			() => confirmationMessages.length > 0 || !record.hidden,
			"replacement confirmation or an unintended start response",
		);
		assert.equal(confirmationMessages.length, 1);
		const confirmationMessage = confirmationMessages[0];
		assert.ok(confirmationMessage);
		assert.equal(confirmationMessage.includes(runId), true);
		assert.equal(confirmationMessage.includes("浏览器恢复指针"), true);
		assert.equal(confirmationMessage.includes("本地记录不会删除"), true);
		assert.equal(confirmationMessage.includes("取消"), true);
		assert.equal(storage.values.get(storedKey), JSON.stringify(pending));
		assert.equal(calls.filter((call) => call.method === "POST").length, 0);
		assert.equal(record.hidden, true);

		shouldConfirm = true;
		startButton.dispatch("click");
		await waitForCondition(
			() => calls.filter((call) => call.method === "POST").length === 1,
			"confirmed replacement POST",
		);
		const firstPost = calls.find((call) => call.method === "POST");
		assert.ok(firstPost);
		const replacementRunId = runIdFromBody(firstPost.body);
		assert.notEqual(replacementRunId, runId);
		assert.equal(storedRunId(storage), replacementRunId);
		assert.equal(predictionJsonFromBody(firstPost.body), predictionJson);
		await waitForCondition(() => !record.hidden, "confirmed replacement record");

		startButton.dispatch("click");
		await waitForCondition(
			() => calls.filter((call) => call.method === "POST").length === 2,
			"next confirmed-run POST",
		);
		const posts = calls.filter((call) => call.method === "POST");
		assert.notEqual(runIdFromBody(posts[1]?.body), replacementRunId);
		assert.equal(confirmationMessages.length, 2);
	} finally {
		panel?.dispose();
		restore();
	}
});

test("a manual 404 for another ID preserves the pending ID and its retry button sends that ID", async () => {
	const manualRunId = "20000000-0000-4000-8000-000000000002";
	const predictionFileSha256 = await sha256(new TextEncoder().encode(predictionJson));
	const pending = {
		schemaVersion: 1,
		kind: "retryable",
		runId,
		datasetId,
		annotationVersionId,
		predictionFileSha256,
	};
	const storage = memoryStorage(JSON.stringify(pending));
	const fakeDocument = new FakeDocument();
	const calls: RecordedCall[] = [];
	const confirmationMessages: string[] = [];
	const restore = installPanelEnvironment(
		fakeDocument,
		storage,
		calls,
		() => response({ error: "not found" }, 404),
		(message) => {
			confirmationMessages.push(message);
			return false;
		},
	);
	let panel: { dispose: () => void } | undefined;
	try {
		panel = mountMlEvaluationPanel();
		fakeDocument.getElementById("ml-data-open")?.dispatch("click");
		const error = fakeDocument.getElementById("ml-evaluation-error");
		const source = fakeDocument.getElementById("ml-evaluation-dataset");
		const runIdInput = fakeDocument.getElementById("ml-evaluation-run-id");
		const retryButton = fakeDocument.getElementById("ml-evaluation-retry");
		assert.ok(error);
		assert.ok(source);
		assert.ok(runIdInput);
		assert.ok(retryButton);
		await waitForCondition(
			() => source.children.length > 1 && error.textContent.length > 0,
			"saved run 404 and source list",
		);
		setPanelPredictionFile(fakeDocument);

		runIdInput.value = manualRunId;
		runIdInput.dispatch("input");
		fakeDocument.getElementById("ml-evaluation-read")?.dispatch("click");
		await waitForCondition(() => error.textContent.length > 0, "manual run ID 404 explanation");
		assert.equal(error.textContent.includes(manualRunId), true);
		assert.equal(error.textContent.includes(runId), true);
		assert.equal(error.textContent.includes("按钮"), true);
		assert.equal(retryButton.hidden, false);
		assert.equal(retryButton.disabled, false);
		assert.equal(storage.values.get(storedKey), JSON.stringify(pending));
		assert.equal(calls.filter((call) => call.method === "POST").length, 0);

		retryButton.dispatch("click");
		await waitForCondition(() => calls.filter((call) => call.method === "POST").length === 1, "retry with saved ID");
		const post = calls.find((call) => call.method === "POST");
		assert.ok(post);
		assert.equal(runIdFromBody(post.body), runId);
		assert.notEqual(runIdFromBody(post.body), manualRunId);
		assert.equal(confirmationMessages.length, 0);
	} finally {
		panel?.dispose();
		restore();
	}
});

test("a manual 404 without a saved run ID does not offer a prediction-file retry", async () => {
	const manualRunId = "20000000-0000-4000-8000-000000000002";
	const storage = memoryStorage();
	const fakeDocument = new FakeDocument();
	const calls: RecordedCall[] = [];
	const confirmationMessages: string[] = [];
	const restore = installPanelEnvironment(
		fakeDocument,
		storage,
		calls,
		() => response({ error: "not found" }, 404),
		(message) => {
			confirmationMessages.push(message);
			return false;
		},
	);
	let panel: { dispose: () => void } | undefined;
	try {
		panel = mountMlEvaluationPanel();
		fakeDocument.getElementById("ml-data-open")?.dispatch("click");
		const error = fakeDocument.getElementById("ml-evaluation-error");
		const datasetSelect = fakeDocument.getElementById("ml-evaluation-dataset");
		const runIdInput = fakeDocument.getElementById("ml-evaluation-run-id");
		const retryButton = fakeDocument.getElementById("ml-evaluation-retry");
		assert.ok(error);
		assert.ok(datasetSelect);
		assert.ok(runIdInput);
		assert.ok(retryButton);
		await waitForCondition(() => datasetSelect.children.length > 1, "dataset list read");

		runIdInput.value = manualRunId;
		runIdInput.dispatch("input");
		fakeDocument.getElementById("ml-evaluation-read")?.dispatch("click");
		await waitForCondition(() => error.textContent.length > 0, "manual 404 explanation");
		assert.equal(error.textContent.includes(manualRunId), true);
		assert.equal(error.textContent.includes("没有为此 ID 保存预测文件身份"), true);
		assert.equal(error.textContent.includes("不能重试此评测"), true);
		assert.equal(retryButton.hidden, true);
		assert.equal(
			calls.some((call) => call.method === "POST"),
			false,
		);
		assert.equal(confirmationMessages.length, 0);
	} finally {
		panel?.dispose();
		restore();
	}
});

test("dialog renders local metrics, unknown provenance, and sample text without HTML parsing", async () => {
	const oldDocument = globalThis.document;
	const oldFetch = globalThis.fetch;
	const oldStorage = globalThis.sessionStorage;
	const fakeDocument = new FakeDocument();
	const storage = memoryStorage();
	const calls: RecordedCall[] = [];
	globalThis.document = fakeDocument as unknown as Document;
	globalThis.fetch = async (input, init) => {
		const call = {
			path: String(input),
			method: init?.method ?? "GET",
			body: init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as unknown),
			cache: init?.cache,
		};
		calls.push(call);
		if (call.path === "/api/ml/datasets") return response([sourceView()]);
		if (call.path === "/api/ml/evaluations/runs") return responseForPost(call);
		return response({ error: "not found" }, 404);
	};
	Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: storage });
	try {
		const panel = mountMlEvaluationPanel();
		fakeDocument.getElementById("ml-data-open")?.dispatch("click");
		const dataset = fakeDocument.getElementById("ml-evaluation-dataset");
		const annotation = fakeDocument.getElementById("ml-evaluation-annotation");
		const file = fakeDocument.getElementById("ml-evaluation-file");
		assert.ok(dataset);
		assert.ok(annotation);
		assert.ok(file);
		await waitForCondition(() => dataset.children.length > 1, "local dataset options");
		dataset.value = datasetId;
		dataset.dispatch("change");
		annotation.value = annotationVersionId;
		annotation.dispatch("change");
		const selectedFile = jsonFile();
		file.files = { 0: selectedFile, length: 1, item: () => selectedFile } as unknown as FileList;
		file.dispatch("change");
		assert.equal(fakeDocument.getElementById("ml-evaluation-start")?.disabled, false);
		fakeDocument.getElementById("ml-evaluation-start")?.dispatch("click");
		const recordSummary = fakeDocument.getElementById("ml-evaluation-record-summary");
		assert.ok(recordSummary);
		await waitForCondition(() => recordSummary.textContent.includes("来源：未确认"), "rendered evaluation result");

		assert.equal(calls.at(-1)?.path, "/api/ml/evaluations/runs");
		const metrics = fakeDocument.getElementById("ml-evaluation-metrics");
		const rows = fakeDocument.getElementById("ml-evaluation-results");
		assert.ok(recordSummary);
		assert.ok(metrics);
		assert.ok(rows);
		assert.match(recordSummary.textContent, /来源：未确认/);
		assert.match(metrics.textContent, /准确率50\.00%/);
		assert.match(metrics.textContent, /macro-F133\.33%/);
		assert.match(metrics.textContent, /测试样本2/);
		assert.match(
			fakeDocument.getElementById("ml-evaluation-per-class")?.textContent ?? "",
			/cat.*66\.67%.*dog.*0\.00%/,
		);
		assert.match(
			fakeDocument.getElementById("ml-evaluation-confusion")?.textContent ?? "",
			/真实标签.*预测标签.*cat.*dog/,
		);
		assert.match(rows.textContent, /<img src=x onerror=alert\(1\)>/);
		assert.equal(rows.tabIndex, 0);
		assert.equal(fakeDocument.getElementById("ml-evaluation-record")?.innerHtmlAssigned, false);
		panel.dispose();
	} finally {
		globalThis.document = oldDocument;
		globalThis.fetch = oldFetch;
		Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: oldStorage });
	}
});
