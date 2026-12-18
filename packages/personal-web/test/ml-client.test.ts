// Explicit dataset upload and Label Studio consent stay independent from chat state.
import assert from "node:assert/strict";
import { test } from "node:test";
import type {
	MlAnnotationVersion,
	MlDatasetView,
	MlPendingOperation,
	MlPlatformStatus,
	MlSyncPreview,
	MlSyncState,
} from "../src/ml/integration-types.ts";
import type { MlDataset } from "../src/ml/types.ts";
import {
	labelStudioProjectUrl,
	MlPanelController,
	mountMlPanel,
	presentMlSyncState,
	renderButtonListPreservingFocus,
	writeMlJsonText,
} from "../src/ml-client.ts";

const datasetId = "a".repeat(64);
const otherDatasetId = "b".repeat(64);

function dataset(id = datasetId, classes = ["cat", "dog"]): MlDataset {
	return {
		manifest: {
			schemaVersion: 1,
			id,
			name: "training.csv",
			source: { format: "csv", sha256: id, bytes: 20 },
			createdAt: "2026-12-02T00:00:00.000Z",
			sampleCount: 2,
			classes,
			splitCounts: { train: 1, validation: 0, test: 0, unassigned: 1 },
		},
		samples: [
			{ sample_id: "one", text: "cat text", label: "cat", split: "train" },
			{ sample_id: "two", text: "dog text", label: "dog" },
		],
	};
}

function datasetView(
	value = dataset(),
	sync: MlSyncState = { kind: "local", datasetId: value.manifest.id },
	pendingOperations: MlPendingOperation[] = [],
): MlDatasetView {
	return { dataset: value.manifest, sync, annotationVersions: [], pendingOperations };
}

const ready: MlPlatformStatus = {
	kind: "ready",
	url: "http://localhost:8080",
	userId: 12,
	organizationId: 34,
};

const preview: MlSyncPreview = {
	previewId: "preview-1",
	datasetId,
	target: { url: ready.url ?? "", userId: 12, organizationId: 34 },
	project: { title: "training.csv", description: "Dataset a", label_config: "<View />" },
	tasks: [
		{
			data: { sample_id: "one", text: "<script>literal text</script>" },
			meta: { codex_ml: { dataset_id: datasetId, content_sha256: "d".repeat(64), split: "train" } },
		},
	],
};

const confirmed: MlSyncState = {
	kind: "confirmed",
	operationId: "operation-1",
	datasetId,
	target: { url: ready.url ?? "", userId: 12, organizationId: 34 },
	projectId: 51,
	taskMap: [{ sampleId: "one", taskId: 101 }],
};

function setup() {
	const calls: { path: string; body: unknown }[] = [];
	const replies: (Response | Promise<Response> | Error)[] = [];
	const controller = new MlPanelController(
		() => {},
		async (input, init) => {
			calls.push({
				path: String(input),
				body: init?.body ? JSON.parse(String(init.body)) : undefined,
			});
			const reply = replies.shift();
			assert.ok(reply, "Unexpected HTTP request");
			if (reply instanceof Error) throw reply;
			return reply;
		},
	);
	return { controller, calls, replies };
}

const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

test("refresh invokes the supplied fetch transport without binding the controller", async () => {
	const calls: string[] = [];
	const transport: typeof fetch = function (this: unknown, input: RequestInfo | URL): Promise<Response> {
		const path = String(input);
		calls.push(path);
		if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
		return Promise.resolve(response(path === "/api/ml/status" ? ready : []));
	};
	const controller = new MlPanelController(() => {}, transport);

	await controller.refresh();

	assert.deepEqual(calls.sort(), ["/api/ml/datasets", "/api/ml/status"]);
	assert.equal(controller.state.status?.kind, "ready");
	assert.deepEqual(controller.state.datasets, []);
	assert.equal(controller.state.error, "");
});

class FakeMlPanelElement {
	private readonly owner: FakeMlPanelDocument;
	readonly children: FakeMlPanelElement[] = [];
	readonly dataset: Record<string, string> = {};
	readonly listeners = new Map<string, (event: Event) => void>();
	readonly attributes = new Map<string, string>();
	className = "";
	textContent = "";
	localName: string;
	id: string;
	type = "";
	value = "";
	hidden = false;
	disabled = false;
	href = "";
	target = "";
	rel = "";
	scrollTop = 0;
	focusOptions: FocusOptions | undefined;

