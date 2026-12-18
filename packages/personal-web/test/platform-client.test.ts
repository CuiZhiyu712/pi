// Explicit export consent and stale-preview guards at the browser HTTP boundary.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type PlatformContext, PlatformPanelController } from "../src/platform-client.ts";
import type { WorkbenchSnapshot } from "../src/shared.ts";

const snapshot: WorkbenchSnapshot = {
	epoch: "host",
	revision: 1,
	workspace: { path: "/workspace", name: "workspace", readOnly: true },
	activeSessionId: "session",
	sessions: [],
	models: [],
	selectedModel: null,
	isStreaming: false,
	run: { kind: "succeeded", id: "run" },
	isMutating: false,
	recoveryWarning: null,
	projectionVersion: 0,
	branch: { leafId: "leaf", entries: [] },
	messages: [],
	trace: [],
	error: null,
	roadmap: [],
};
const ready = {
	kind: "ready",
	url: "http://localhost:5173",
	workspace: "personal-workspace",
	projectName: "agent",
	datasetName: "tasks",
};
const preview = {
	previewId: "preview-1",
	target: { url: ready.url, workspace: ready.workspace, projectName: "agent", datasetName: "tasks" },
	payload: { text: "<script>secret</script>", token: "[REDACTED]" },
};
const confirmed = {
	kind: "confirmed",
	exportId: "export-1",
	traceId: "trace-1",
	datasetId: "dataset-1",
	itemId: "item-1",
	url: ready.url,
};

function setup() {
	let context: PlatformContext = { snapshot, connected: true, pending: false };
	const calls: { path: string; body: unknown }[] = [];
	const replies: (Response | Promise<Response>)[] = [];
	const controller = new PlatformPanelController(
		() => context,
		() => {},
		async (path, init) => {
			calls.push({ path: String(path), body: init?.body ? JSON.parse(String(init.body)) : undefined });
			const response = replies.shift();
			assert.ok(response, "Unexpected HTTP request");
			return response;
		},
	);
	return {
		controller,
		calls,
		replies,
		setContext(next: PlatformContext) {
			context = next;
			controller.update();
		},
	};
}
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

test("refresh calls the browser transport without binding the controller as its receiver", async () => {
	const calls: string[] = [];
	const transport: typeof fetch = function (this: unknown, input: RequestInfo | URL): Promise<Response> {
		calls.push(String(input));
		if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
		return Promise.resolve(response(ready));
	};
	const controller = new PlatformPanelController(
		() => ({ snapshot, connected: true, pending: false }),
		() => {},
		transport,
	);

	await controller.refresh();

	assert.deepEqual(calls, ["/api/platforms/opik"]);
	assert.equal(controller.state.status?.kind, "ready");
});

test("preview does not upload and confirmation sends only the server preview identifier", async () => {
	const { controller, calls, replies } = setup();
	replies.push(response(ready), response(preview), response(confirmed));
	await controller.refresh();
	assert.equal(controller.state.status?.workspace, ready.workspace);
	await controller.preview();
	assert.deepEqual(
		calls.map((call) => call.path),
		["/api/platforms/opik", "/api/platforms/opik/preview"],
	);
	assert.deepEqual(controller.state.preview?.payload, preview.payload);
	assert.equal(controller.state.preview?.target.workspace, ready.workspace);
	await controller.export();
	assert.deepEqual(calls[2], { path: "/api/platforms/opik/export", body: { previewId: "preview-1" } });
	assert.equal(controller.state.result?.traceId, "trace-1");
	assert.equal(controller.canExport, false);
});

