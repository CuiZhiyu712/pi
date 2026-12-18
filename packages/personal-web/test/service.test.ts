import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgentSession, DefaultResourceLoader, type PromptOptions } from "@earendil-works/pi-coding-agent";
import { buildExportPreview } from "../src/platforms/export-source.ts";
import { WorkbenchService } from "../src/service.ts";
import { SessionRecovery } from "../src/session-recovery.ts";

test("export capture redacts static profile credentials from ordinary text without exposing a secret collection", async () => {
	const fixture = await localFixture();
	try {
		await sendAndWait(
			fixture.service,
			"values: opaque-provider-credential opaque-model-credential opaque-access-credential opaque-refresh-credential opaque-header-credential; reference $PERSONAL_PROFILE_TEST_ENV",
		);
		await writeFile(
			join(fixture.options.agentDir, "auth.json"),
			JSON.stringify({
				"local-test": { type: "api_key", key: "opaque-provider-credential" },
				"oauth-test": {
					type: "oauth",
					access: "opaque-access-credential",
					refresh: "opaque-refresh-credential",
					expires: 0,
				},
			}),
		);
		await writeFile(
			join(fixture.options.agentDir, "models.json"),
			JSON.stringify({
				providers: {
					"local-test": {
						apiKey: "opaque-model-credential",
						headers: { "x-api-key": "opaque-header-credential" },
						models: [{ id: "faux" }],
					},
				},
			}),
		);
		const captured = fixture.service.captureExportSource();
		const preview = buildExportPreview(captured);
		const encoded = JSON.stringify(preview);
		for (const secret of [
			"opaque-provider-credential",
			"opaque-model-credential",
			"opaque-access-credential",
			"opaque-refresh-credential",
			"opaque-header-credential",
		])
			assert.ok(!encoded.includes(secret), secret);
		assert.ok(!JSON.stringify(captured).includes("opaque-provider-credential"));
		assert.match(encoded, /\$PERSONAL_PROFILE_TEST_ENV/);
		assert.deepEqual(Object.keys(captured).sort(), [
			"entries",
			"leafId",
			"projectionVersion",
			"run",
			"sessionId",
			"trace",
		]);
		assert.match(
			fixture.service.snapshot().messages[0].text,
			/opaque-provider-credential/,
			"export must not rewrite the local conversation",
		);
	} finally {
		await fixture.close();
	}
});

test("export capture uses native branch ids without mutating snapshots, sessions or contacting a model", async () => {
	const fixture = await localFixture();
	try {
		const service = fixture.service;
		assert.equal(service.captureExportSource().entries.length, 0);
		await sendAndWait(service, "export first");
		const leaf = service.snapshot().branch.leafId;
		await sendAndWait(service, "excluded branch tail");
		assert.ok(leaf);
		await service.branch(leaf);
		const before = service.snapshot();
		const calls = fixture.requests();
		const captured = service.captureExportSource();
		assert.equal(service.snapshot(), before);
		assert.equal(captured.sessionId, before.activeSessionId);
		assert.equal(captured.leafId, leaf);
		assert.equal(captured.projectionVersion, before.projectionVersion);
		assert.deepEqual(
			captured.entries.map((entry) => entry.message.text),
			["export first", "answer"],
		);
		for (const entry of captured.entries) {
			assert.ok(before.branch.entries.some((native) => native.id === entry.id));
			assert.ok(entry.timestamp);
			assert.equal(entry.type, "message");
		}
		assert.equal(captured.trace.at(-1)?.inputTokens, 3);
		assert.ok(captured.trace.every((record) => !record.id.startsWith("message:")));
		assert.equal(fixture.requests(), calls);
		const mutation = service.rename("new name");
		assert.throws(() => service.captureExportSource(), /already running/);
		await mutation;
		service.prompt("pending");
		assert.throws(() => service.captureExportSource(), /already running/);
		await service.abort();
		await service.dispose();
		assert.throws(() => service.captureExportSource(), /shutting down/);
	} finally {
		await fixture.close();
	}
});

