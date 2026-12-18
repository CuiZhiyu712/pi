// Exercises reconnect, cancellation and restart through the real loopback API and Pi SDK.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startServer } from "../src/server.ts";
import { WorkbenchService } from "../src/service.ts";
import type { WorkbenchSnapshot } from "../src/shared.ts";

test("SSE reconnect observes the active run; repeated HTTP cancel settles and restart restores the same session", async () => {
	const dir = await mkdtemp(join(tmpdir(), "workbench-reliability-http-"));
	const profile = join(dir, "profile");
	const entered = Promise.withResolvers<void>();
	let calls = 0;
	const endpoint = createServer((request, response) => {
		request.resume();
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.write(
			'data: {"id":"local","choices":[{"index":0,"delta":{"role":"assistant","content":"local response"},"finish_reason":null}]}\n\n',
		);
		if (++calls === 1) entered.resolve();
		else
			response.end(
				'data: {"id":"local","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
			);
	});
	await new Promise<void>((done) => endpoint.listen(0, "127.0.0.1", done));
	const address = endpoint.address();
	assert.ok(address && typeof address !== "string");
	await mkdir(profile);
	await writeFile(
		join(profile, "models.json"),
		JSON.stringify({
			providers: {
				"local-test": {
					baseUrl: `http://127.0.0.1:${address.port}/v1`,
					api: "openai-completions",
					apiKey: "local-placeholder",
					models: [{ id: "faux" }],
				},
			},
		}),
	);
	let service = await WorkbenchService.create({ cwd: dir, agentDir: profile });
	let host = await startServer({ service, port: 0, publicDir: dir });
	const command = async (path: string, body: object): Promise<WorkbenchSnapshot> => {
		const response = await fetch(`${host.url}${path}`, {
			method: "POST",
			headers: { "content-type": "application/json", Origin: host.url },
			body: JSON.stringify(body),
		});
		assert.equal(response.status, 200, await response.clone().text());
		// Successful JSON from the local server is the integration test's HTTP boundary.
		return (await response.json()) as WorkbenchSnapshot;
	};
	try {
		await command("/api/model", { provider: "local-test", modelId: "faux" });
		const started = await command("/api/prompt", { message: "first local task" });
		await entered.promise;
		const response = await fetch(`${host.url}/api/events`);
		assert.ok(response.body);
		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let frame = "";
		while (!frame.includes("\n\n")) {
			const chunk = await reader.read();
			assert.equal(chunk.done, false);
			frame += decoder.decode(chunk.value, { stream: true });
		}
		await reader.cancel();
		const data = frame.split("\n").find((line) => line.startsWith("data: "));
		assert.ok(data);
		// SSE payload is a wire value owned by the local test server.
		const reconnected = JSON.parse(data.slice(6)) as WorkbenchSnapshot;
		assert.equal(reconnected.activeSessionId, started.activeSessionId);
		assert.equal(reconnected.isStreaming, true);
		assert.equal(reconnected.run.kind, "running");
		assert.ok(reconnected.revision >= started.revision);
		const stopped = await Promise.all([command("/api/abort", {}), command("/api/abort", {})]);
		for (const state of stopped) {
			assert.equal(state.isStreaming, false);
			assert.equal(state.run.kind, "cancelled");
		}
		const id = stopped[0].activeSessionId;
		const epoch = stopped[0].epoch;
		await host.close();
		service = await WorkbenchService.create({ cwd: dir, agentDir: profile });
		host = await startServer({ service, port: 0, publicDir: dir });
		assert.equal(service.snapshot().activeSessionId, id);
		assert.notEqual(service.snapshot().epoch, epoch);
		assert.equal(service.snapshot().isStreaming, false);
		assert.equal(calls, 1, "restoring a session must not resume inference");
		const settled = new Promise<void>((done) => {
			const unsubscribe = service.subscribe(() => {
				if (service.snapshot().run.kind === "succeeded") {
					unsubscribe();
					done();
				}
			});
		});
		await command("/api/prompt", { message: "continue after cancellation" });
		await settled;
		assert.equal(service.snapshot().isStreaming, false);
		assert.equal(service.snapshot().activeSessionId, id);
		assert.equal(service.snapshot().run.kind, "succeeded");
		assert.equal(calls, 2);
	} finally {
		await host.close();
		endpoint.closeAllConnections();
		await new Promise<void>((done) => endpoint.close(() => done()));
		await rm(dir, { recursive: true, force: true });
	}
});
