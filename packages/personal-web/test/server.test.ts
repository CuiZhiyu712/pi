import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OpikIntegration } from "../src/platforms/integration.ts";
import { startServer } from "../src/server.ts";
import { WorkbenchService } from "../src/service.ts";

test("loopback HTTP rejects cross-origin, DNS rebinding, invalid bodies and traversal", async () => {
	const dir = await mkdtemp(join(tmpdir(), "workbench-http-"));
	await writeFile(join(dir, "index.html"), "<html>workbench</html>");
	const service = await WorkbenchService.create({ cwd: dir, agentDir: join(dir, "profile") });
	const host = await startServer({ service, port: 0, publicDir: dir });
	try {
		assert.equal((await fetch(`${host.url}/api/state`)).status, 200);
		assert.equal((await fetch(`${host.url}/api/state`, { headers: { Origin: "https://evil.example" } })).status, 403);
		const foreignHost = await new Promise<number>((done, reject) => {
			const req = request(`${host.url}/api/state`, { headers: { Host: "evil.example" } }, (response) => {
				response.resume();
				done(response.statusCode ?? 0);
			});
			req.on("error", reject);
			req.end();
		});
		assert.equal(foreignHost, 403);
		assert.equal((await fetch(`${host.url}/api/sessions`, { method: "POST", body: "{}" })).status, 415);
		const post = (path: string, body: string) =>
			fetch(`${host.url}${path}`, {
				method: "POST",
				headers: { "content-type": "application/json", Origin: host.url },
				body,
			});
		assert.equal((await post("/api/prompt", '{"message":4}')).status, 400);
		assert.equal((await post("/api/prompt", JSON.stringify({ message: "a".repeat(66000) }))).status, 413);
		assert.equal((await post("/api/sessions/select", '{"id":"../../secret"}')).status, 404);
		assert.equal((await post("/api/branch", '{"id":"../../secret"}')).status, 404);
		assert.equal((await post("/api/fork", '{"id":"unknown"}')).status, 404);
		assert.equal((await post("/api/compact", '{"instructions":4}')).status, 400);
		assert.equal((await post("/api/sessions", "{}")).status, 200);
		const traversal = await new Promise<number>((done, reject) => {
			const req = request(host.url, { path: "/%2e%2e/secret" }, (response) => {
				response.resume();
				done(response.statusCode ?? 0);
			});
			req.on("error", reject);
			req.end();
		});
		assert.equal(traversal, 403);
	} finally {
		await host.close();
		await rm(dir, { recursive: true, force: true });
	}
});
test("history is scoped to the active branch even if the session changes during the read", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "workbench-history-http-"));
	const service = await WorkbenchService.create({ cwd: dir, agentDir: join(dir, "profile") });
	const host = await startServer({ service, port: 0 });
	t.after(async () => {
		await host.close();
		await rm(dir, { recursive: true, force: true });
	});
	const { activeSessionId, branch } = service.snapshot();
	const params = new URLSearchParams({ sessionId: activeSessionId, leafId: branch.leafId ?? "" });
	const url = `${host.url}/api/history?${params}`;
	const empty = await fetch(url);
	assert.equal(empty.status, 200);
	assert.equal(empty.headers.get("cache-control"), "no-store");
	assert.deepEqual((await empty.json()).runs, []);
	assert.equal((await fetch(`${url}&cursor=../x`)).status, 400);
	params.set("leafId", "stale");
	assert.equal((await fetch(`${host.url}/api/history?${params}`)).status, 409);
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	service.history = async () => {
		started.resolve();
		await finish.promise;
		return { runs: [], warning: "old-session-data" };
	};
	const pending = fetch(url);
	await started.promise;
	try {
		await service.newSession();
	} finally {
		finish.resolve();
	}
	const result = await pending;
	assert.equal(result.status, 409);
	assert.doesNotMatch(await result.text(), /old-session-data/);
	assert.equal((await fetch(url)).status, 409);
});

test("SSE sends an initial named state event and closes cleanly", async () => {
	const dir = await mkdtemp(join(tmpdir(), "workbench-sse-"));
	const service = await WorkbenchService.create({ cwd: dir, agentDir: join(dir, "profile") });
	const host = await startServer({ service, port: 0, publicDir: dir });
	try {
		const controller = new AbortController();
		const response = await fetch(`${host.url}/api/events`, { signal: controller.signal });
		const reader = response.body?.getReader();
		assert.ok(reader);
		const chunk = await reader.read();
		assert.match(new TextDecoder().decode(chunk.value), /event: state\ndata: /);
		controller.abort();
	} finally {
		await host.close();
		await rm(dir, { recursive: true, force: true });
	}
});