test("real SDK creates isolated read-only sessions, names and restores them without prompting", async () => {
	const dir = await mkdtemp(join(tmpdir(), "workbench-service-"));
	const service = await WorkbenchService.create({ cwd: dir, agentDir: join(dir, "profile") });
	try {
		const initial = service.snapshot();
		assert.match(initial.epoch, /^[0-9a-f-]{36}$/);
		assert.equal(initial.revision, 0);
		assert.equal(initial.run.kind, "idle");
		const first = service.snapshot().activeSessionId;
		assert.equal(service.snapshot().workspace.readOnly, true);
		await service.rename("first session");
		await service.newSession();
		assert.ok(service.snapshot().revision > initial.revision);
		assert.equal(service.snapshot().epoch, initial.epoch);
		assert.notEqual(service.snapshot().activeSessionId, first);
		await service.selectSession(first);
		assert.equal(service.snapshot().activeSessionId, first);
		assert.equal(service.snapshot().sessions.find((item) => item.id === first)?.title, "first session");
		await assert.rejects(service.selectSession("../../outside.jsonl"), /Unknown session/);
		await service.abort();
		assert.equal(service.snapshot().isStreaming, false);
	} finally {
		await service.dispose();
		await rm(dir, { recursive: true, force: true });
	}
});

test("in-flight prompts reject switching and can be cancelled through the real SDK", async () => {
	const dir = await mkdtemp(join(tmpdir(), "workbench-cancel-"));
	const endpoint = createServer((_request, response) => {
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.write(
			'data: {"id":"fake","choices":[{"index":0,"delta":{"role":"assistant","content":"partial"},"finish_reason":null}]}\n\n',
		);
	});
	await new Promise<void>((done) => endpoint.listen(0, "127.0.0.1", done));
	const address = endpoint.address();
	assert.ok(address && typeof address !== "string");
	const profile = join(dir, "profile");
	await mkdir(profile);
	await writeFile(
		join(profile, "models.json"),
		JSON.stringify({
			providers: {
				"local-test": {
					baseUrl: `http://127.0.0.1:${address.port}/v1`,
					api: "openai-completions",
					apiKey: "local-test-placeholder",
					models: [{ id: "faux" }],
				},
			},
		}),
	);
	const service = await WorkbenchService.create({ cwd: dir, agentDir: profile });
	try {
		await service.setModel("local-test", "faux");
		service.prompt("hello");
		assert.equal(service.snapshot().isStreaming, true);
		assert.equal(service.snapshot().run.kind, "preparing");
		assert.throws(() => service.prompt("overlap"), /already running/);
		await assert.rejects(service.newSession(), /already running/);
		await service.abort();
		assert.equal(service.snapshot().isStreaming, false);
	} finally {
		await service.dispose();
		endpoint.closeAllConnections();
		await new Promise<void>((done) => endpoint.close(() => done()));
		await rm(dir, { recursive: true, force: true });
	}
});

test("local faux provider responses persist and restore through the real SDK with only read tools", async () => {
	const dir = await mkdtemp(join(tmpdir(), "workbench-restore-"));
	let requestedTools: string[] = [];
	const endpoint = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			// The local faux endpoint is the HTTP request boundary exercised by this integration test.
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
				tools?: { function: { name: string } }[];
			};
			requestedTools = body.tools?.map((tool) => tool.function.name) ?? [];
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(
				'data: {"id":"fake","choices":[{"index":0,"delta":{"role":"assistant","content":"local answer"},"finish_reason":null}]}\n\ndata: {"id":"fake","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\ndata: [DONE]\n\n',
			);
		});
	});
	await new Promise<void>((done) => endpoint.listen(0, "127.0.0.1", done));
	const address = endpoint.address();
	assert.ok(address && typeof address !== "string");
	const profile = join(dir, "profile");
	await mkdir(profile);
	await writeFile(
		join(profile, "models.json"),
		JSON.stringify({
			providers: {
				"local-test": {
					baseUrl: `http://127.0.0.1:${address.port}/v1`,
					api: "openai-completions",
					apiKey: "local-test-placeholder",
					models: [{ id: "faux" }],
				},
			},
		}),
	);
	let service = await WorkbenchService.create({ cwd: dir, agentDir: profile });
	try {
		await service.setModel("local-test", "faux");
		const id = service.snapshot().activeSessionId;
		const initialEpoch = service.snapshot().epoch;
		const settled = new Promise<void>((done, reject) => {
			const timeout = setTimeout(() => {
				unsubscribe();
				reject(new Error("Prompt did not settle"));
			}, 5000);
			const unsubscribe = service.subscribe(() => {
				if (!service.snapshot().isStreaming) {
					clearTimeout(timeout);
					unsubscribe();
					done();
				}
			});
		});
		service.prompt("hello");
		const startedRevision = service.snapshot().revision;
		await settled;
		assert.ok(service.snapshot().revision > startedRevision);
		assert.equal(service.snapshot().messages.at(-1)?.text, "local answer");
		assert.deepEqual(requestedTools.sort(), ["find", "grep", "ls", "read"]);
		assert.equal(service.snapshot().trace.at(-1)?.inputTokens, 3);
		await service.dispose();
		service = await WorkbenchService.create({ cwd: dir, agentDir: profile });
		assert.notEqual(service.snapshot().epoch, initialEpoch);
		assert.equal(service.snapshot().activeSessionId, id);
		assert.equal(service.snapshot().run.kind, "succeeded");
		await service.selectSession(id);
		assert.equal(service.snapshot().messages.at(-1)?.text, "local answer");
		assert.equal(service.snapshot().trace.at(-1)?.status, "succeeded");
	} finally {
		await service.dispose();
		endpoint.closeAllConnections();
		await new Promise<void>((done) => endpoint.close(() => done()));
		await rm(dir, { recursive: true, force: true });
	}
});