	constructor(owner: FakeMlPanelDocument, localName: string, id = "") {
		this.owner = owner;
		this.localName = localName;
		this.id = id;
	}

	append(...nodes: FakeMlPanelElement[]): void {
		this.children.push(...nodes);
	}

	replaceChildren(...nodes: FakeMlPanelElement[]): void {
		if (this.children.some((child) => child.contains(this.owner.activeElement))) this.owner.activeElement = null;
		this.children.splice(0, this.children.length, ...nodes);
	}

	setAttribute(name: string, value: string): void {
		this.attributes.set(name, value);
		if (name === "data-list-item-id") this.dataset.listItemId = value;
	}

	addEventListener(type: string, listener: (event: Event) => void): void {
		this.listeners.set(type, listener);
	}

	dispatch(type: string): void {
		this.listeners.get(type)?.(new Event(type));
	}

	focus(options?: FocusOptions): void {
		this.owner.activeElement = this;
		this.focusOptions = options;
	}

	querySelector<E extends FakeMlPanelElement = FakeMlPanelElement>(selector: string): E | null {
		if (selector !== "[data-list-item-id]:focus") return null;
		const focused = this.findDescendant(
			(child) => child === this.owner.activeElement && child.dataset.listItemId !== undefined,
		);
		return (focused as E | undefined) ?? null;
	}

	findDescendant(predicate: (element: FakeMlPanelElement) => boolean): FakeMlPanelElement | undefined {
		if (predicate(this)) return this;
		for (const child of this.children) {
			const found = child.findDescendant(predicate);
			if (found) return found;
		}
		return undefined;
	}

	contains(target: FakeMlPanelElement | null): boolean {
		return target !== null && this.findDescendant((element) => element === target) !== undefined;
	}
}

class FakeMlPanelDocument {
	activeElement: FakeMlPanelElement | null = null;
	readonly elements = new Map<string, FakeMlPanelElement>();

	constructor() {
		for (const [id, tag] of mlPanelElementTags) this.elements.set(id, new FakeMlPanelElement(this, tag, id));
	}

	getElementById(id: string): FakeMlPanelElement | null {
		return this.elements.get(id) ?? null;
	}

	createElement(tag: string): FakeMlPanelElement {
		return new FakeMlPanelElement(this, tag);
	}

	createTextNode(text: string): FakeMlPanelElement {
		const node = new FakeMlPanelElement(this, "#text");
		node.textContent = text;
		return node;
	}
}

const mlPanelElementTags = [
	["ml-status", "p"],
	["ml-target", "p"],
	["ml-link", "a"],
	["ml-refresh", "button"],
	["ml-datasets", "div"],
	["ml-file", "input"],
	["ml-name", "input"],
	["ml-classes", "textarea"],
	["ml-upload", "button"],
	["ml-dataset-summary", "p"],
	["ml-samples", "div"],
	["ml-preview-button", "button"],
	["ml-preview-section", "section"],
	["ml-preview-project", "pre"],
	["ml-preview-tasks", "pre"],
	["ml-sync-button", "button"],
	["ml-sync-state", "div"],
	["ml-pending-operations", "div"],
	["ml-reconcile", "button"],
	["ml-annotations-button", "button"],
	["ml-annotation-summary", "p"],
	["ml-annotation-rows", "div"],
	["ml-error", "p"],
	["ml-upload-form", "form"],
] as const;

async function selectReadyDataset(
	controller: MlPanelController,
	replies: (Response | Promise<Response> | Error)[],
	value = dataset(),
	sync: MlSyncState = { kind: "local", datasetId: value.manifest.id },
): Promise<void> {
	replies.push(response(ready), response([datasetView(value, sync)]), response(value));
	await controller.refresh();
	await controller.selectDataset(value.manifest.id);
}

test("upload validates file boundary, preserves UTF-8 BOM, and never starts synchronization", async () => {
	const { controller, calls, replies } = setup();
	const content = "\uFEFFsample_id,text,label\none,猫,cat\ntwo,dog,dog";
	const file = new File([content], "training.csv", { type: "text/csv" });
	const created = dataset();
	replies.push(response(created), response([datasetView(created)]));
	await controller.upload(file, "training.csv", " cat \n\n dog \n");

	assert.deepEqual(calls, [
		{
			path: "/api/ml/datasets",
			body: { name: "training.csv", format: "csv", content, classes: ["cat", "dog"] },
		},
		{ path: "/api/ml/datasets", body: undefined },
	]);
	assert.equal(controller.state.selectedDatasetId, datasetId);
	assert.equal(
		calls.some((call) => call.path.endsWith("/sync")),
		false,
	);
});

