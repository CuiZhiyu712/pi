// Verifies the E1 evaluation API through the real loopback host and a typed facade port.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import {
	createFauxProviderServer,
	FAUX_API_KEY,
	FAUX_FIXTURE_CONTENT,
	FAUX_MODEL_ID,
	FAUX_PROVIDER_ID,
	type FauxProviderServer,
} from "../src/evaluation/faux-provider.ts";
import { EvaluationIntegration, EvaluationIntegrationError } from "../src/evaluation/integration.ts";
import { createPiSdkEvaluationRunner } from "../src/evaluation/pi-sdk-runner.ts";
import { dispatchEvaluationHttp, type EvaluationHttpPort } from "../src/evaluation-http.ts";
import { startServer } from "../src/server.ts";
import { WorkbenchService } from "../src/service.ts";

const runId = "123e4567-e89b-42d3-a456-426614174000";
const clientRequestId = "123e4567-e89b-42d3-a456-426614174001";
const datasetId = "123e4567-e89b-42d3-a456-426614174002";
const versionId = "123e4567-e89b-42d3-a456-426614174003";
const snapshotId = "a".repeat(64);
const taskSetId = "b".repeat(64);
const consentId = "c".repeat(64);
const safeConflictMessage = "Safe evaluation conflict";

interface PortCall {
	method: string;
	args: unknown[];
}

interface HttpResult {
	status: number;
	body: string;
}

interface Harness {
	root: string;
	service: WorkbenchService;
	host: Awaited<ReturnType<typeof startServer>>;
	calls: PortCall[];
}

function createPort(): { port: EvaluationHttpPort; calls: PortCall[] } {
	const calls: PortCall[] = [];
	const conflict = () => new EvaluationIntegrationError(409, safeConflictMessage);
	const port: EvaluationHttpPort = {
		status: async () => {
			calls.push({ method: "status", args: [] });
			return {
				kind: "configured",
				target: { url: "http://127.0.0.1:4317", workspace: "fixture" },
				publicationProjectName: "fixture-project",
			};
		},
		catalog: async () => {
			calls.push({ method: "catalog", args: [] });
			return [];
		},
		versions: async (id) => {
			calls.push({ method: "versions", args: [id] });
			return [];
		},
		preflight: async (dataset, version) => {
			calls.push({ method: "preflight", args: [dataset, version] });
			throw conflict();
		},
		createTaskSet: async (input) => {
			calls.push({ method: "createTaskSet", args: [input] });
			throw conflict();
		},
		previewPublication: async (id) => {
			calls.push({ method: "previewPublication", args: [id] });
			throw conflict();
		},
		publishTaskSet: async (confirmation) => {
			calls.push({ method: "publishTaskSet", args: [confirmation] });
			throw conflict();
		},
		reconcilePublication: async (id) => {
			calls.push({ method: "reconcilePublication", args: [id] });
			throw conflict();
		},
		start: async (input) => {
			calls.push({ method: "start", args: [input] });
			throw conflict();
		},
		list: async () => {
			calls.push({ method: "list", args: [] });
			return [];
		},
		get: async (id) => {
			calls.push({ method: "get", args: [id] });
			throw new EvaluationIntegrationError(404, "Evaluation run was not found");
		},
		cancel: async (id) => {
			calls.push({ method: "cancel", args: [id] });
			throw conflict();
		},
		resume: async (id) => {
			calls.push({ method: "resume", args: [id] });
			throw conflict();
		},
		finalize: async (id) => {
			calls.push({ method: "finalize", args: [id] });
			throw conflict();
		},
		compare: async (selection) => {
			calls.push({ method: "compare", args: [selection] });
			throw new EvaluationIntegrationError(503, "Opik evaluation is disabled");
		},
		settle: async () => {},
	};
	return { port, calls };
}

async function createHarness(): Promise<Harness> {
	const root = await mkdtemp(join(tmpdir(), "personal-agent-evaluation-http-"));
	let service: WorkbenchService | undefined;
	try {
		service = await WorkbenchService.create({ cwd: root, agentDir: join(root, "agent") });
		const faux = createPort();
		const host = await startServer({ service, evaluation: faux.port, port: 0, publicDir: root });
		return { root, service, host, calls: faux.calls };
	} catch (error) {
		await service?.dispose();
		await removeOwnedDirectory(root);
		throw error;
	}
}