test("an explicitly configured DeepSeek key selects an available DeepSeek model for every new session", async () => {
	const previous = process.env.DEEPSEEK_API_KEY;
	process.env.DEEPSEEK_API_KEY = "sk-local-test-placeholder-only";
	const dir = await mkdtemp(join(tmpdir(), "workbench-deepseek-"));
	let service: WorkbenchService | undefined;
	try {
		service = await WorkbenchService.create({ cwd: dir, agentDir: join(dir, "profile") });
		assert.equal(service.snapshot().selectedModel?.provider, "deepseek");
		await service.newSession();
		assert.equal(service.snapshot().selectedModel?.provider, "deepseek");
	} finally {
		await service?.dispose();
		if (previous === undefined) delete process.env.DEEPSEEK_API_KEY;
		else process.env.DEEPSEEK_API_KEY = previous;
		await rm(dir, { recursive: true, force: true });
	}
});

test("SDK provider failures surface a readable redacted snapshot error", async () => {
	const dir = await mkdtemp(join(tmpdir(), "workbench-error-"));
	const endpoint = createServer((_request, response) => {
		response.writeHead(400, { "content-type": "application/json" });
		response.end(
			JSON.stringify({
				error: { message: "local provider failure sk-local-test-placeholder", type: "invalid_request_error" },
			}),
		);
	});
	await new Promise<void>((done) => endpoint.listen(0, "127.0.0.1", done));
	const address = endpoint.address();
	assert.ok(address && typeof address !== "string");
	const profile = join(dir, "profile");
	await mkdir(profile);
	await writeFile(
		join(profile, "models.json"),
		JSON.stringify({
			providers: {
				"local-test": {
					baseUrl: `http://127.0.0.1:${address.port}/v1`,
					api: "openai-completions",
					apiKey: "local-test-placeholder",
					models: [{ id: "faux" }],
				},
			},
		}),
	);
	const service = await WorkbenchService.create({ cwd: dir, agentDir: profile });
	try {
		await service.setModel("local-test", "faux");
		const settled = new Promise<void>((done, reject) => {
			const timeout = setTimeout(() => {
				unsubscribe();
				reject(new Error("Prompt did not settle"));
			}, 5000);
			const unsubscribe = service.subscribe(() => {
				if (!service.snapshot().isStreaming) {
					clearTimeout(timeout);
					unsubscribe();
					done();
				}
			});
		});
		service.prompt("hello");
		await settled;
		assert.match(service.snapshot().error ?? "", /local provider failure/);
		assert.equal(service.snapshot().run.kind, "failed");
		assert.doesNotMatch(service.snapshot().error ?? "", /sk-local-test-placeholder/);
	} finally {
		await service.dispose();
		endpoint.closeAllConnections();
		await new Promise<void>((done) => endpoint.close(() => done()));
		await rm(dir, { recursive: true, force: true });
	}
});

test("preparing cancellation is idempotent and a failed run can be followed by success", async () => {
	const fixture = await localFixture();
	const { service } = fixture;
	try {
		service.prompt("cancel before SDK preparation");
		const first = service.abort();
		const second = service.abort();
		assert.equal(service.snapshot().run.kind, "cancelling");
		await Promise.all([first, second]);
		assert.equal(service.snapshot().run.kind, "cancelled");
		assert.equal(fixture.requests(), 0);
		fixture.failNext();
		await sendAndWait(service, "failure");
		assert.equal(service.snapshot().run.kind, "failed");
		await sendAndWait(service, "continue");
		assert.equal(service.snapshot().run.kind, "succeeded");
		assert.equal(service.snapshot().error, null);
		assert.equal(service.snapshot().messages.at(-1)?.text, "answer");
	} finally {
		await fixture.close();
	}
});

