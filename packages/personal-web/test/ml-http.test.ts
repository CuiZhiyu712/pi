// Exercises the local ML API through its real loopback HTTP host.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MlIntegration, MlIntegrationError } from "../src/ml/integration.ts";
import type { MlDataset } from "../src/ml/types.ts";
import { startServer } from "../src/server.ts";
import { WorkbenchService } from "../src/service.ts";

interface Harness {
	root: string;
	profile: string;
	ml: MlIntegration;
	service: WorkbenchService;
	host: Awaited<ReturnType<typeof startServer>>;
}

async function createHarness(): Promise<Harness> {
	const root = await mkdtemp(join(tmpdir(), "workbench-ml-http-"));
	const profile = join(root, "profile");
	await mkdir(profile);
	const service = await WorkbenchService.create({ cwd: root, agentDir: profile });
	const ml = await MlIntegration.create(profile);
	const host = await startServer({ service, ml, port: 0, publicDir: root });
	return { root, profile, ml, service, host };
}

async function closeHarness(harness: Harness): Promise<void> {
	await harness.host.close();
	await rm(harness.root, { recursive: true, force: true });
}

async function waitForSignal(signal: Promise<void>, timeoutMs: number): Promise<boolean> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			signal.then(() => true),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), timeoutMs);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function post(url: string, path: string, body: unknown): Promise<Response> {
	return fetch(`${url}${path}`, {
		method: "POST",
		headers: { "content-type": "application/json", Origin: url },
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
}

function rawPost(url: string, path: string, body: Buffer): Promise<{ status: number; body: string }> {
	const target = new URL(url);
	return new Promise((resolve, reject) => {
		const outgoing = request(
			{
				hostname: "127.0.0.1",
				port: Number(target.port),
				path,
				method: "POST",
				headers: {
					"content-type": "application/json",
					"content-length": body.byteLength,
					Origin: url,
				},
			},
			(incoming) => {
				const chunks: Buffer[] = [];
				incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
				incoming.on("end", () =>
					resolve({ status: incoming.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
				);
			},
		);
		outgoing.on("error", reject);
		outgoing.end(body);
	});
}

test("ML HTTP uploads, lists, and reads local datasets above the general body limit", async () => {
	const harness = await createHarness();
	try {
		const status = await fetch(`${harness.host.url}/api/ml/status`);
		assert.equal(status.status, 200);
		assert.equal((await status.json()).kind, "disabled");

		const content = JSON.stringify([{ sample_id: "one", text: "x".repeat(100_000), label: "class" }]);
		const uploaded = await post(harness.host.url, "/api/ml/datasets", {
			name: "large local dataset",
			format: "json",
			content,
		});
		assert.equal(uploaded.status, 200, await uploaded.clone().text());
		const dataset = (await uploaded.json()) as MlDataset;
		assert.equal(dataset.manifest.source.bytes, Buffer.byteLength(content));
		assert.equal(dataset.samples[0].text.length, 100_000);
		const preview = await post(harness.host.url, "/api/ml/preview", { datasetId: dataset.manifest.id });
		assert.equal(preview.status, 503);
		assert.match(await preview.text(), /Label Studio is not configured/);

		const listed = await fetch(`${harness.host.url}/api/ml/datasets`);
		assert.equal(listed.status, 200);
		const datasets = (await listed.json()) as Array<{ dataset: MlDataset["manifest"] }>;
		assert.deepEqual(
			datasets.map((entry) => entry.dataset.id),
			[dataset.manifest.id],
		);

		const read = await fetch(`${harness.host.url}/api/ml/datasets/${dataset.manifest.id}`);
		assert.equal(read.status, 200);
		assert.deepEqual(await read.json(), dataset);
	} finally {
		await closeHarness(harness);
	}
});

test("ML status is disabled and local routes fail clearly when no integration is injected", async () => {
	const root = await mkdtemp(join(tmpdir(), "workbench-ml-disabled-http-"));
	const profile = join(root, "profile");
	await mkdir(profile);
	const service = await WorkbenchService.create({ cwd: root, agentDir: profile });
	const host = await startServer({ service, port: 0, publicDir: root });
	try {
		const status = await fetch(`${host.url}/api/ml/status`);
		assert.equal(status.status, 200);
		assert.equal((await status.json()).kind, "disabled");
		assert.equal((await fetch(`${host.url}/api/ml/datasets`)).status, 503);
		assert.equal(
			(await post(host.url, "/api/ml/datasets", { name: "local", format: "json", content: "[]" })).status,
			503,
		);
		assert.equal((await fetch(`${host.url}/api/state`)).status, 200);
	} finally {
		await host.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("invalid Label Studio config reports unavailable without disabling local ML routes", async () => {
	const harness = await createHarness();
	try {
		await writeFile(
			join(harness.profile, "platforms.json"),
			JSON.stringify({ labelStudio: { url: "http://192.0.2.7", tokenEnv: "LOCAL_TEST_TOKEN" } }),
		);
		const status = await fetch(`${harness.host.url}/api/ml/status`);
		assert.equal(status.status, 200);
		const value = (await status.json()) as { kind: string; error?: string };
		assert.equal(value.kind, "unavailable");
		assert.equal(value.error, "Invalid Label Studio configuration");

		const uploaded = await post(harness.host.url, "/api/ml/datasets", {
			name: "still local",
			format: "json",
			content: JSON.stringify([{ sample_id: "one", text: "local sample" }]),
		});
		assert.equal(uploaded.status, 200, await uploaded.clone().text());
		assert.equal((await fetch(`${harness.host.url}/api/ml/datasets`)).status, 200);
		assert.equal((await fetch(`${harness.host.url}/api/state`)).status, 200);
		assert.equal((await post(harness.host.url, "/api/sessions", {})).status, 200);
	} finally {
		await closeHarness(harness);
	}
});

test("ML HTTP validates IDs and origin while forwarding only the sync preview ID", async () => {
	const harness = await createHarness();
	try {
		const crossOrigin = await fetch(`${harness.host.url}/api/ml/status`, {
			headers: { Origin: "https://evil.example" },
		});
		assert.equal(crossOrigin.status, 403);
		const foreignHost = await new Promise<number>((resolve, reject) => {
			const outgoing = request(
				harness.host.url,
				{ path: "/api/ml/status", headers: { Host: "evil.example" } },
				(incoming) => {
					incoming.resume();
					resolve(incoming.statusCode ?? 0);
				},
			);
			outgoing.on("error", reject);
			outgoing.end();
		});
		assert.equal(foreignHost, 403);

		assert.equal((await fetch(`${harness.host.url}/api/ml/datasets/not-a-dataset`)).status, 404);
		assert.equal((await fetch(`${harness.host.url}/api/ml/datasets/%2e%2e%2fsecret`)).status, 403);
		assert.equal(
			(
				await fetch(`${harness.host.url}/api/ml/preview`, {
					method: "POST",
					headers: { Origin: harness.host.url },
					body: "{}",
				})
			).status,
			415,
		);

		const previewId = "a".repeat(64);
		const sync = harness.ml.sync.bind(harness.ml);
		let forwardedPreviewId: string | undefined;
		harness.ml.sync = (id) => {
			forwardedPreviewId = id;
			return sync(id);
		};
		const response = await post(harness.host.url, "/api/ml/sync", {
			previewId,
			url: "http://127.0.0.1:9999",
			payload: { project: { title: "caller-controlled" } },
			token: "must-not-cross-the-boundary",
		});
		assert.equal(response.status, 404);
		assert.equal(forwardedPreviewId, previewId);
		const error = await response.text();
		assert.ok(!error.includes("caller-controlled"));
		assert.ok(!error.includes("must-not-cross-the-boundary"));

		assert.equal((await post(harness.host.url, "/api/ml/reconcile", { operationId: "b".repeat(64) })).status, 404);
		assert.equal((await post(harness.host.url, "/api/ml/annotations", { datasetId: "invalid" })).status, 404);
	} finally {
		await closeHarness(harness);
	}
});

test("ML HTTP maps ML integration and dataset errors to their safe statuses", async () => {
	const harness = await createHarness();
	try {
		const invalidDataset = await post(harness.host.url, "/api/ml/datasets", {
			name: "invalid",
			format: "csv",
			content: "sample_id,text\none,hello",
			unexpected: "not accepted",
		});
		assert.equal(invalidDataset.status, 400);
		assert.match(await invalidDataset.text(), /Invalid dataset input/);

		harness.ml.preview = () => Promise.reject(new MlIntegrationError(409, "Safe synchronization conflict"));
		const conflict = await post(harness.host.url, "/api/ml/preview", { datasetId: "b".repeat(64) });
		assert.equal(conflict.status, 409);
		assert.deepEqual(await conflict.json(), { error: "Safe synchronization conflict" });
	} finally {
		await closeHarness(harness);
	}
});

test("ML upload has an 8 MiB HTTP limit, the dataset core keeps 1 MiB, and other routes stay at 64 KiB", async () => {
	const harness = await createHarness();
	try {
		const oversizedGeneralBody = JSON.stringify({ datasetId: "a".repeat(64), padding: "x".repeat(65_500) });
		const general = await post(harness.host.url, "/api/ml/preview", oversizedGeneralBody);
		assert.equal(general.status, 413, await general.clone().text());
		assert.match(await general.text(), /64 KiB/);

		const invalidUtf8 = await rawPost(
			harness.host.url,
			"/api/ml/preview",
			Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]),
		);
		assert.equal(invalidUtf8.status, 400);
		assert.match(invalidUtf8.body, /valid UTF-8/);

		const coreLimit = await post(harness.host.url, "/api/ml/datasets", {
			name: "too large for dataset core",
			format: "json",
			content: "x".repeat(1024 * 1024 + 1),
		});
		assert.equal(coreLimit.status, 413);
		assert.match(await coreLimit.text(), /1 MiB/);

		const httpLimit = await post(harness.host.url, "/api/ml/datasets", {
			name: "too large for HTTP",
			format: "json",
			content: "x".repeat(8 * 1024 * 1024),
		});
		assert.equal(httpLimit.status, 413);
		assert.match(await httpLimit.text(), /8 MiB/);

		assert.equal((await fetch(`${harness.host.url}/api/state`)).status, 200);
	} finally {
		await closeHarness(harness);
	}
});

test("closing the host finishes a request whose JSON body is still arriving", async () => {
	const harness = await createHarness();
	try {
		const target = new URL(harness.host.url);
		const sentPartialBody = Promise.withResolvers<void>();
		const requestFinished = Promise.withResolvers<void>();
		const outgoing = request({
			hostname: "127.0.0.1",
			port: Number(target.port),
			path: "/api/ml/datasets",
			method: "POST",
			headers: {
				"content-type": "application/json",
				"content-length": 100,
				Origin: harness.host.url,
			},
		});
		outgoing.on("response", (incoming) => {
			incoming.resume();
			incoming.on("end", () => requestFinished.resolve());
		});
		outgoing.on("error", () => requestFinished.resolve());
		outgoing.on("socket", (socket) => {
			socket.once("connect", () => {
				outgoing.write('{"name":"partial"');
				sentPartialBody.resolve();
			});
		});
		outgoing.end();
		await sentPartialBody.promise;
		await new Promise<void>((resolve) => setTimeout(resolve, 20));
		await harness.host.close();
		await requestFinished.promise;
	} finally {
		await rm(harness.root, { recursive: true, force: true });
	}
});

test("host shutdown cancels Pi work while waiting for ML settlement", async () => {
	const root = await mkdtemp(join(tmpdir(), "workbench-ml-shutdown-http-"));
	const profile = join(root, "profile");
	await mkdir(profile);
	const providerStarted = Promise.withResolvers<void>();
	const providerClosed = Promise.withResolvers<void>();
	const provider = createServer((incoming, response) => {
		incoming.resume();
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.write(
			'data: {"id":"local","choices":[{"index":0,"delta":{"role":"assistant","content":"waiting"},"finish_reason":null}]}\n\n',
		);
		providerStarted.resolve();
		response.on("close", () => providerClosed.resolve());
	});
	await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
	const address = provider.address();
	assert.ok(address && typeof address !== "string");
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
	const service = await WorkbenchService.create({ cwd: root, agentDir: profile });
	await service.setModel("local-test", "faux");
	const ml = await MlIntegration.create(profile);
	const mlSettleStarted = Promise.withResolvers<void>();
	const releaseMlSettle = Promise.withResolvers<void>();
	const settle = ml.settle.bind(ml);
	ml.settle = async () => {
		mlSettleStarted.resolve();
		await releaseMlSettle.promise;
		await settle();
	};
	let host: Awaited<ReturnType<typeof startServer>> | undefined;
	let closing: Promise<void> | undefined;
	try {
		host = await startServer({ service, ml, port: 0, publicDir: root });
		service.prompt("cancel during shutdown");
		await providerStarted.promise;
		closing = host.close();
		await mlSettleStarted.promise;
		assert.equal(await waitForSignal(providerClosed.promise, 2000), true);
		assert.equal(service.snapshot().run.kind, "cancelling");
		let closeSettled = false;
		void closing.then(
			() => {
				closeSettled = true;
			},
			() => {
				closeSettled = true;
			},
		);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(closeSettled, false, "close waits for the in-flight ML settlement");
		releaseMlSettle.resolve();
		await closing;
		assert.equal(service.snapshot().isStreaming, false);
		assert.equal(service.snapshot().run.kind, "cancelled");
	} finally {
		releaseMlSettle.resolve();
		if (host) {
			if (!closing) closing = host.close();
			await closing;
		} else await service.dispose();
		provider.closeAllConnections();
		await new Promise<void>((resolve) => provider.close(() => resolve()));
		await rm(root, { recursive: true, force: true });
	}
});