async function closeHarness(harness: Harness): Promise<void> {
	try {
		await harness.host.close();
	} finally {
		await removeOwnedDirectory(harness.root);
	}
}

test("missing evaluation integration reports disabled status and unavailable business routes", async () => {
	const statusRequest = {
		method: "GET",
		path: "/api/evaluations/status",
		query: new URLSearchParams(),
		body: undefined,
	};
	assert.deepEqual(await dispatchEvaluationHttp(statusRequest, undefined), {
		status: 200,
		body: { kind: "disabled" },
	});
	assert.deepEqual(await dispatchEvaluationHttp({ ...statusRequest, path: "/api/evaluations/catalog" }, undefined), {
		status: 503,
		body: { error: "Evaluation integration is disabled" },
	});
	assert.deepEqual(await dispatchEvaluationHttp({ ...statusRequest, path: "/api/evaluations/missing" }, undefined), {
		status: 404,
		body: { error: "Unknown evaluation route" },
	});
});

async function removeOwnedDirectory(path: string): Promise<void> {
	const absolute = resolve(path);
	assert.equal(dirname(absolute), resolve(tmpdir()));
	assert.ok(basename(absolute).startsWith("personal-agent-evaluation-http-"));
	await rm(absolute, { recursive: true, force: true });
}

function sendHttp(
	url: string,
	path: string,
	options: { method?: string; body?: Buffer; headers?: Record<string, string> } = {},
): Promise<HttpResult> {
	const target = new URL(url);
	const headers: Record<string, string> = { ...(options.headers ?? {}) };
	if (options.body) headers["content-length"] = String(options.body.byteLength);
	return new Promise((resolveResponse, reject) => {
		const outgoing = request(
			{
				hostname: "127.0.0.1",
				port: Number(target.port),
				path,
				method: options.method ?? "GET",
				headers,
			},
			(incoming) => {
				const chunks: Buffer[] = [];
				incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
				incoming.on("end", () =>
					resolveResponse({ status: incoming.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
				);
			},
		);
		outgoing.on("error", reject);
		outgoing.end(options.body);
	});
}

function jsonRequest(url: string, path: string, body: unknown, query = ""): Promise<HttpResult> {
	return sendHttp(url, `${path}${query}`, {
		method: "POST",
		body: Buffer.from(JSON.stringify(body), "utf8"),
		headers: { "content-type": "application/json", origin: url },
	});
}

function parseJson(response: HttpResult): unknown {
	return JSON.parse(response.body) as unknown;
}

test("evaluation routes preserve the frozen facade methods, arguments, and direct DTOs", async () => {
	const harness = await createHarness();
	try {
		const requests: Array<{ method: string; path: string; body?: unknown }> = [
			{ method: "GET", path: "/api/evaluations/status" },
			{ method: "GET", path: "/api/evaluations/catalog" },
			{ method: "GET", path: `/api/evaluations/versions?datasetId=${datasetId}` },
			{ method: "POST", path: "/api/evaluations/preflight", body: { datasetId, versionId } },
			{
				method: "POST",
				path: "/api/evaluations/task-sets",
				body: {
					schemaVersion: 1,
					name: "manual",
					samples: [{ sampleId: "one", input: "in", expectedOutput: "out" }],
				},
			},
			{ method: "POST", path: "/api/evaluations/task-sets/preview", body: { taskSetId } },
			{ method: "POST", path: "/api/evaluations/task-sets/publish", body: { taskSetId, consentId } },
			{ method: "POST", path: "/api/evaluations/task-sets/reconcile", body: { taskSetId } },
			{ method: "GET", path: "/api/evaluations/runs" },
			{ method: "GET", path: `/api/evaluations/runs/${runId}` },
			{ method: "POST", path: "/api/evaluations/runs", body: { snapshotId, clientRequestId } },
			{ method: "POST", path: `/api/evaluations/runs/${runId}/cancel`, body: {} },
			{ method: "POST", path: `/api/evaluations/runs/${runId}/resume`, body: {} },
			{ method: "POST", path: `/api/evaluations/runs/${runId}/finalize`, body: {} },
			{ method: "GET", path: `/api/evaluations/compare?kind=single&runId=${runId}` },
			{
				method: "GET",
				path: `/api/evaluations/compare?kind=pair&leftRunId=${runId}&rightRunId=123e4567-e89b-42d3-a456-426614174004`,
			},
		];
		const results: HttpResult[] = [];
		for (const item of requests) {
			const response =
				item.method === "GET"
					? await sendHttp(harness.host.url, item.path)
					: await jsonRequest(harness.host.url, item.path, item.body);
			results.push(response);
		}

		assert.deepEqual(
			results.map((result) => result.status),
			[200, 200, 200, 409, 409, 409, 409, 409, 200, 404, 409, 409, 409, 409, 503, 503],
		);
		assert.deepEqual(parseJson(results[0]!), {
			kind: "configured",
			target: { url: "http://127.0.0.1:4317", workspace: "fixture" },
			publicationProjectName: "fixture-project",
		});
		assert.deepEqual(parseJson(results[1]!), []);
		assert.deepEqual(parseJson(results[2]!), []);
		assert.deepEqual(parseJson(results[8]!), []);
		assert.deepEqual(parseJson(results[9]!), { error: "Evaluation run was not found" });
		assert.deepEqual(parseJson(results[14]!), { error: "Opik evaluation is disabled" });
		assert.deepEqual(harness.calls, [
			{ method: "status", args: [] },
			{ method: "catalog", args: [] },
			{ method: "versions", args: [datasetId] },
			{ method: "preflight", args: [datasetId, versionId] },
			{
				method: "createTaskSet",
				args: [
					{ schemaVersion: 1, name: "manual", samples: [{ sampleId: "one", input: "in", expectedOutput: "out" }] },
				],
			},
			{ method: "previewPublication", args: [taskSetId] },
			{ method: "publishTaskSet", args: [{ taskSetId, consentId }] },
			{ method: "reconcilePublication", args: [taskSetId] },
			{ method: "list", args: [] },
			{ method: "get", args: [runId] },
			{ method: "start", args: [{ snapshotId, clientRequestId }] },
			{ method: "cancel", args: [runId] },
			{ method: "resume", args: [runId] },
			{ method: "finalize", args: [runId] },
			{ method: "compare", args: [{ kind: "single", runId }] },
			{
				method: "compare",
				args: [{ kind: "pair", leftRunId: runId, rightRunId: "123e4567-e89b-42d3-a456-426614174004" }],
			},
		]);
	} finally {
		await closeHarness(harness);
	}
});

test("disabled evaluation stays separate from chat and host close drains its settlement", async () => {
	const root = await mkdtemp(join(tmpdir(), "personal-agent-evaluation-http-"));
	const profile = join(root, "agent");
	let service: WorkbenchService | undefined;
	let evaluation: EvaluationIntegration | undefined;
	let provider: FauxProviderServer | undefined;
	let host: Awaited<ReturnType<typeof startServer>> | undefined;
	const settleStarted = Promise.withResolvers<void>();
	const releaseSettle = Promise.withResolvers<void>();
	let closing: Promise<void> | undefined;
	try {
		await mkdir(profile);
		provider = await createFauxProviderServer();
		await writeFile(join(root, "fixture.txt"), FAUX_FIXTURE_CONTENT, { encoding: "utf8", mode: 0o600 });
		await writeFile(
			join(profile, "models.json"),
			JSON.stringify({
				providers: {
					[FAUX_PROVIDER_ID]: {
						baseUrl: provider.baseUrl,
						api: "openai-completions",
						apiKey: FAUX_API_KEY,
						models: [{ id: FAUX_MODEL_ID }],
					},
				},
			}),
			{ encoding: "utf8", mode: 0o600 },
		);
		service = await WorkbenchService.create({ cwd: root, agentDir: profile });
		await service.setModel(FAUX_PROVIDER_ID, FAUX_MODEL_ID);
		evaluation = await EvaluationIntegration.create(profile, createPiSdkEvaluationRunner());
		assert.deepEqual(await evaluation.status(), { kind: "disabled" });
		const settle = evaluation.settle.bind(evaluation);
		evaluation.settle = async () => {
			settleStarted.resolve();
			await releaseSettle.promise;
			await settle();
		};
		host = await startServer({ service, evaluation, port: 0, publicDir: root });
		const chatComplete = Promise.withResolvers<void>();
		let unsubscribe = () => {};
		unsubscribe = service.subscribe(() => {
			if (service?.snapshot().run.kind === "succeeded") {
				unsubscribe();
				chatComplete.resolve();
			}
		});
		service.prompt("Read the fixture and return its content");
		await chatComplete.promise;
		assert.equal(service.snapshot().run.kind, "succeeded");

		const status = await sendHttp(host.url, "/api/evaluations/status");
		assert.equal(status.status, 200);
		assert.deepEqual(parseJson(status), { kind: "disabled" });
		const unavailable = await sendHttp(host.url, "/api/evaluations/catalog");
		assert.equal(unavailable.status, 503);
		const chat = await sendHttp(host.url, "/api/state");
		assert.equal(chat.status, 200);
		assert.equal(await evaluation.status().then((value) => value.kind), "disabled");

		closing = host.close();
		await settleStarted.promise;
		let closeSettled = false;
		void closing.then(
			() => {
				closeSettled = true;
			},
			() => {
				closeSettled = true;
			},
		);
		await new Promise<void>((resolveNext) => setImmediate(resolveNext));
		assert.equal(closeSettled, false);
		releaseSettle.resolve();
		await closing;
	} finally {
		releaseSettle.resolve();
		try {
			if (host) await host.close();
			else await Promise.allSettled([evaluation?.settle(), service?.dispose()]);
		} finally {
			try {
				await provider?.close();
			} finally {
				await removeOwnedDirectory(root);
			}
		}
	}
});

test("host close still disposes chat when an evaluation settle call throws synchronously", async () => {
	const root = await mkdtemp(join(tmpdir(), "personal-agent-evaluation-http-"));
	let service: WorkbenchService | undefined;
	let host: Awaited<ReturnType<typeof startServer>> | undefined;
	let disposeCalled = false;
	try {
		service = await WorkbenchService.create({ cwd: root, agentDir: join(root, "agent") });
		const dispose = service.dispose.bind(service);
		service.dispose = async () => {
			disposeCalled = true;
			await dispose();
		};
		const faux = createPort();
		faux.port.settle = () => {
			throw new Error("evaluation settle failed synchronously");
		};
		host = await startServer({ service, evaluation: faux.port, port: 0, publicDir: root });

		await assert.rejects(host.close(), /evaluation settle failed synchronously/);
		assert.equal(disposeCalled, true);
	} finally {
		try {
			if (host && service) await Promise.allSettled([host.close(), service.dispose()]);
			else await service?.dispose();
		} finally {
			await removeOwnedDirectory(root);
		}
	}
});

test("HTTP gateway and strict query parsing reject requests before facade delegation", async () => {
	const harness = await createHarness();
	try {
		const rejected = [
			await sendHttp(harness.host.url, "/api/evaluations/status?debug=1"),
			await sendHttp(harness.host.url, `/api/evaluations/versions?datasetId=${datasetId}&datasetId=${datasetId}`),
			await sendHttp(harness.host.url, `/api/evaluations/versions?datasetId=${datasetId}&extra=x`),
			await sendHttp(harness.host.url, `/api/evaluations/compare?kind=single&runId=${runId}&runId=${runId}`),
			await jsonRequest(harness.host.url, "/api/evaluations/runs", { snapshotId, clientRequestId }, "?extra=x"),
			await jsonRequest(harness.host.url, "/api/evaluations/runs", {
				snapshotId,
				clientRequestId,
				url: "http://127.0.0.1",
			}),
			await jsonRequest(harness.host.url, "/api/evaluations/runs", {
				snapshotId,
				clientRequestId,
				provider: "external",
			}),
			await jsonRequest(harness.host.url, "/api/evaluations/runs", { snapshotId, clientRequestId, tool: "shell" }),
			await jsonRequest(harness.host.url, "/api/evaluations/runs", {
				snapshotId: snapshotId.toUpperCase(),
				clientRequestId,
			}),
			await jsonRequest(harness.host.url, "/api/evaluations/runs", {
				snapshotId,
				clientRequestId: "123e4567-e89b-12d3-a456-426614174001",
			}),
			await sendHttp(harness.host.url, "/api/evaluations/runs/not-a-run-id"),
			await sendHttp(harness.host.url, `/api/evaluations/runs/${runId}/delete`),
			await sendHttp(harness.host.url, "/api/evaluations/missing"),
			await jsonRequest(harness.host.url, "/api/evaluations/missing", {}),
			await sendHttp(harness.host.url, "/api/evaluations/missing", {
				method: "POST",
				body: Buffer.from("[", "utf8"),
				headers: { "content-type": "application/json", origin: harness.host.url },
			}),
		];
		assert.deepEqual(
			rejected.map((response) => response.status),
			[400, 400, 400, 400, 400, 400, 400, 400, 400, 400, 400, 404, 404, 404, 400],
		);
		assert.equal(harness.calls.length, 0);

		const wrongMethod = await jsonRequest(harness.host.url, "/api/evaluations/status", {});
		assert.equal(wrongMethod.status, 405);
		const malformedWrongMethod = await sendHttp(harness.host.url, "/api/evaluations/status", {
			method: "POST",
			body: Buffer.from("[", "utf8"),
			headers: { "content-type": "application/json", origin: harness.host.url },
		});
		assert.equal(malformedWrongMethod.status, 400);
		assert.equal(harness.calls.length, 0);
	} finally {
		await closeHarness(harness);
	}
});

test("raw malformed queries, path encoding, and unsafe origins are rejected at the host boundary", async () => {
	const harness = await createHarness();
	try {
		const malformedTargets = [
			`/api/evaluations/versions?datasetId=${datasetId}%`,
			`/api/evaluations/versions?datasetId=${datasetId}%GG`,
			`/api/evaluations/versions?datasetId=${datasetId}%FF`,
			`/api/evaluations/versions?datasetId=${datasetId}%E0%A4%A`,
			`/api/evaluations/versions?datasetId=${datasetId}#fragment`,
			`/api/evaluations/runs/${runId}%2Fextra`,
		];
		const malformed = await Promise.all(malformedTargets.map((path) => sendHttp(harness.host.url, path)));
		assert.deepEqual(
			malformed.map((response) => response.status),
			[400, 400, 400, 400, 400, 404],
		);

		const crossOrigin = await sendHttp(harness.host.url, "/api/evaluations/status", {
			headers: { origin: "https://evil.example" },
		});
		const crossSite = await sendHttp(harness.host.url, "/api/evaluations/status", {
			headers: { "sec-fetch-site": "cross-site" },
		});
		const foreignHost = await sendHttp(harness.host.url, "/api/evaluations/status", {
			headers: { host: "evil.example" },
		});
		assert.deepEqual([crossOrigin.status, crossSite.status, foreignHost.status], [403, 403, 403]);
		assert.equal(harness.calls.length, 0);
	} finally {
		await closeHarness(harness);
	}
});

test("E1 body limits and parsing enforce UTF-8, JSON object, content type, and route sizes", async () => {
	const harness = await createHarness();
	try {
		const postHeaders = { "content-type": "application/json", origin: harness.host.url };
		const missingContentType = await sendHttp(harness.host.url, "/api/evaluations/runs", {
			method: "POST",
			body: Buffer.from("{}"),
			headers: { origin: harness.host.url },
		});
		const malformedJson = await sendHttp(harness.host.url, "/api/evaluations/runs", {
			method: "POST",
			body: Buffer.from("[", "utf8"),
			headers: postHeaders,
		});
		const arrayBody = await sendHttp(harness.host.url, "/api/evaluations/runs", {
			method: "POST",
			body: Buffer.from("[]", "utf8"),
			headers: postHeaders,
		});
		const invalidUtf8 = await sendHttp(harness.host.url, "/api/evaluations/runs", {
			method: "POST",
			body: Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]),
			headers: postHeaders,
		});
		assert.deepEqual(
			[missingContentType.status, malformedJson.status, arrayBody.status, invalidUtf8.status],
			[415, 400, 400, 400],
		);

		const tooLargeStandard = Buffer.from(
			JSON.stringify({ datasetId, versionId, padding: "x".repeat(64 * 1024) }),
			"utf8",
		);
		const standardLimit = await sendHttp(harness.host.url, "/api/evaluations/preflight", {
			method: "POST",
			body: tooLargeStandard,
			headers: postHeaders,
		});
		assert.equal(standardLimit.status, 413);
		assert.match(standardLimit.body, /64 KiB/);

		const largeValidTaskSet = {
			schemaVersion: 1,
			name: "bounded",
			samples: Array.from({ length: 5 }, (_, index) => ({
				sampleId: `sample-${index}`,
				input: "i".repeat(8192),
				expectedOutput: "o".repeat(8192),
			})),
		};
		const largeTaskSetBody = Buffer.from(JSON.stringify(largeValidTaskSet), "utf8");
		assert.ok(largeTaskSetBody.byteLength > 64 * 1024 && largeTaskSetBody.byteLength < 8 * 1024 * 1024);
		const largeTaskSet = await sendHttp(harness.host.url, "/api/evaluations/task-sets", {
			method: "POST",
			body: largeTaskSetBody,
			headers: postHeaders,
		});
		assert.equal(largeTaskSet.status, 409);

		const validTaskSetJson = JSON.stringify({
			schemaVersion: 1,
			name: "bounded",
			samples: [{ sampleId: "one", input: "input", expectedOutput: "expected" }],
		});
		const validTaskSetBytes = Buffer.byteLength(validTaskSetJson, "utf8");
		const tooLargeTaskSet = Buffer.from(
			`${validTaskSetJson}${" ".repeat(8 * 1024 * 1024 - validTaskSetBytes + 1)}`,
			"utf8",
		);
		const taskSetLimit = await sendHttp(harness.host.url, "/api/evaluations/task-sets", {
			method: "POST",
			body: tooLargeTaskSet,
			headers: postHeaders,
		});
		assert.equal(taskSetLimit.status, 413);
		assert.match(taskSetLimit.body, /8 MiB/);
		assert.equal(harness.calls.length, 1);

		const invalidTaskSet = await jsonRequest(harness.host.url, "/api/evaluations/task-sets", {
			schemaVersion: 1,
			name: "invalid",
			samples: [],
		});
		assert.deepEqual(parseJson(invalidTaskSet), { error: "Invalid evaluation task set" });
		assert.equal(invalidTaskSet.status, 400);
		assert.equal(harness.calls.length, 1);
	} finally {
		await closeHarness(harness);
	}
});