test("branch, fork and manual compaction preserve native context and restore the selected leaf", async () => {
	const fixture = await localFixture();
	let { service } = fixture;
	try {
		await sendAndWait(service, "one");
		const firstAssistant = service.snapshot().branch.entries.findLast((entry) => entry.label === "assistant");
		assert.ok(firstAssistant);
		await sendAndWait(service, "two");
		const source = service.snapshot().activeSessionId;
		await service.branch(firstAssistant.id);
		assert.equal(service.snapshot().branch.leafId, firstAssistant.id);
		assert.deepEqual(
			service.snapshot().messages.map((message) => message.text),
			["one", "answer"],
		);
		await service.dispose();
		service = await WorkbenchService.create(fixture.options);
		assert.equal(service.snapshot().activeSessionId, source);
		assert.equal(service.snapshot().branch.leafId, firstAssistant.id);
		assert.deepEqual(
			service.snapshot().messages.map((message) => message.text),
			["one", "answer"],
		);
		await service.fork(firstAssistant.id);
		assert.notEqual(service.snapshot().activeSessionId, source);
		assert.equal(service.snapshot().messages.length, 2);
		const requests = fixture.requests();
		await assert.rejects(service.branch("unknown"), /Unknown branch/);
		assert.equal(fixture.requests(), requests);
		await service.compact("summarize");
		assert.equal(service.snapshot().run.kind, "succeeded");
		assert.ok(service.snapshot().branch.entries.some((entry) => entry.kind === "compaction"));
		const messages = service.snapshot().messages;
		const fork = service.snapshot().activeSessionId;
		await service.dispose();
		service = await WorkbenchService.create(fixture.options);
		assert.equal(service.snapshot().activeSessionId, fork);
		assert.deepEqual(service.snapshot().messages, messages);
		assert.equal(fixture.requests(), requests + 1);
	} finally {
		await service.dispose();
		await fixture.close();
	}
});

test("unfinished recovery never requests the model and malformed metadata leaves sessions available", async () => {
	const fixture = await localFixture();
	let { service } = fixture;
	try {
		await sendAndWait(service, "persist");
		const snapshot = service.snapshot();
		await service.dispose();
		const recovery = new SessionRecovery(fixture.options.agentDir, fixture.options.cwd);
		await recovery.write({
			version: 2,
			workspace: fixture.options.cwd,
			sessionId: snapshot.activeSessionId,
			leafId: snapshot.branch.entries[0].id,
			entryCount: 1,
			run: { kind: "running", id: "unfinished" },
		});
		const requests = fixture.requests();
		service = await WorkbenchService.create(fixture.options);
		assert.equal(service.snapshot().run.kind, "interrupted");
		assert.equal(service.snapshot().messages.at(-1)?.text, "answer");
		assert.equal(service.snapshot().activeSessionId, snapshot.activeSessionId);
		assert.equal(fixture.requests(), requests);
		await service.dispose();
		await writeFile(recovery.path, "invalid json");
		service = await WorkbenchService.create(fixture.options);
		assert.match(service.snapshot().recoveryWarning ?? "", /Recovery/);
		await service.selectSession(snapshot.activeSessionId);
		assert.equal(service.snapshot().messages.at(-1)?.text, "answer");
	} finally {
		await service.dispose();
		await fixture.close();
	}
});

test("recovery write failure stays visible without converting a successful model result to failure", async () => {
	const fixture = await localFixture();
	const { service } = fixture;
	try {
		const recovery = new SessionRecovery(fixture.options.agentDir, fixture.options.cwd);
		await mkdir(recovery.path, { recursive: true });
		await sendAndWait(service, "answer despite sidecar error");
		assert.equal(service.snapshot().run.kind, "succeeded");
		assert.match(service.snapshot().recoveryWarning ?? "", /not saved/);
	} finally {
		await fixture.close();
	}
});

async function sendAndWait(service: WorkbenchService, message: string): Promise<void> {
	service.prompt(message);
	await new Promise<void>((done, reject) => {
		const timer = setTimeout(() => {
			unsubscribe();
			reject(new Error("Local run did not settle"));
		}, 5000);
		const unsubscribe = service.subscribe(() => {
			if (!service.snapshot().isStreaming) {
				clearTimeout(timer);
				unsubscribe();
				done();
			}
		});
	});
}