test("disabled, unavailable, disconnected, streaming and mutation states prohibit export work", async () => {
	for (const kind of ["disabled", "unavailable"] as const) {
		const { controller, replies, calls } = setup();
		replies.push(response({ kind }));
		await controller.refresh();
		await controller.preview();
		await controller.export();
		assert.equal(calls.length, 1);
	}
	for (const context of [
		{ snapshot, connected: false, pending: false },
		{ snapshot, connected: true, pending: true },
		{ snapshot: { ...snapshot, isMutating: true }, connected: true, pending: false },
		{ snapshot: { ...snapshot, isStreaming: true }, connected: true, pending: false },
		{ snapshot: { ...snapshot, run: { kind: "preparing" as const, id: "next" } }, connected: true, pending: false },
	]) {
		const { controller, replies, calls, setContext } = setup();
		replies.push(response(ready), response(preview), response(ready));
		await controller.refresh();
		await controller.preview();
		setContext(context);
		await controller.preview();
		await controller.export();
		await controller.refresh();
		assert.equal(calls.length, 3, "Platform refresh remains available while chat is busy");
		assert.equal(controller.state.preview, undefined);
	}
});

test("refresh and session changes discard consent; late preview responses cannot restore it", async () => {
	const { controller, replies, setContext } = setup();
	let resolve!: (response: Response) => void;
	replies.push(
		response(ready),
		new Promise<Response>((done) => {
			resolve = done;
		}),
	);
	await controller.refresh();
	const pending = controller.preview();
	setContext({ snapshot: { ...snapshot, activeSessionId: "another", revision: 2 }, connected: true, pending: false });
	resolve(response(preview));
	await pending;
	assert.equal(controller.state.preview, undefined);
	replies.push(response(preview), response(ready));
	await controller.preview();
	assert.ok(controller.canExport);
	await controller.refresh();
	assert.equal(controller.canExport, false);
});

test("HTTP errors stay local, preserve retry consent and block duplicate confirmations", async () => {
	const { controller, replies, calls } = setup();
	replies.push(response(ready), response({ error: "preview unavailable" }, 503), response(preview));
	await controller.refresh();
	await controller.preview();
	assert.equal(controller.state.error, "preview unavailable");
	await controller.preview();
	let resolve!: (response: Response) => void;
	replies.push(
		new Promise<Response>((done) => {
			resolve = done;
		}),
	);
	const submitting = controller.export();
	await controller.export();
	assert.equal(calls.filter((call) => call.path.endsWith("/export")).length, 1);
	resolve(response({ error: "Opik timeout; retry available" }, 504));
	await submitting;
	assert.equal(controller.state.error, "Opik timeout; retry available");
	assert.ok(controller.canExport);
	replies.push(response(confirmed));
	await controller.export();
	assert.equal(controller.state.result?.itemId, "item-1");
	assert.equal(controller.state.error, "");
});

test("refresh failure blocks export and can recover without changing the chat snapshot", async () => {
	const { controller, replies, setContext } = setup();
	replies.push(response(ready), response(preview), response({ error: "Connection refused: Opik" }, 503));
	await controller.refresh();
	await controller.preview();
	await controller.refresh();
	assert.equal(controller.state.status?.kind, "unavailable");
	assert.equal(controller.state.status?.error, "Connection refused: Opik");
	assert.equal(controller.canExport, false);
	replies.push(response(ready), response(preview));
	await controller.refresh();
	await controller.preview();
	assert.equal(controller.canExport, true);
	setContext({ snapshot: { ...snapshot, revision: 2 }, connected: true, pending: false });
	assert.equal(controller.state.preview, undefined);
	assert.equal(snapshot.error, null);
	assert.deepEqual(snapshot.run, { kind: "succeeded", id: "run" });
});

test("refresh during preview discards its late response and never polls during ordinary snapshot updates", async () => {
	const { controller, replies, calls, setContext } = setup();
	let resolve!: (response: Response) => void;
	replies.push(
		response(ready),
		new Promise<Response>((done) => {
			resolve = done;
		}),
		response(ready),
	);
	await controller.refresh();
	const pending = controller.preview();
	await controller.refresh();
	resolve(response(preview));
	await pending;
	assert.equal(controller.state.preview, undefined);
	for (let revision = 2; revision < 20; revision++) {
		setContext({ snapshot: { ...snapshot, revision }, connected: true, pending: false });
	}
	assert.equal(calls.length, 3);
});