test("typed errors stay safe while unknown E1 failures hide messages, paths, and stacks", async () => {
	const harness = await createHarness();
	try {
		const typed = await sendHttp(harness.host.url, `/api/evaluations/runs/${runId}`);
		assert.equal(typed.status, 404);
		assert.deepEqual(parseJson(typed), { error: "Evaluation run was not found" });

		assert.deepEqual(harness.calls, [{ method: "get", args: [runId] }]);
		const typedValidationPort = createPort();
		typedValidationPort.port.versions = async () => {
			throw new EvaluationIntegrationError(400, "Safe typed validation");
		};
		const typedHost = await startServer({
			service: harness.service,
			evaluation: typedValidationPort.port,
			port: 0,
			publicDir: harness.root,
		});
		try {
			const typedValidation = await sendHttp(typedHost.url, `/api/evaluations/versions?datasetId=${datasetId}`);
			assert.equal(typedValidation.status, 400);
			assert.deepEqual(parseJson(typedValidation), { error: "Safe typed validation" });
		} finally {
			await typedHost.close();
		}

		const sentinel = join(harness.root, "private-profile", "secret.json");
		const port = createPort();
		port.port.catalog = async () => {
			port.calls.push({ method: "catalog-unsafe", args: [] });
			throw new Error(`failed at ${sentinel}`);
		};
		const unsafeHost = await startServer({
			service: harness.service,
			evaluation: port.port,
			port: 0,
			publicDir: harness.root,
		});
		try {
			const unsafe = await sendHttp(unsafeHost.url, "/api/evaluations/catalog");
			assert.equal(unsafe.status, 500);
			assert.deepEqual(parseJson(unsafe), { error: "Evaluation operation failed" });
			assert.ok(!unsafe.body.includes(sentinel));
			assert.ok(!unsafe.body.includes("Error:"));
			assert.deepEqual(port.calls, [{ method: "catalog-unsafe", args: [] }]);
		} finally {
			await unsafeHost.close();
		}
	} finally {
		await closeHarness(harness);
	}
});
