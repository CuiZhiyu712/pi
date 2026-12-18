import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExportPreview } from "../src/platforms/export-source.ts";
import { OpikIntegration } from "../src/platforms/integration.ts";
import { OpikClient } from "../src/platforms/opik.ts";

test("Opik export writes stable native-linked objects and verifies them before confirming", async () => {
	const objects = new Map<string, object>();
	const writes: string[] = [];
	let uncertainItemWrite = false;
	let itemReadbackFault: { id?: string; source?: string; trace_id?: string; dataset_id?: string } | null = null;
	const server = createServer(async (req, res) => {
		let raw = "";
		for await (const chunk of req) raw += chunk;
		const path = new URL(req.url ?? "/", "http://local").pathname;
		if (req.method === "GET") {
			if (path.endsWith("/datasets")) {
				const content = [...objects.entries()]
					.filter(([key]) => /^\/api\/v1\/private\/datasets\/[^/]+$/.test(key))
					.map(([, value]) => value);
				res.end(JSON.stringify({ content, total: content.length }));
				return;
			}
			const stored = objects.get(path);
			res.writeHead(stored ? 200 : 404, { "content-type": "application/json" });
			const response =
				stored && path.startsWith("/api/v1/private/datasets/items/") && itemReadbackFault
					? { ...stored, ...itemReadbackFault }
					: (stored ?? {});
			res.end(JSON.stringify(response));
			return;
		}
		writes.push(path);
		// Faux Opik HTTP is the wire boundary for this contract test.
		const body = JSON.parse(raw) as {
			id: string;
			dataset_id: string;
			items?: { id: string; data: object; source: string; trace_id: string }[];
		};
		if (req.method === "PUT") {
			for (const item of body.items ?? [])
				objects.set(`/api/v1/private/datasets/items/${item.id}`, { ...item, dataset_id: body.dataset_id });
			if (uncertainItemWrite) {
				uncertainItemWrite = false;
				res.writeHead(503).end("unconfirmed write");
				return;
			}
			res.writeHead(204).end();
			return;
		}
		objects.set(`${path}/${body.id}`, body);
		if ((path.endsWith("/traces") || path.endsWith("/datasets")) && "project_name" in body) {
			objects.set(`${path}/${body.id}`, { ...body, project_id: `project-${body.project_name}` });
		}
		res.writeHead(201, { location: `${path}/${body.id}` }).end();
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const url = `http://127.0.0.1:${address.port}`;
	const dir = await mkdtemp(join(tmpdir(), "opik-retry-"));
	try {
		const client = new OpikClient({ url, projectName: "personal-agent", datasetName: "tasks", workspace: "default" });
		const preview: ExportPreview = {
			exportId: "a".repeat(64),
			payload: {
				schemaVersion: 1,
				origin: { sessionId: "s", leafId: "a", run: { kind: "succeeded", id: "r" }, projectionVersion: 1 },
				entries: [
					{
						id: "a",
						parentId: null,
						type: "message",
						timestamp: "2026-12-01T01:00:00Z",
						message: { role: "user", text: "hello" },
					},
				],
				trace: [
					{
						id: "a:tool:t",
						entryId: "a",
						toolCallId: "t",
						kind: "tool",
						turn: 1,
						step: 1,
						name: "ls",
						status: "interrupted",
						input: ".",
						output: "",
					},
				],
			},
		};
		const result = await client.export(preview);
		assert.equal(result.kind, "confirmed");
		assert.equal(result.exportId, preview.exportId);
		const item = objects.get(`/api/v1/private/datasets/items/${result.itemId}`);
		assert.ok(
			item &&
				"source" in item &&
				item.source === "trace" &&
				"trace_id" in item &&
				item.trace_id === result.traceId &&
				"dataset_id" in item &&
				item.dataset_id === result.datasetId,
		);
		assert.match(result.traceId, /^[a-f0-9-]{14}7/);
		assert.equal(writes.filter((path) => path.endsWith("/spans")).length, 1);
		const span = [...objects.entries()].find(([key]) => key.includes("/spans/"))?.[1];
		assert.ok(span && "metadata" in span && "start_time" in span);
		assert.ok(!("end_time" in span), "unknown tool completion has no invented end time");
		assert.ok(!("usage" in span), "unknown usage stays absent");
		const count = writes.length;
		assert.deepEqual(await client.export(preview), result);
		assert.equal(writes.length, count, "retry queries stable IDs before writing");
		const otherProject = await new OpikClient({
			url,
			projectName: "other-project",
			datasetName: "tasks",
			workspace: "default",
		}).export(preview);
		assert.notEqual(otherProject.traceId, result.traceId, "projects own separate traces");
		assert.notEqual(otherProject.datasetId, result.datasetId, "same-named datasets remain project scoped");
		const config = { url, projectName: "personal-agent", datasetName: "tasks", workspace: "default" };
		const source = () => ({
			...preview.payload.origin,
			entries: preview.payload.entries,
			trace: preview.payload.trace,
		});
		const integration = new OpikIntegration(dir, source, config);
		const prepared = await integration.preview();
		uncertainItemWrite = true;
		await assert.rejects(integration.export(prepared.previewId), /Opik HTTP 503/);
		const failed = JSON.parse(
			await readFile(join(dir, "platforms/opik/exports", `${prepared.previewId}.json`), "utf8"),
		);
		assert.equal(failed.state, "failed");
		const [first, second] = await Promise.all([
			integration.export(prepared.previewId),
			integration.export(prepared.previewId),
		]);
		assert.deepEqual(first, second, "concurrent confirmations share the same operation");
		const persisted = JSON.parse(
			await readFile(join(dir, "platforms/opik/exports", `${prepared.previewId}.json`), "utf8"),
		);
		assert.equal(persisted.state, "confirmed");
		assert.equal(persisted.receipt.traceId, first.traceId);
		const recordPath = join(dir, "platforms/opik/exports", `${prepared.previewId}.json`);
		const originalRecord = await readFile(recordPath, "utf8");
		const acceptedReceiptCorruptions: string[] = [];
		for (const corrupt of [
			(receipt: Record<string, unknown>) => ({ ...receipt, traceId: "" }),
			(receipt: Record<string, unknown>) => ({ ...receipt, traceId: "00000000-0000-7000-8000-000000000001" }),
			(receipt: Record<string, unknown>) => ({ ...receipt, itemId: "00000000-0000-7000-8000-000000000001" }),
			(receipt: Record<string, unknown>) => ({ ...receipt, datasetId: "" }),
			(receipt: Record<string, unknown>) => ({ ...receipt, datasetId: "not-a-uuid" }),
			(receipt: Record<string, unknown>) => ({ ...receipt, datasetId: "00000000-0000-7000-8000-000000000001" }),
		]) {
			const record = JSON.parse(originalRecord) as { receipt: Record<string, unknown> };
			record.receipt = corrupt(record.receipt);
			await writeFile(recordPath, JSON.stringify(record));
			const rejected = await new OpikIntegration(dir, source, config).export(prepared.previewId).then(
				() => false,
				(error: unknown) =>
					error instanceof Error && error.message === "Unknown preview or invalid saved export record",
			);
			if (!rejected) acceptedReceiptCorruptions.push(JSON.stringify(record.receipt));
		}
		await writeFile(recordPath, originalRecord);
		const acceptedReadbacks: string[] = [];
		for (const { exportId, fault } of [
			{ exportId: "b".repeat(64), fault: { id: "00000000-0000-7000-8000-000000000001" } },
			{ exportId: "c".repeat(64), fault: { source: "experiment" } },
			{ exportId: "d".repeat(64), fault: { trace_id: "00000000-0000-7000-8000-000000000001" } },
			{ exportId: "e".repeat(64), fault: { dataset_id: "00000000-0000-7000-8000-000000000001" } },
		]) {
			itemReadbackFault = fault;
			const rejected = await new OpikClient({
				url,
				projectName: "personal-agent",
				datasetName: "tasks",
				workspace: "default",
			})
				.export({
					...preview,
					exportId,
				})
				.then(
					() => false,
					(error: unknown) =>
						error instanceof Error && error.message === "Opik dataset item did not confirm the export ID",
				);
			if (!rejected) acceptedReadbacks.push(JSON.stringify(fault));
		}
		itemReadbackFault = null;
		assert.deepEqual(acceptedReceiptCorruptions, [], "corrupt sidecar receipts are rejected at the file boundary");
		assert.deepEqual(acceptedReadbacks, [], "readback must bind dataset item source, trace, and dataset");
		const beforeRestart = writes.length;
		const restarted = new OpikIntegration(dir, () => ({ ...source(), projectionVersion: 99 }), config);
		assert.deepEqual(await restarted.export(prepared.previewId), first);
		assert.equal(writes.length, beforeRestart, "restart retries keep the original persisted IDs");
	} finally {
		server.closeAllConnections();
		await new Promise<void>((done) => server.close(() => done()));
		await rm(dir, { recursive: true, force: true });
	}
});

test("Opik errors never forward response bodies or follow redirects", async () => {
	const server = createServer((_req, res) =>
		res.writeHead(302, { location: "http://127.0.0.1:1/private" }).end("secret response"),
	);
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	try {
		const client = new OpikClient({
			url: `http://127.0.0.1:${address.port}`,
			projectName: "p",
			datasetName: "d",
			workspace: "default",
		});
		await assert.rejects(client.health(), /Opik HTTP 302/);
	} finally {
		server.closeAllConnections();
		await new Promise<void>((done) => server.close(() => done()));
	}
});

test("Opik health requires the pinned dataset page response contract", async () => {
	let body = JSON.stringify({ message: "healthy" });
	const server = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "application/json" }).end(body);
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	try {
		const client = new OpikClient({
			url: `http://127.0.0.1:${address.port}`,
			projectName: "p",
			datasetName: "d",
			workspace: "default",
		});
		await assert.rejects(client.health(), /Invalid Opik dataset response/);
		body = JSON.stringify({ content: [], page: 1, size: 0, total: "0", sortable_by: [] });
		await assert.rejects(client.health(), /Invalid Opik dataset response/);
		body = JSON.stringify({ content: [], page: 1, size: 0, total: 0, sortable_by: [] });
		await client.health();
	} finally {
		server.closeAllConnections();
		await new Promise<void>((done) => server.close(() => done()));
	}
});

test("oversized Opik response is rejected and cancelled before the stream ends", { timeout: 10000 }, async () => {
	const responseClosed = Promise.withResolvers<void>();
	let responseFinished = false;
	const server = createServer((_request, response) => {
		response.on("close", responseClosed.resolve);
		response.on("finish", () => {
			responseFinished = true;
		});
		response.writeHead(200, { "content-type": "application/json" });
		response.write(Buffer.alloc(4 * 1024 * 1024 + 1, 32));
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	try {
		const client = new OpikClient({
			url: `http://127.0.0.1:${address.port}`,
			projectName: "p",
			datasetName: "d",
			workspace: "default",
		});
		await assert.rejects(
			client.health(),
			(error: unknown) => error instanceof Error && error.message === "Opik response exceeds the size limit",
		);
		await responseClosed.promise;
		assert.equal(responseFinished, false, "the faux response was never ended by the server");
	} finally {
		server.closeAllConnections();
		await new Promise<void>((done) => server.close(() => done()));
	}
});