test("shutdown aborts active Pi work before waiting for a platform export", async () => {
	const dir = await mkdtemp(join(tmpdir(), "workbench-platform-shutdown-"));
	const profile = join(dir, "profile");
	await mkdir(profile);
	const secondRequest = Promise.withResolvers<void>();
	const providerClosed = Promise.withResolvers<void>();
	let calls = 0;
	const provider = createServer((incoming, response) => {
		incoming.resume();
		if (++calls === 1) {
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(
				'data: {"id":"local","choices":[{"index":0,"delta":{"role":"assistant","content":"first complete"},"finish_reason":null}]}\n\n' +
					'data: {"id":"local","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
			);
			return;
		}
		secondRequest.resolve();
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.write(
			'data: {"id":"local","choices":[{"index":0,"delta":{"role":"assistant","content":"waiting"},"finish_reason":null}]}\n\n',
		);
		response.on("close", () => providerClosed.resolve());
	});
	const exportStarted = Promise.withResolvers<void>();
	const releaseExport = Promise.withResolvers<void>();
	const opik = createServer(async (incoming, response) => {
		if (incoming.method === "GET") {
			response.writeHead(404, { "content-type": "application/json" }).end("{}");
			return;
		}
		incoming.resume();
		exportStarted.resolve();
		await releaseExport.promise;
		response.writeHead(503, { "content-type": "application/json" }).end("{}");
	});
	await Promise.all([
		new Promise<void>((done) => provider.listen(0, "127.0.0.1", done)),
		new Promise<void>((done) => opik.listen(0, "127.0.0.1", done)),
	]);
	const providerAddress = provider.address();
	const opikAddress = opik.address();
	assert.ok(providerAddress && typeof providerAddress !== "string" && opikAddress && typeof opikAddress !== "string");
	await writeFile(
		join(profile, "models.json"),
		JSON.stringify({
			providers: {
				"local-test": {
					baseUrl: `http://127.0.0.1:${providerAddress.port}/v1`,
					api: "openai-completions",
					apiKey: "local-placeholder",
					models: [{ id: "faux" }],
				},
			},
		}),
	);
	let service: WorkbenchService | undefined;
	let host: Awaited<ReturnType<typeof startServer>> | undefined;
	let closing: Promise<void> | undefined;
	const closeExportResponse = (url: string, previewId: string): Promise<void> =>
		fetch(`${url}/api/platforms/opik/export`, {
			method: "POST",
			headers: { "content-type": "application/json", Origin: url },
			body: JSON.stringify({ previewId }),
		})
			.then(async (response) => {
				await response.body?.cancel();
			})
			.catch(() => {});
	try {
		service = await WorkbenchService.create({ cwd: dir, agentDir: profile });
		const activeService = service;
		await activeService.setModel("local-test", "faux");
		const firstComplete = Promise.withResolvers<void>();
		const unsubscribe = activeService.subscribe(() => {
			if (activeService.snapshot().run.kind === "succeeded") {
				unsubscribe();
				firstComplete.resolve();
			}
		});
		activeService.prompt("first task");
		await firstComplete.promise;
		const platform = new OpikIntegration(profile, () => activeService.captureExportSource(), {
			url: `http://127.0.0.1:${opikAddress.port}`,
			workspace: "default",
			projectName: "p",
			datasetName: "d",
		});
		host = await startServer({ service: activeService, platform, port: 0, publicDir: dir });
		const activeHost = host;
		const preview = await platform.preview();
		const exportResponse = closeExportResponse(activeHost.url, preview.previewId);
		await exportStarted.promise;
		activeService.prompt("second task");
		await secondRequest.promise;
		assert.equal(activeService.snapshot().run.kind, "running");
		let reentrantClosing: Promise<void> | undefined;
		const unsubscribeReentrant = activeService.subscribe(() => {
			if (activeService.snapshot().run.kind === "cancelling") {
				reentrantClosing = activeHost.close();
				unsubscribeReentrant();
			}
		});
		closing = activeHost.close();
		const repeatedClosing = activeHost.close();
		try {
			assert.equal(repeatedClosing, closing, "repeated close calls share the same promise");
			assert.equal(reentrantClosing, closing, "close is registered before disposal emits cancellation");
			let repeatedSettled = false;
			void repeatedClosing.then(
				() => {
					repeatedSettled = true;
				},
				() => {
					repeatedSettled = true;
				},
			);
			await new Promise<void>((done) => setImmediate(done));
			assert.equal(repeatedSettled, false, "every close caller waits for the held export cleanup");
			assert.equal(
				activeService.snapshot().run.kind,
				"cancelling",
				"Pi cancellation starts while Opik export is pending",
			);
		} finally {
			releaseExport.resolve();
		}
		await closing;
		await exportResponse;
		await providerClosed.promise;
		assert.equal(activeService.snapshot().isStreaming, false);
		assert.equal(activeService.snapshot().run.kind, "cancelled");
	} finally {
		releaseExport.resolve();
		if (host) {
			if (!closing) closing = host.close();
			await closing;
		} else await service?.dispose();
		provider.closeAllConnections();
		opik.closeAllConnections();
		await Promise.all([
			new Promise<void>((done) => provider.close(() => done())),
			new Promise<void>((done) => opik.close(() => done())),
		]);
		await rm(dir, { recursive: true, force: true });
	}
});