async function localFixture() {
	const dir = await mkdtemp(join(tmpdir(), "workbench-m2-"));
	let requests = 0;
	let fail = false;
	let hold = false;
	let onRequest: (() => void) | undefined;
	const endpoint = createServer((request, response) => {
		request.resume();
		request.on("end", () => {
			requests++;
			onRequest?.();
			onRequest = undefined;
			if (hold) {
				hold = false;
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write(
					'data: {"id":"fake","choices":[{"index":0,"delta":{"role":"assistant","content":"partial"},"finish_reason":null}]}\n\n',
				);
				return;
			}
			if (fail) {
				fail = false;
				response.writeHead(400, { "content-type": "application/json" });
				response.end('{"error":{"message":"local failure"}}');
				return;
			}
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(
				'data: {"id":"fake","choices":[{"index":0,"delta":{"role":"assistant","content":"answer"},"finish_reason":null}]}\n\ndata: {"id":"fake","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\ndata: [DONE]\n\n',
			);
		});
	});
	await new Promise<void>((done) => endpoint.listen(0, "127.0.0.1", done));
	const address = endpoint.address();
	assert.ok(address && typeof address !== "string");
	const options = { cwd: dir, agentDir: join(dir, "profile") };
	await mkdir(options.agentDir);
	await writeFile(
		join(options.agentDir, "models.json"),
		JSON.stringify({
			providers: {
				"local-test": {
					baseUrl: `http://127.0.0.1:${address.port}/v1`,
					api: "openai-completions",
					apiKey: "local-placeholder",
					models: [{ id: "faux" }, { id: "alternate" }],
				},
			},
		}),
	);
	await writeFile(
		join(options.agentDir, "settings.json"),
		JSON.stringify({
			defaultProvider: "local-test",
			defaultModel: "faux",
			compaction: { keepRecentTokens: 1, reserveTokens: 1 },
			retry: { enabled: false },
		}),
	);
	const service = await WorkbenchService.create(options);
	return {
		service,
		options,
		holdNext: () => {
			hold = true;
		},
		nextRequest: () =>
			new Promise<void>((done) => {
				onRequest = done;
			}),
		requests: () => requests,
		failNext: () => {
			fail = true;
		},
		close: async () => {
			await service.dispose();
			endpoint.closeAllConnections();
			await new Promise<void>((done) => endpoint.close(() => done()));
			await rm(dir, { recursive: true, force: true });
		},
	};
}

test("successful compaction does not inherit an earlier failed assistant result", async () => {
	const fixture = await localFixture();
	try {
		await sendAndWait(fixture.service, "persist history");
		fixture.failNext();
		await sendAndWait(fixture.service, "failed turn");
		assert.equal(fixture.service.snapshot().run.kind, "failed");
		await fixture.service.compact();
		assert.equal(fixture.service.snapshot().run.kind, "succeeded");
		assert.equal(fixture.service.snapshot().error, null);
	} finally {
		await fixture.close();
	}
});

test("streaming prompt and compaction cancel fully before another prompt is accepted", async () => {
	const fixture = await localFixture();
	const service = fixture.service;
	try {
		fixture.holdNext();
		const arrived = fixture.nextRequest();
		service.prompt("streaming");
		await arrived;
		assert.equal(service.snapshot().run.kind, "running");
		assert.throws(() => service.prompt("blocked"), /already running/);
		await Promise.all([service.abort(), service.abort()]);
		assert.equal(service.snapshot().run.kind, "cancelled");
		await sendAndWait(service, "after streaming cancel");
		assert.equal(service.snapshot().run.kind, "succeeded");
		fixture.holdNext();
		const compactArrived = fixture.nextRequest();
		const compact = service.compact();
		await compactArrived;
		assert.equal(service.snapshot().run.kind, "running");
		await Promise.all([service.abort(), service.abort(), compact]);
		assert.equal(service.snapshot().run.kind, "cancelled");
		fixture.failNext();
		await service.compact();
		assert.equal(service.snapshot().run.kind, "failed");
		await sendAndWait(service, "after compact failure");
		assert.equal(service.snapshot().run.kind, "succeeded");
	} finally {
		await fixture.close();
	}
});

test("cancellation after native prompt settlement preserves the completed outcome", async (context) => {
	const fixture = await localFixture();
	const original = AgentSession.prototype.prompt;
	let stopped: Promise<void> | undefined;
	// Hold the SDK return boundary after real settlement to place the cancellation deterministically.
	context.mock.method(
		AgentSession.prototype,
		"prompt",
		async function (this: AgentSession, text: string, options?: PromptOptions) {
			await original.call(this, text, options);
			stopped = fixture.service.abort();
		},
	);
	try {
		await sendAndWait(fixture.service, "complete before cancellation");
		await stopped;
		assert.equal(fixture.service.snapshot().run.kind, "succeeded");
		assert.equal(fixture.service.snapshot().error, null);
	} finally {
		await fixture.close();
	}
});