test("upload rejects unsupported extensions, oversized files, and invalid UTF-8 before HTTP", async () => {
	const { controller, calls } = setup();
	await controller.upload(new File(["{}"], "data.jsonl"), "data", "cat\ndog");
	assert.match(controller.state.error, /CSV 或 JSON/);
	await controller.upload(new File([new Uint8Array(1024 * 1024 + 1)], "large.csv"), "large", "cat\ndog");
	assert.match(controller.state.error, /1 MiB/);
	await controller.upload(new File([Uint8Array.from([0xc3, 0x28])], "broken.csv"), "broken", "cat\ndog");
	assert.match(controller.state.error, /UTF-8/);
	assert.equal(calls.length, 0);
});

test("upload reserves the controller before asynchronous file reads to prevent duplicate submissions", async () => {
	const { controller, calls, replies } = setup();
	let finishRead!: (value: ArrayBuffer) => void;
	const bytes = new Promise<ArrayBuffer>((resolve) => {
		finishRead = resolve;
	});
	const file = new File(["{}"], "one.json");
	Object.defineProperty(file, "arrayBuffer", { value: () => bytes });
	const created = dataset();
	replies.push(response(created), response([datasetView(created)]));
	const first = controller.upload(file, "one", "cat\ndog");
	const operationWhileReading = controller.state.operation;
	const second = controller.upload(file, "one", "cat\ndog");
	const content = new ArrayBuffer(2);
	new Uint8Array(content).set([123, 125]);
	finishRead(content);
	const results = await Promise.all([first, second]);

	assert.equal(operationWhileReading, "uploading");
	assert.deepEqual(results, [true, false]);
	assert.equal(calls.filter((call) => call.path === "/api/ml/datasets" && call.body !== undefined).length, 1);
});

test("preview displays server-owned project and tasks without uploading either", async () => {
	const { controller, calls, replies } = setup();
	await selectReadyDataset(controller, replies);
	replies.push(response(preview));
	await controller.preview();

	assert.deepEqual(calls.at(-1), { path: "/api/ml/preview", body: { datasetId } });
	assert.equal(controller.state.preview?.project.label_config, "<View />");
	assert.equal(controller.state.preview?.tasks[0]?.data.text, "<script>literal text</script>");
	assert.equal(
		calls.some((call) => call.path === "/api/ml/sync"),
		false,
	);
});

test("HTTP errors show only host-safe messages and fall back to status for unknown bodies", async () => {
	const { controller, replies } = setup();
	await selectReadyDataset(controller, replies);
	replies.push(response({ error: "Dataset row is missing the required text field" }, 400));
	await controller.preview();
	assert.equal(controller.state.error, "Dataset row is missing the required text field");

	replies.push(response({ error: { token: "secret" } }, 503));
	await controller.preview();
	assert.equal(controller.state.error, "机器学习数据服务请求失败 (503)。");
	assert.doesNotMatch(controller.state.error, /secret/);

	replies.push(new Response("token-secret", { status: 502 }));
	await controller.preview();
	assert.equal(controller.state.error, "机器学习数据服务请求失败 (502)。");
	assert.doesNotMatch(controller.state.error, /token-secret/);
});

test("preview JSON is written as literal text, never interpreted as markup", () => {
	let assignedHtml = false;
	const target = {
		textContent: "",
		set innerHTML(_value: string) {
			assignedHtml = true;
		},
	};
	writeMlJsonText(target, { text: "<script>literal text</script>" });
	assert.equal(target.textContent, '{\n  "text": "<script>literal text</script>"\n}');
	assert.equal(assignedHtml, false);
});

test("changing proposed classes invalidates an existing import preview", async () => {
	const { controller, replies } = setup();
	await selectReadyDataset(controller, replies);
	replies.push(response(preview));
	await controller.preview();
	assert.equal(controller.canSync, true);
	controller.invalidateConsent();
	assert.equal(controller.state.preview, undefined);
	assert.equal(controller.canSync, false);
});

