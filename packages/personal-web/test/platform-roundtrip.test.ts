// Exercises real Pi tool execution and the complete explicit export API against local faux services.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildExportPreview } from "../src/platforms/export-source.ts";
import { OpikIntegration, type PlatformPreview } from "../src/platforms/integration.ts";
import type { ExportReceipt } from "../src/platforms/opik.ts";
import { startServer } from "../src/server.ts";
import { WorkbenchService } from "../src/service.ts";

test("real Pi tool results roundtrip through preview, consent, remote records and restart retry", async () => {
	const dir = await mkdtemp(join(tmpdir(), "platform-roundtrip-"));
	let calls = 0;
	const provider = createServer((request, response) => {
		request.resume();
		const delta =
			++calls === 1
				? {
						role: "assistant",
						tool_calls: [
							{
								index: 0,
								id: "call-local",
								type: "function",
								function: { name: "ls", arguments: '{"path":"."}' },
							},
						],
					}
				: { role: "assistant", content: "local task completed" };
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end(
			`data: ${JSON.stringify({ id: "local", choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id: "local", choices: [{ index: 0, delta: {}, finish_reason: calls === 1 ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`,
		);
	});
	const records = new Map<string, Record<string, unknown>>();
	let beginTraceWrite = () => {};
	const traceWriteStarted = new Promise<void>((resolve) => {
		beginTraceWrite = resolve;
	});
	let releaseTraceWrite = () => {};
	const traceWriteGate = new Promise<void>((resolve) => {
		releaseTraceWrite = resolve;
	});
	let holdTraceWrite = true;
	let requests = 0;
	let writes = 0;
	const opik = createServer(async (request, response) => {
		requests++;
		const path = new URL(request.url ?? "/", "http://local").pathname;
		if (request.method === "GET") {
			if (path.endsWith("/datasets")) {
				response.end('{"content":[],"total":0}');
				return;
			}
			const record = records.get(path);
			response
				.writeHead(record ? 200 : 404, { "content-type": "application/json" })
				.end(JSON.stringify(record ?? {}));
			return;
		}
		if (path.endsWith("/traces") && holdTraceWrite) {
			holdTraceWrite = false;
			beginTraceWrite();
			await traceWriteGate;
		}
		let text = "";
		for await (const chunk of request) text += chunk;
		// The faux server decodes only this integration test's HTTP writes.
		const body = JSON.parse(text) as Record<string, unknown>;
		writes++;
		if (request.method === "PUT") {
			const items = body.items as Record<string, unknown>[];
			for (const item of items)
				records.set(`/api/v1/private/datasets/items/${item.id}`, { ...item, dataset_id: body.dataset_id });
			response.writeHead(204).end();
			return;
		}
		records.set(`${path}/${body.id}`, { ...body, project_id: "019b0000-0000-7000-8000-000000000001" });
		response.writeHead(201).end();
	});
	await Promise.all([
		new Promise<void>((done) => provider.listen(0, "127.0.0.1", done)),
		new Promise<void>((done) => opik.listen(0, "127.0.0.1", done)),
	]);
	const providerAddress = provider.address();
	const opikAddress = opik.address();
	assert.ok(providerAddress && typeof providerAddress !== "string" && opikAddress && typeof opikAddress !== "string");
	await writeFile(
		join(dir, "models.json"),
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
	const service = await WorkbenchService.create({ cwd: dir, agentDir: dir });
	const config = {
		url: `http://127.0.0.1:${opikAddress.port}`,
		projectName: "p",
		datasetName: "d",
		workspace: "default",
	};
	const platform = new OpikIntegration(dir, () => service.captureExportSource(), config);
	const host = await startServer({ service, platform, port: 0, publicDir: dir });
	try {
		await service.setModel("local-test", "faux");
		const finished = new Promise<void>((done) => {
			const unsubscribe = service.subscribe(() => {
				const state = service.snapshot();
				if (!state.isStreaming && state.run.kind !== "idle") {
					unsubscribe();
					done();
				}
			});
		});
		service.prompt("List this temporary workspace");
		await finished;
		assert.equal(service.snapshot().run.kind, "succeeded");
		assert.ok(service.snapshot().trace.some((record) => record.kind === "tool" && record.status === "succeeded"));
		const legacySource = service.captureExportSource();
		const legacyPreview = buildExportPreview(legacySource);
		const legacyPreviewId = createHash("sha256")
			.update(
				JSON.stringify([
					config.url,
					config.workspace,
					config.projectName,
					config.datasetName,
					legacyPreview.exportId,
				]),
			)
			.digest("hex");
		const legacyRecordPath = join(dir, "platforms/opik/exports", `${legacyPreviewId}.json`);
		await mkdir(join(dir, "platforms/opik/exports"), { recursive: true });
		const legacyRecord = JSON.stringify({
			version: 1,
			config,
			preview: {
				previewId: legacyPreviewId,
				target: { url: config.url, projectName: config.projectName, datasetName: config.datasetName },
				payload: legacyPreview.payload,
			},
			state: "prepared",
		});
		await writeFile(legacyRecordPath, legacyRecord);
		const post = async (path: string, body: object): Promise<unknown> => {
			const response = await fetch(`${host.url}${path}`, {
				method: "POST",
				headers: { "content-type": "application/json", Origin: host.url },
				body: JSON.stringify(body),
			});
			assert.equal(response.status, 200, await response.clone().text());
			return response.json();
		};
		const preview = (await post("/api/platforms/opik/preview", {})) as PlatformPreview;
		assert.notEqual(preview.previewId, legacyPreviewId, "v2 consent IDs are isolated from legacy v1 sidecars");
		const requestsBeforeLegacyRetry = requests;
		await assert.rejects(platform.export(legacyPreviewId), /Unknown preview/);
		assert.equal(requests, requestsBeforeLegacyRetry, "a v1 sidecar cannot submit to Opik");
		assert.equal(await readFile(legacyRecordPath, "utf8"), legacyRecord, "the old sidecar remains untouched");
		assert.equal(preview.target.workspace, config.workspace);
		assert.equal(writes, 0, "preview does not contact Opik");
		assert.ok(
			preview.payload.trace.some((record) => record.kind === "tool" && record.entryId && record.resultEntryId),
		);
		const exportResult = post("/api/platforms/opik/export", { previewId: preview.previewId });
		await traceWriteStarted;
		try {
			const concurrentPreview = await platform.preview();
			assert.equal(concurrentPreview.previewId, preview.previewId);
			const submittedRecord = JSON.parse(
				await readFile(join(dir, "platforms/opik/exports", `${preview.previewId}.json`), "utf8"),
			);
			assert.equal(submittedRecord.state, "submitted", "a concurrent preview must not downgrade an active export");
		} finally {
			releaseTraceWrite();
		}
		const receipt = (await exportResult) as ExportReceipt;
		assert.equal(receipt.kind, "confirmed");
		assert.equal(receipt.exportId, legacyPreview.exportId, "consent versioning does not change canonical export IDs");
		const item = records.get(`/api/v1/private/datasets/items/${receipt.itemId}`);
		assert.ok(item);
		assert.equal(item.trace_id, receipt.traceId);
		assert.equal(item.dataset_id, receipt.datasetId);
		assert.deepEqual(item.data, { export_id: receipt.exportId, payload: preview.payload });
		const repeatedPreview = await platform.preview();
		assert.equal(repeatedPreview.previewId, preview.previewId);
		const confirmedRecord = JSON.parse(
			await readFile(join(dir, "platforms/opik/exports", `${preview.previewId}.json`), "utf8"),
		);
		assert.equal(confirmedRecord.state, "confirmed", "a repeated preview must preserve confirmed export state");
		assert.deepEqual(confirmedRecord.receipt, receipt, "a repeated preview must preserve the receipt");
		const beforeConfirmedRetry = requests;
		assert.deepEqual(await platform.export(preview.previewId), receipt);
		assert.equal(
			requests,
			beforeConfirmedRetry,
			"a confirmed retry must return its stored receipt without contacting Opik",
		);
		const count = writes;
		const restarted = new OpikIntegration(dir, () => service.captureExportSource(), config);
		assert.deepEqual(await restarted.export(preview.previewId), receipt);
		assert.equal(writes, count);
		assert.equal(calls, 2, "export and retry never request the model");
	} finally {
		await host.close();
		provider.closeAllConnections();
		opik.closeAllConnections();
		await Promise.all([
			new Promise<void>((done) => provider.close(() => done())),
			new Promise<void>((done) => opik.close(() => done())),
		]);
		await rm(dir, { recursive: true, force: true });
	}
});