test("cancellation after successful native compaction preserves the completed outcome", async (context) => {
	const fixture = await localFixture();
	const original = AgentSession.prototype.compact;
	let stopped: Promise<void> | undefined;
	context.mock.method(AgentSession.prototype, "compact", async function (this: AgentSession, instructions?: string) {
		const result = await original.call(this, instructions);
		stopped = fixture.service.abort();
		return result;
	});
	try {
		await sendAndWait(fixture.service, "history to compact");
		await fixture.service.compact();
		await stopped;
		assert.equal(fixture.service.snapshot().run.kind, "succeeded");
	} finally {
		await fixture.close();
	}
});

test("unfinished preparation restores its selected branch when no new JSONL entries were appended", async () => {
	const fixture = await localFixture();
	let { service } = fixture;
	try {
		await sendAndWait(service, "branch A");
		const leafA = service.snapshot().branch.leafId;
		assert.ok(leafA);
		await sendAndWait(service, "old branch B");
		await service.branch(leafA);
		const selected = service.snapshot();
		await service.dispose();
		const recovery = new SessionRecovery(fixture.options.agentDir, fixture.options.cwd);
		const record = {
			version: 2 as const,
			workspace: fixture.options.cwd,
			sessionId: selected.activeSessionId,
			leafId: leafA,
			entryCount: selected.branch.entries.length,
			run: { kind: "preparing" as const, id: "unfinished-at-A" },
		};
		await recovery.write(record);
		service = await WorkbenchService.create(fixture.options);
		assert.equal(service.snapshot().run.kind, "interrupted");
		assert.equal(service.snapshot().branch.leafId, leafA);
		assert.deepEqual(
			service.snapshot().messages.map((message) => message.text),
			["branch A", "answer"],
		);
	} finally {
		await service.dispose();
		await fixture.close();
	}
});

test("metadata-only branch and fork keep the model recorded before the first user message", async () => {
	const fixture = await localFixture();
	try {
		const service = fixture.service;
		await service.setModel("local-test", "alternate");
		await sendAndWait(service, "persist model selection");
		const modelEntry = service.snapshot().branch.entries.findLast((entry) => entry.kind === "model_change");
		assert.ok(modelEntry);
		await service.branch(modelEntry.id);
		assert.equal(service.snapshot().messages.length, 0);
		assert.equal(service.snapshot().selectedModel?.id, "alternate");
		await service.fork(modelEntry.id);
		assert.equal(service.snapshot().messages.length, 0);
		assert.equal(service.snapshot().selectedModel?.id, "alternate");
	} finally {
		await fixture.close();
	}
});

test("shutdown waits for an in-flight session replacement and disposes the final session", async (context) => {
	const fixture = await localFixture();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const reload = DefaultResourceLoader.prototype.reload;
	const subscribe = AgentSession.prototype.subscribe;
	const dispose = AgentSession.prototype.dispose;
	const disposed = new Set<AgentSession>();
	let replacement: AgentSession | undefined;
	context.mock.method(
		DefaultResourceLoader.prototype,
		"reload",
		async function (this: DefaultResourceLoader, ...args: Parameters<DefaultResourceLoader["reload"]>) {
			entered.resolve();
			await release.promise;
			return reload.apply(this, args);
		},
	);
	context.mock.method(
		AgentSession.prototype,
		"subscribe",
		function (this: AgentSession, ...args: Parameters<AgentSession["subscribe"]>) {
			replacement = this;
			return subscribe.apply(this, args);
		},
	);
	context.mock.method(AgentSession.prototype, "dispose", function (this: AgentSession) {
		disposed.add(this);
		return dispose.call(this);
	});
	try {
		const switching = fixture.service.newSession();
		await entered.promise;
		const closing = fixture.service.dispose();
		await Promise.resolve();
		release.resolve();
		await Promise.all([switching, closing]);
		assert.ok(replacement);
		assert.ok(disposed.has(replacement), "a replacement session must not survive a completed shutdown");
		assert.throws(() => fixture.service.prompt("after shutdown"), /shutting down/);
	} finally {
		release.resolve();
		await fixture.close();
	}
});