test("confirmation sends only preview ID and ignores a second click while busy", async () => {
	const { controller, calls, replies } = setup();
	await selectReadyDataset(controller, replies);
	replies.push(response(preview));
	await controller.preview();
	let finish!: (result: Response) => void;
	replies.push(
		new Promise<Response>((resolve) => {
			finish = resolve;
		}),
	);
	const pending = controller.sync();
	await controller.sync();
	assert.deepEqual(calls.at(-1), { path: "/api/ml/sync", body: { previewId: "preview-1" } });
	assert.equal(calls.filter((call) => call.path === "/api/ml/sync").length, 1);
	finish(response(confirmed));
	await pending;
	assert.deepEqual(controller.state.sync, confirmed);
	assert.equal(controller.state.preview, undefined);
});

test("a lost confirmation response requires refreshing server-owned state before any retry", async () => {
	const { controller, calls, replies } = setup();
	await selectReadyDataset(controller, replies);
	replies.push(response(preview));
	await controller.preview();
	replies.push(new Error("https://user:secret@example.test/token-secret"));
	await controller.sync();
	assert.equal(controller.state.requiresRefresh, true);
	assert.equal(controller.canPreview, false);
	assert.doesNotMatch(controller.state.error, /secret|example\.test/);
	await controller.sync();
	assert.equal(calls.filter((call) => call.path === "/api/ml/sync").length, 1);

	const uncertain: MlSyncState = {
		kind: "uncertain",
		operationId: "operation-after-refresh",
		datasetId,
		target: confirmed.target,
		stage: "project",
		reason: "result unknown",
	};
	replies.push(response(ready), response([datasetView(dataset(), uncertain)]));
	await controller.refresh();
	assert.equal(controller.state.requiresRefresh, false);
	assert.equal(controller.canReconcile, true);
	assert.deepEqual(controller.state.sync, uncertain);
});

test("changing datasets invalidates consent and late previews cannot replace the new selection", async () => {
	const { controller, replies } = setup();
	replies.push(response(ready), response([datasetView(), datasetView(dataset(otherDatasetId))]), response(dataset()));
	await controller.refresh();
	await controller.selectDataset(datasetId);
	let finishPreview!: (result: Response) => void;
	replies.push(
		new Promise<Response>((resolve) => {
			finishPreview = resolve;
		}),
	);
	const pending = controller.preview();
	replies.push(response(dataset(otherDatasetId)));
	await controller.selectDataset(otherDatasetId);
	finishPreview(response({ ...preview, datasetId }));
	await pending;

	assert.equal(controller.state.selectedDatasetId, otherDatasetId);
	assert.equal(controller.state.dataset?.manifest.id, otherDatasetId);
	assert.equal(controller.state.preview, undefined);
});

test("uncertain synchronization permits only reconciliation until outcome is known", async () => {
	const { controller, calls, replies } = setup();
	await selectReadyDataset(controller, replies);
	replies.push(response(preview));
	await controller.preview();
	const uncertain: MlSyncState = {
		kind: "uncertain",
		operationId: "operation-uncertain",
		datasetId,
		target: confirmed.target,
		stage: "project",
		reason: "Connection ended before confirmation",
	};
	replies.push(response(uncertain));
	await controller.sync();
	assert.equal(controller.canReconcile, true);
	assert.equal(controller.canPreview, false);
	await controller.preview();
	await controller.sync();
	assert.equal(calls.filter((call) => call.path === "/api/ml/sync").length, 1);

	const prepared: MlSyncState = { ...uncertain, kind: "prepared" };
	replies.push(response(prepared));
	await controller.reconcile();
	assert.deepEqual(calls.at(-1), { path: "/api/ml/reconcile", body: { operationId: "operation-uncertain" } });
	assert.deepEqual(controller.state.sync, prepared);
	assert.equal(controller.canPreview, true);
});

test("an uncertain receipt for target A permits preview for ready target B only", async () => {
	const { controller, replies } = setup();
	const statusB: MlPlatformStatus = {
		kind: "ready",
		url: "http://127.0.0.1:8081",
		userId: 12,
		organizationId: 34,
	};
	const receiptA: MlSyncState = {
		kind: "uncertain",
		operationId: "operation-target-a",
		datasetId,
		target: { url: "http://127.0.0.1:8080", userId: 12, organizationId: 34 },
		stage: "project",
		reason: "result unknown",
	};
	const previewB: MlSyncPreview = {
		...preview,
		previewId: "preview-target-b",
		target: { url: statusB.url ?? "", userId: 12, organizationId: 34 },
	};
	replies.push(response(statusB), response([datasetView(dataset(), receiptA)]), response(dataset()));
	await controller.refresh();
	await controller.selectDataset(datasetId);

	assert.equal(controller.canPreview, true);
	replies.push(response(previewB));
	await controller.preview();
	assert.equal(controller.state.preview?.target.url, statusB.url);
	assert.equal(controller.canSync, true);

	controller.state.status = { ...statusB, organizationId: 35 };
	assert.equal(controller.canSync, false);
});

test("one inferred class can be saved locally but cannot be synchronized", async () => {
	const { controller, replies, calls } = setup();
	const oneClass = dataset(datasetId, ["cat"]);
	const file = new File(["sample_id,text,label\none,cat text,cat"], "one.csv");
	replies.push(response(oneClass), response([datasetView(oneClass)]));
	await controller.upload(file, "one.csv", "");
	await controller.preview();
	assert.deepEqual(calls[0], {
		path: "/api/ml/datasets",
		body: { name: "one.csv", format: "csv", content: "sample_id,text,label\none,cat text,cat" },
	});
	assert.match(controller.state.error, /至少两个类别/);
	assert.equal(
		calls.some((call) => call.path === "/api/ml/preview"),
		false,
	);
});

test("annotation snapshots preserve unlabeled and conflict states", async () => {
	const { controller, calls, replies } = setup();
	await selectReadyDataset(controller, replies, dataset(), confirmed);
	const annotations: MlAnnotationVersion = {
		id: "annotation-version-1",
		datasetId,
		projectId: 51,
		createdAt: "2026-12-02T00:01:00.000Z",
		labeledCount: 1,
		unlabeledCount: 1,
		conflictCount: 1,
		rows: [
			{ sampleId: "one", taskId: 101, status: "conflict", annotations: [] },
			{ sampleId: "two", taskId: 102, status: "unlabeled", annotations: [] },
		],
	};
	replies.push(response(annotations));
	await controller.loadAnnotations();

	assert.deepEqual(calls.at(-1), { path: "/api/ml/annotations", body: { datasetId } });
	assert.equal(controller.state.annotations?.unlabeledCount, 1);
	assert.equal(controller.state.annotations?.conflictCount, 1);
	assert.equal(controller.state.annotations?.rows[0]?.status, "conflict");
});

test("unavailable ML service reports a local safe error and does not depend on chat state", async () => {
	const { controller, replies } = setup();
	replies.push(new Error("https://user:secret@label-studio.invalid/token-secret"), response([]));
	await controller.refresh();

	assert.equal(controller.state.status?.kind, "unavailable");
	assert.match(controller.state.error, /机器学习数据服务/);
	assert.doesNotMatch(controller.state.error, /secret|label-studio\.invalid/);
	assert.deepEqual(controller.state.datasets, []);
});

test("Label Studio project links use the backend-validated loopback root", () => {
	assert.equal(labelStudioProjectUrl("http://127.0.0.1:8080", 51), "http://127.0.0.1:8080/projects/51/data");
});

test("confirmed project links stay bound to their receipt when current status changes", () => {
	const oldReceipt: MlSyncState = {
		...confirmed,
		target: { ...confirmed.target, url: "http://127.0.0.1:8080" },
	};
	const currentStatus: MlPlatformStatus = { ...ready, url: "http://127.0.0.1:8081" };
	const { controller } = setup();
	controller.state.status = currentStatus;
	controller.state.sync = oldReceipt;
	const presentation = presentMlSyncState(controller.state.sync);

	assert.equal(presentation.projectUrl, "http://127.0.0.1:8080/projects/51/data");
	assert.notEqual(presentation.projectUrl, labelStudioProjectUrl(currentStatus.url ?? "", confirmed.projectId));
	assert.equal(presentation.taskIds, "one: 101");
});

test("dataset list keeps focus on the same item across refreshes and leaves outside focus alone", async () => {
	const originalDocument = globalThis.document;
	const originalFetch = globalThis.fetch;
	const panelDocument = new FakeMlPanelDocument();
	const replies: Response[] = [response(ready), response([datasetView()])];
	const fetch: typeof globalThis.fetch = async () => {
		const reply = replies.shift();
		assert.ok(reply, "Unexpected HTTP request");
		return reply;
	};
	globalThis.document = panelDocument as unknown as Document;
	globalThis.fetch = fetch;
	try {
		const panel = mountMlPanel();
		panel.activate();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		const list = panelDocument.getElementById("ml-datasets");
		assert.ok(list);
		const oldButton = list.children[0];
		assert.ok(oldButton);
		list.scrollTop = 73;
		oldButton.focus();
		replies.push(response(dataset()));
		oldButton.dispatch("click");
		await new Promise<void>((resolve) => setTimeout(resolve, 0));

		const renderedButton = list.children[0];
		assert.ok(renderedButton);
		assert.notEqual(renderedButton, oldButton);
		assert.equal(panelDocument.activeElement, renderedButton);
		assert.deepEqual(renderedButton.focusOptions, { preventScroll: true });
		assert.equal(list.scrollTop, 73);

		const outsideInput = panelDocument.getElementById("ml-name");
		assert.ok(outsideInput);
		outsideInput.focus();
		replies.push(response(ready), response([datasetView()]));
		await panel.refresh();
		assert.equal(panelDocument.activeElement, outsideInput);
	} finally {
		globalThis.document = originalDocument;
		globalThis.fetch = originalFetch;
	}
});

test("filtering out the focused list item does not focus an unrelated item", () => {
	const panelDocument = new FakeMlPanelDocument();
	const list = new FakeMlPanelElement(panelDocument, "div");
	const filteredButton = new FakeMlPanelElement(panelDocument, "button");
	filteredButton.dataset.listItemId = "filtered";
	list.append(filteredButton);
	filteredButton.focus();
	const replacement = new FakeMlPanelElement(panelDocument, "button");
	replacement.dataset.listItemId = "remaining";

	// This fake supplies the DOM list methods used by both real renderers.
	renderButtonListPreservingFocus(list as unknown as HTMLElement, (renderedList) => {
		const button = replacement as unknown as HTMLButtonElement;
		renderedList.append(button);
		return new Map([["remaining", button]]);
	});

	assert.equal(panelDocument.activeElement, null);
	assert.equal(replacement.focusOptions, undefined);
});

test("a resolved old-target operation stays visible and cannot replace the active sync receipt", async () => {
	const originalDocument = globalThis.document;
	const originalFetch = globalThis.fetch;
	const panelDocument = new FakeMlPanelDocument();
	const targetA = { url: ready.url ?? "", userId: 12, organizationId: 34 };
	const statusB: MlPlatformStatus = {
		kind: "ready",
		url: "http://127.0.0.1:8081",
		userId: 15,
		organizationId: 42,
	};
	const targetB = { url: statusB.url ?? "", userId: 15, organizationId: 42 };
	const uncertainA: MlPendingOperation = {
		kind: "uncertain",
		operationId: "operation-A",
		datasetId,
		target: targetA,
		stage: "project",
		reason: "The A response was lost",
	};
	const previewB: MlSyncPreview = { ...preview, previewId: "preview-B", target: targetB };
	const confirmedB: MlSyncState = { ...confirmed, operationId: "operation-B", target: targetB, projectId: 72 };
	const confirmedA: MlSyncState = { ...confirmed, operationId: "operation-A", target: targetA, projectId: 73 };
	const replies: Response[] = [];
	const calls: { path: string; body: unknown }[] = [];
	const fetch: typeof globalThis.fetch = async (input, init) => {
		calls.push({
			path: String(input),
			body: init?.body ? JSON.parse(String(init.body)) : undefined,
		});
		const reply = replies.shift();
		assert.ok(reply, "Unexpected HTTP request");
		return reply;
	};
	globalThis.document = panelDocument as unknown as Document;
	globalThis.fetch = fetch;
	try {
		const panel = mountMlPanel();
		replies.push(response(ready), response([datasetView(dataset(), uncertainA, [uncertainA])]));
		await panel.refresh();
		const datasetList = panelDocument.getElementById("ml-datasets");
		assert.ok(datasetList);
		const datasetButton = datasetList.children[0];
		assert.ok(datasetButton);
		replies.push(response(dataset()));
		datasetButton.dispatch("click");
		await new Promise<void>((resolve) => setTimeout(resolve, 0));

		replies.push(response(statusB), response([datasetView(dataset(), uncertainA, [uncertainA])]));
		await panel.refresh();
		const previewButton = panelDocument.getElementById("ml-preview-button");
		assert.ok(previewButton);
		assert.equal(previewButton.disabled, false);
		replies.push(response(previewB));
		previewButton.dispatch("click");
		await new Promise<void>((resolve) => setTimeout(resolve, 0));

		const syncButton = panelDocument.getElementById("ml-sync-button");
		assert.ok(syncButton);
		assert.equal(syncButton.disabled, false);
		replies.push(response(confirmedB));
		syncButton.dispatch("click");
		await new Promise<void>((resolve) => setTimeout(resolve, 0));

		const pendingList = panelDocument.getElementById("ml-pending-operations");
		assert.ok(pendingList);
		let historyButton = pendingList.findDescendant(
			(element) => element.dataset.listItemId === uncertainA.operationId,
		);
		assert.ok(historyButton);
		assert.equal(historyButton.disabled, true);
		const operationRow = pendingList.children.find((element) => element.className.includes("ml-pending-operation"));
		assert.ok(operationRow);
		const details = operationRow.children[0];
		assert.ok(details);
		assert.match(details.textContent, /operation-A/);
		assert.match(details.textContent, /http:\/\/localhost:8080/);
		assert.match(details.textContent, /用户 12/);
		assert.match(details.textContent, /组织 34/);
		assert.match(details.textContent, /项目创建/);
		assert.match(operationRow.children[2]?.textContent ?? "", /切回原目标后核对/);
		const reconcileCount = calls.filter((call) => call.path === "/api/ml/reconcile").length;
		historyButton.dispatch("click");
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		assert.equal(calls.filter((call) => call.path === "/api/ml/reconcile").length, reconcileCount);

		replies.push(response(ready), response([datasetView(dataset(), confirmedB, [uncertainA])]));
		await panel.refresh();
		historyButton = pendingList.findDescendant((element) => element.dataset.listItemId === uncertainA.operationId);
		assert.ok(historyButton);
		assert.equal(historyButton.disabled, false);
		replies.push(response(confirmedA));
		historyButton.dispatch("click");
		historyButton.dispatch("click");
		await new Promise<void>((resolve) => setTimeout(resolve, 0));

		assert.deepEqual(calls.at(-1), { path: "/api/ml/reconcile", body: { operationId: "operation-A" } });
		assert.equal(calls.filter((call) => call.path === "/api/ml/reconcile").length, 1);
		assert.equal(
			pendingList.findDescendant((element) => element.dataset.listItemId === uncertainA.operationId),
			undefined,
		);
		const syncState = panelDocument.getElementById("ml-sync-state");
		assert.ok(syncState);
		assert.match(syncState.children[0]?.textContent ?? "", /项目 72/);
		assert.equal(
			syncState.children.find((element) => element.localName === "a")?.href,
			`${targetB.url}/projects/72/data`,
		);
	} finally {
		globalThis.document = originalDocument;
		globalThis.fetch = originalFetch;
	}
});

test("same-ID upload keeps the existing pending ledger when list refresh fails", async () => {
	const { controller, replies } = setup();
	const uncertain: MlPendingOperation = {
		kind: "uncertain",
		operationId: "operation-existing",
		datasetId,
		target: confirmed.target,
		stage: "tasks",
		projectId: confirmed.projectId,
		reason: "The task result is unknown",
	};
	const annotationVersion = {
		id: "annotation-existing",
		datasetId,
		projectId: confirmed.projectId,
		createdAt: "2026-12-02T00:02:00.000Z",
		labeledCount: 1,
		unlabeledCount: 0,
		conflictCount: 0,
	};
	const existingView = {
		...datasetView(dataset(), uncertain, [uncertain]),
		annotationVersions: [annotationVersion],
	};
	replies.push(response(ready), response([existingView]), response(dataset()));
	await controller.refresh();
	await controller.selectDataset(datasetId);

	replies.push(response(dataset()), new Error("dataset list is unavailable"));
	const saved = await controller.upload(new File(["sample_id,text\nthree,new"], "new.csv"), "new.csv", "cat\ndog");

	assert.equal(saved, true);
	assert.equal(controller.state.sync?.kind, "uncertain");
	assert.equal(controller.state.datasets[0]?.pendingOperations[0]?.operationId, "operation-existing");
	assert.deepEqual(controller.state.datasets[0]?.annotationVersions, [annotationVersion]);
	assert.equal(controller.state.requiresRefresh, true);
	assert.match(controller.state.error, /列表未能刷新/);
	assert.equal(controller.canPreview, false);
});
