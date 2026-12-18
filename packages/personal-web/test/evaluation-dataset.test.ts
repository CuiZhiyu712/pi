import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	listEvaluationCatalog,
	listEvaluationVersions,
	loadEvaluationSnapshot,
	readEvaluationDatasetIdentity,
	readEvaluationSnapshotDraft,
	readEvaluationVersions,
} from "../src/evaluation/dataset.ts";
import {
	assertEvaluationSnapshotFits,
	assertEvaluationSnapshotMatches,
	EvaluationSnapshotStore,
} from "../src/evaluation/snapshot-store.ts";
import type { EvaluationDatasetSnapshotDraft, EvaluationTarget } from "../src/evaluation/types.ts";
import { createOpikReadOperation } from "../src/platforms/opik-evaluation.ts";

const datasetId = uuid("dataset-1");
const projectId = uuid("project-1");
const selectedVersionLabel = "version-selected";
const selectedVersionId = uuid(selectedVersionLabel);
const selectedVersionHash = "selected-hash";
const workspace = "e1-fixture";

interface RecordedRequest {
	method: string;
	url: string;
	headers: IncomingMessage["headers"];
	body: string;
}

interface FauxReply {
	status?: number;
	headers?: Record<string, string>;
	body?: unknown;
	keepOpen?: boolean;
	delayMs?: number;
	onClose?: (finished: boolean) => void;
}

interface FixtureState {
	datasets: unknown[];
	dataset: unknown;
	project: unknown;
	versions: unknown[];
	itemsByVersionHash: Map<string, unknown[]>;
	override?: (url: URL, response: ServerResponse) => FauxReply | undefined;
}

interface FauxOpikFixture {
	target: EvaluationTarget;
	requests: RecordedRequest[];
	state: FixtureState;
	close(): Promise<void>;
}

function dataset(id = datasetId): Record<string, unknown> {
	return { id, name: `Dataset ${id}`, project_id: projectId, latest_version: { version_name: "v99" } };
}

function version(id: string, hash: string, itemsTotal: number, datasetIdValue = datasetId): Record<string, unknown> {
	return {
		id: uuid(id),
		dataset_id: datasetIdValue,
		version_hash: hash,
		version_name: id,
		items_total: itemsTotal,
	};
}

function item(id: string, data: unknown, datasetIdValue = datasetId): Record<string, unknown> {
	return { id: uuid(id), dataset_id: datasetIdValue, source: "sdk", data };
}

function page(
	content: unknown[],
	pageNumber: number,
	total: number,
	extra: Record<string, unknown> = {},
	wireSize = content.length,
) {
	return { content, page: pageNumber, size: wireSize, total, ...extra };
}

function uuid(value: string): string {
	const suffix = createHash("sha256").update(value).digest("hex").slice(0, 12);
	return `00000000-0000-7000-8000-${suffix}`;
}

function readBody(request: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
		request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		request.on("error", reject);
	});
}

function jsonBody(value: unknown): string | Buffer {
	if (Buffer.isBuffer(value)) return value;
	if (typeof value === "string") return value;
	return JSON.stringify(value);
}

async function startFauxOpik(options: Partial<FixtureState> = {}): Promise<FauxOpikFixture> {
	const selected = version(selectedVersionLabel, selectedVersionHash, 2);
	const selectedItems = [
		item("item-1", { input: "question", expected_output: "answer" }),
		item("item-2", { export_id: "old-export", payload: { output: "answer" } }),
	];
	const state: FixtureState = {
		datasets: [dataset()],
		dataset: dataset(),
		project: { id: projectId, name: "Evaluation fixture project" },
		versions: [selected],
		itemsByVersionHash: new Map([[selectedVersionHash, selectedItems]]),
		...options,
	};
	const requests: RecordedRequest[] = [];
	const server = createServer(async (request, response) => {
		const body = await readBody(request);
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		requests.push({
			method: request.method ?? "",
			url: `${url.pathname}${url.search}`,
			headers: request.headers,
			body,
		});
		let reply = state.override?.(url, response);
		if (!reply) reply = defaultReply(state, request.method ?? "", url);
		const status = reply.status ?? 200;
		let finished = false;
		response.on("finish", () => {
			finished = true;
		});
		response.on("close", () => reply?.onClose?.(finished));
		response.writeHead(status, { "content-type": "application/json", ...reply.headers });
		const rawBody = jsonBody(reply.body ?? {});
		if (reply.keepOpen) {
			response.write(rawBody);
			return;
		}
		if (reply.delayMs !== undefined) {
			const timer = setTimeout(() => response.end(rawBody), reply.delayMs);
			response.on("close", () => clearTimeout(timer));
			return;
		}
		response.end(rawBody);
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address() as AddressInfo;
	return {
		target: { url: `http://127.0.0.1:${address.port}`, workspace },
		requests,
		state,
		async close() {
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()));
			});
		},
	};
}

function defaultReply(state: FixtureState, method: string, url: URL): FauxReply {
	if (method !== "GET") return { status: 405, body: { error: "writes are disabled in this fixture" } };
	const path = url.pathname;
	if (path === "/api/v1/private/datasets") {
		const pageNumber = Number(url.searchParams.get("page"));
		const size = Number(url.searchParams.get("size"));
		return {
			body: page(slicePage(state.datasets, pageNumber, size), pageNumber, state.datasets.length, {
				sortable_by: [],
			}),
		};
	}
	const itemPath = /^\/api\/v1\/private\/datasets\/([^/]+)\/items$/.exec(path);
	if (itemPath) {
		const pageNumber = Number(url.searchParams.get("page"));
		const size = Number(url.searchParams.get("size"));
		const hash = url.searchParams.get("version") ?? "";
		const items = state.itemsByVersionHash.get(hash);
		if (!items) return { status: 400, body: { error: "fixed version hash is required" } };
		return {
			body: page(slicePage(items, pageNumber, size), pageNumber, items.length, { columns: [], sortable_by: [] }),
		};
	}
	const versionHashPath = /^\/api\/v1\/private\/datasets\/([^/]+)\/versions\/hash\/([^/]+)$/.exec(path);
	if (versionHashPath) {
		const hash = decodeURIComponent(versionHashPath[2]);
		const found = state.versions.find((entry) => isRecord(entry) && entry.version_hash === hash);
		return found === undefined ? { status: 404, body: { error: "missing version" } } : { body: found };
	}
	const versionsPath = /^\/api\/v1\/private\/datasets\/([^/]+)\/versions$/.exec(path);
	if (versionsPath) {
		const pageNumber = Number(url.searchParams.get("page"));
		const size = Number(url.searchParams.get("size"));
		return { body: page(slicePage(state.versions, pageNumber, size), pageNumber, state.versions.length, {}, size) };
	}
	const datasetPath = /^\/api\/v1\/private\/datasets\/([^/]+)$/.exec(path);
	if (datasetPath) return datasetPath[1] === datasetId ? { body: state.dataset } : { status: 404, body: {} };
	const projectPath = /^\/api\/v1\/private\/projects\/([^/]+)$/.exec(path);
	if (projectPath) return projectPath[1] === projectId ? { body: state.project } : { status: 404, body: {} };
	return { status: 404, body: { error: "unknown faux route" } };
}

function slicePage(values: unknown[], pageNumber: number, size: number): unknown[] {
	return values.slice((pageNumber - 1) * size, pageNumber * size);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function filesIn(directory: string): Promise<string[]> {
	try {
		return await readdir(directory);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
		throw error;
	}
}

function assertReadOnlyFixture(fixture: FauxOpikFixture): void {
	assert.ok(fixture.requests.length > 0);
	for (const request of fixture.requests) {
		assert.equal(request.method, "GET");
		assert.equal(request.headers["comet-workspace"], workspace);
		assert.equal(request.headers["content-type"], "application/json");
		assert.equal(request.body, "");
		assert.equal(request.headers.authorization, undefined);
	}
}

test("dataset catalog paginates metadata without fetching each dataset's versions", async () => {
	const datasets = Array.from({ length: 101 }, (_, index) => ({
		id: uuid(`dataset-${index}`),
		name: `Dataset ${index}`,
		project_id: projectId,
	}));
	const fixture = await startFauxOpik({ datasets });
	try {
		const result = await listEvaluationCatalog(fixture.target);
		assert.equal(result.length, 101);
		assert.equal(result[0]?.id, uuid("dataset-0"));
		assert.deepEqual(
			fixture.requests.map((request) => request.url),
			["/api/v1/private/datasets?page=1&size=100", "/api/v1/private/datasets?page=2&size=100"],
		);
		assertReadOnlyFixture(fixture);
	} finally {
		await fixture.close();
	}
});

test("version catalog is a separate bounded operation", async () => {
	const versions = Array.from({ length: 101 }, (_, index) => version(`version-${index}`, `hash-${index}`, 0));
	const fixture = await startFauxOpik({ versions });
	try {
		const result = await listEvaluationVersions(fixture.target, datasetId);
		assert.equal(result.length, 101);
		assert.equal(result[0]?.id, uuid("version-0"));
		assert.equal(result.at(-1)?.id, uuid("version-100"));
		assert.deepEqual(
			fixture.requests.map((request) => request.url),
			[
				`/api/v1/private/datasets/${datasetId}/versions?page=1&size=100`,
				`/api/v1/private/datasets/${datasetId}/versions?page=2&size=100`,
			],
		);
		assertReadOnlyFixture(fixture);
	} finally {
		await fixture.close();
	}
});

test("version pages report the requested size when the final page is short", async () => {
	const versions = [
		version("version-a", "hash-a", 0),
		version("version-b", "hash-b", 0),
		version("version-c", "hash-c", 0),
	];
	const fixture = await startFauxOpik({ versions });
	try {
		assert.equal((await listEvaluationVersions(fixture.target, datasetId)).length, 3);
		const request = fixture.requests[0];
		assert.ok(request);
		assert.equal(new URL(request.url, fixture.target.url).searchParams.get("size"), "100");
	} finally {
		await fixture.close();
	}
});

test("snapshot binds the selected version, project, workspace and original item data", async () => {
	const selected = version(selectedVersionLabel, selectedVersionHash, 2);
	const latest = version("version-latest", "latest-hash", 1);
	const fixture = await startFauxOpik({
		versions: [latest, selected],
		itemsByVersionHash: new Map([
			[
				selectedVersionHash,
				[
					item("item-valid", { input: "question", expected_output: "answer" }),
					item("item-d1", { export_id: "export-1", payload: { output: "answer" } }),
				],
			],
			["latest-hash", [item("latest-only", { input: "latest", expected_output: "wrong target" })]],
		]),
	});
	const directory = await mkdtemp(join(tmpdir(), "evaluation-snapshot-"));
	try {
		const store = new EvaluationSnapshotStore(join(directory, "snapshots"));
		const snapshot = await loadEvaluationSnapshot(fixture.target, datasetId, selectedVersionId, store);
		assert.deepEqual(snapshot.target, fixture.target);
		assert.equal(snapshot.datasetId, datasetId);
		assert.equal(snapshot.datasetName, `Dataset ${datasetId}`);
		assert.equal(snapshot.projectId, projectId);
		assert.equal(snapshot.projectName, "Evaluation fixture project");
		assert.equal(snapshot.versionId, selectedVersionId);
		assert.equal(snapshot.versionHash, selectedVersionHash);
		assert.equal(snapshot.itemsTotal, 2);
		assert.deepEqual(snapshot.itemIds, [uuid("item-valid"), uuid("item-d1")]);
		assert.deepEqual(snapshot.items[0]?.validation, {
			kind: "valid",
			input: "question",
			expectedOutput: "answer",
		});
		assert.deepEqual(snapshot.items[1]?.validation, { kind: "invalid_input", reason: "input_missing" });
		assert.deepEqual(snapshot.items[1]?.data, { export_id: "export-1", payload: { output: "answer" } });
		assert.match(snapshot.snapshotId, /^[a-f0-9]{64}$/);
		assert.match(snapshot.contentHash, /^[a-f0-9]{64}$/);
		assert.deepEqual(await store.read(snapshot.snapshotId), snapshot);
		assert.ok(
			fixture.requests.some(
				(request) => request.url === `/api/v1/private/datasets/${datasetId}/versions/hash/${selectedVersionHash}`,
			),
		);
		const itemRequest = fixture.requests.find((request) => request.url.includes("/items?"));
		assert.ok(itemRequest);
		assert.equal(new URL(itemRequest.url, fixture.target.url).searchParams.get("version"), selectedVersionHash);
		assertReadOnlyFixture(fixture);
	} finally {
		await fixture.close();
		await rm(directory, { recursive: true, force: true });
	}
});

test("bounded draft read returns row metadata without publishing a snapshot", async () => {
	const fixture = await startFauxOpik();
	const directory = await mkdtemp(join(tmpdir(), "evaluation-unpublished-draft-"));
	try {
		const operation = createOpikReadOperation(fixture.target);
		const identity = await readEvaluationDatasetIdentity(operation, datasetId);
		const versions = await readEvaluationVersions(operation, datasetId);
		const selected = versions.find((entry) => entry.id === selectedVersionId);
		assert.ok(selected);
		const read = await readEvaluationSnapshotDraft(operation, identity, selected);
		assert.equal(read.draft.datasetId, datasetId);
		assert.equal(read.draft.versionId, selectedVersionId);
		assert.deepEqual(read.readbackRows, [
			{ id: uuid("item-1"), source: "sdk", traceId: undefined, spanId: undefined },
			{ id: uuid("item-2"), source: "sdk", traceId: undefined, spanId: undefined },
		]);
		assert.deepEqual(await filesIn(join(directory, "snapshots")), []);
		assertReadOnlyFixture(fixture);
	} finally {
		await fixture.close();
		await rm(directory, { recursive: true, force: true });
	}
});

test("snapshot rejects missing project identity before reading versions or items", async () => {
	const fixture = await startFauxOpik({ dataset: { id: datasetId, name: "No project" } });
	const directory = await mkdtemp(join(tmpdir(), "evaluation-no-project-"));
	try {
		const store = new EvaluationSnapshotStore(join(directory, "snapshots"));
		await assert.rejects(loadEvaluationSnapshot(fixture.target, datasetId, selectedVersionId, store), /project/i);
		assert.equal(
			fixture.requests.some((request) => request.url.includes("/versions")),
			false,
		);
		assert.equal(
			fixture.requests.some((request) => request.url.includes("/items?")),
			false,
		);
		assert.deepEqual(await filesIn(join(directory, "snapshots")), []);
	} finally {
		await fixture.close();
		await rm(directory, { recursive: true, force: true });
	}
});

test("version endpoint failure and missing selection fail closed without latest fallback", async () => {
	for (const scenario of ["unavailable", "missing"] as const) {
		const fixture = await startFauxOpik({
			versions:
				scenario === "missing"
					? [version("version-latest", "latest-hash", 1)]
					: [version(selectedVersionLabel, selectedVersionHash, 2)],
			override: (url) =>
				scenario === "unavailable" && url.pathname.endsWith("/versions")
					? { status: 403, body: { message: "versioning unavailable" } }
					: undefined,
		});
		const directory = await mkdtemp(join(tmpdir(), "evaluation-version-unavailable-"));
		try {
			const store = new EvaluationSnapshotStore(join(directory, "snapshots"));
			await assert.rejects(loadEvaluationSnapshot(fixture.target, datasetId, selectedVersionId, store));
			assert.equal(
				fixture.requests.some((request) => request.url.includes("/items?")),
				false,
			);
			assert.deepEqual(await filesIn(join(directory, "snapshots")), []);
		} finally {
			await fixture.close();
			await rm(directory, { recursive: true, force: true });
		}
	}
});

test("hash readback must match the selected version ID and hash", async () => {
	const fixture = await startFauxOpik({
		override: (url) =>
			url.pathname.endsWith(`/versions/hash/${selectedVersionHash}`)
				? { body: version("other-version", "other-hash", 2) }
				: undefined,
	});
	const directory = await mkdtemp(join(tmpdir(), "evaluation-version-readback-"));
	try {
		const store = new EvaluationSnapshotStore(join(directory, "snapshots"));
		await assert.rejects(loadEvaluationSnapshot(fixture.target, datasetId, selectedVersionId, store), /version/i);
		assert.equal(
			fixture.requests.some((request) => request.url.includes("/items?")),
			false,
		);
		assert.deepEqual(await filesIn(join(directory, "snapshots")), []);
	} finally {
		await fixture.close();
		await rm(directory, { recursive: true, force: true });
	}
});

test("opaque version hashes are preserved and encoded without assuming a format", async () => {
	const versionHash = "opaque/hash ? value";
	const fixture = await startFauxOpik({
		versions: [version(selectedVersionLabel, versionHash, 1)],
		itemsByVersionHash: new Map([[versionHash, [item("opaque-hash-item", { input: "q", expected_output: "a" })]]]),
	});
	const directory = await mkdtemp(join(tmpdir(), "evaluation-opaque-version-hash-"));
	try {
		const store = new EvaluationSnapshotStore(join(directory, "snapshots"));
		const snapshot = await loadEvaluationSnapshot(fixture.target, datasetId, selectedVersionId, store);
		assert.equal(snapshot.versionHash, versionHash);
		assert.ok(
			fixture.requests.some((request) => request.url.includes(`/versions/hash/${encodeURIComponent(versionHash)}`)),
		);
		const itemRequest = fixture.requests.find((request) => request.url.includes("/items?"));
		assert.ok(itemRequest);
		assert.equal(new URL(itemRequest.url, fixture.target.url).searchParams.get("version"), versionHash);
	} finally {
		await fixture.close();
		await rm(directory, { recursive: true, force: true });
	}
});

test("pagination rejects totals beyond catalog and version limits", async () => {
	const datasetFixture = await startFauxOpik({
		override: (url) =>
			url.pathname.endsWith("/datasets")
				? { body: { content: [], page: 1, size: 0, total: 501, sortable_by: [] } }
				: undefined,
	});
	try {
		await assert.rejects(listEvaluationCatalog(datasetFixture.target), /500/);
		assert.equal(datasetFixture.requests.length, 1);
	} finally {
		await datasetFixture.close();
	}

	const versionFixture = await startFauxOpik({
		override: (url) =>
			url.pathname.endsWith("/versions") ? { body: { content: [], page: 1, size: 100, total: 1001 } } : undefined,
	});
	try {
		await assert.rejects(listEvaluationVersions(versionFixture.target, datasetId), /1000/);
		assert.equal(versionFixture.requests.length, 1);
	} finally {
		await versionFixture.close();
	}
});

test("items over 200 are rejected before fetching any item page", async () => {
	const largeVersion = version(selectedVersionLabel, selectedVersionHash, 201);
	const fixture = await startFauxOpik({ versions: [largeVersion] });
	const directory = await mkdtemp(join(tmpdir(), "evaluation-items-limit-"));
	try {
		const store = new EvaluationSnapshotStore(join(directory, "snapshots"));
		await assert.rejects(loadEvaluationSnapshot(fixture.target, datasetId, selectedVersionId, store), /200/);
		assert.equal(
			fixture.requests.some((request) => request.url.includes("/items?")),
			false,
		);
		assert.deepEqual(await filesIn(join(directory, "snapshots")), []);
	} finally {
		await fixture.close();
		await rm(directory, { recursive: true, force: true });
	}
});

test("page metadata and item IDs must close exactly before publishing", async () => {
	const duplicatedItems = Array.from({ length: 26 }, (_, index) =>
		item(index === 25 ? "item-0" : `item-${index}`, {
			input: `input-${index}`,
			expected_output: `expected-${index}`,
		}),
	);
	const fixture = await startFauxOpik({
		versions: [version(selectedVersionLabel, selectedVersionHash, duplicatedItems.length)],
		itemsByVersionHash: new Map([[selectedVersionHash, duplicatedItems]]),
	});
	const directory = await mkdtemp(join(tmpdir(), "evaluation-duplicate-items-"));
	try {
		const store = new EvaluationSnapshotStore(join(directory, "snapshots"));
		await assert.rejects(
			loadEvaluationSnapshot(fixture.target, datasetId, selectedVersionId, store),
			/duplicate|unique/i,
		);
		assert.deepEqual(await filesIn(join(directory, "snapshots")), []);
		assert.deepEqual(
			fixture.requests
				.filter((request) => request.url.includes("/items?"))
				.map((request) => new URL(request.url, fixture.target.url).searchParams.get("page")),
			["1", "2"],
		);
	} finally {
		await fixture.close();
		await rm(directory, { recursive: true, force: true });
	}

	const badPageFixture = await startFauxOpik({
		override: (url) =>
			url.pathname.endsWith("/items")
				? {
						body: {
							content: [item("item-1", { input: "q", expected_output: "a" })],
							page: 1,
							size: 1,
							total: 3,
							columns: [],
							sortable_by: [],
						},
					}
				: undefined,
	});
	const badPageDirectory = await mkdtemp(join(tmpdir(), "evaluation-incomplete-page-"));
	try {
		const store = new EvaluationSnapshotStore(join(badPageDirectory, "snapshots"));
		await assert.rejects(
			loadEvaluationSnapshot(badPageFixture.target, datasetId, selectedVersionId, store),
			/total|count|page/i,
		);
		assert.deepEqual(await filesIn(join(badPageDirectory, "snapshots")), []);
	} finally {
		await badPageFixture.close();
		await rm(badPageDirectory, { recursive: true, force: true });
	}
});

test("fixed Opik dataset, project, version and item UUID fields are validated", async () => {
	const catalogFixture = await startFauxOpik({ datasets: [{ id: "..", name: "Invalid ID", project_id: projectId }] });
	try {
		await assert.rejects(listEvaluationCatalog(catalogFixture.target), /UUID/i);
	} finally {
		await catalogFixture.close();
	}

	const projectFixture = await startFauxOpik({
		dataset: { id: datasetId, name: "Invalid project", project_id: ".." },
	});
	const projectDirectory = await mkdtemp(join(tmpdir(), "evaluation-invalid-project-uuid-"));
	try {
		const store = new EvaluationSnapshotStore(join(projectDirectory, "snapshots"));
		await assert.rejects(loadEvaluationSnapshot(projectFixture.target, datasetId, selectedVersionId, store), /UUID/i);
		assert.equal(
			projectFixture.requests.length,
			1,
			"invalid project ID must be rejected before its endpoint is requested",
		);
	} finally {
		await projectFixture.close();
		await rm(projectDirectory, { recursive: true, force: true });
	}

	const versionFixture = await startFauxOpik({
		versions: [
			{ id: "..", dataset_id: datasetId, version_hash: selectedVersionHash, version_name: "v1", items_total: 2 },
		],
	});
	try {
		await assert.rejects(listEvaluationVersions(versionFixture.target, datasetId), /UUID/i);
	} finally {
		await versionFixture.close();
	}

	const badItem = { ...item("bad-item", { input: "question", expected_output: "answer" }), id: ".." };
	const itemFixture = await startFauxOpik({
		versions: [version(selectedVersionLabel, selectedVersionHash, 1)],
		itemsByVersionHash: new Map([[selectedVersionHash, [badItem]]]),
	});
	const itemDirectory = await mkdtemp(join(tmpdir(), "evaluation-invalid-item-uuid-"));
	try {
		const store = new EvaluationSnapshotStore(join(itemDirectory, "snapshots"));
		await assert.rejects(loadEvaluationSnapshot(itemFixture.target, datasetId, selectedVersionId, store), /UUID/i);
		assert.deepEqual(await filesIn(join(itemDirectory, "snapshots")), []);
	} finally {
		await itemFixture.close();
		await rm(itemDirectory, { recursive: true, force: true });
	}
});

test("sample schema tags invalid inputs without guessing expected output or trimming strings", async () => {
	const values = [
		item("empty-strings", { input: "", expected_output: "" }),
		item("missing-input", { expected_output: "answer", output: "do not infer" }),
		item("wrong-input", { input: 7, expected_output: "answer" }),
		item("missing-expected", { input: "question", output: "do not infer" }),
		item("d1-export", { export_id: "old-export", payload: { input: "do not infer", output: "answer" } }),
		item("large-input", { input: "x".repeat(8193), expected_output: "answer" }),
		item("large-expected", { input: "question", expected_output: "界".repeat(2731) }),
		item("not-object", null),
	];
	const fixture = await startFauxOpik({
		versions: [version(selectedVersionLabel, selectedVersionHash, values.length)],
		itemsByVersionHash: new Map([[selectedVersionHash, values]]),
	});
	const directory = await mkdtemp(join(tmpdir(), "evaluation-schema-"));
	try {
		const store = new EvaluationSnapshotStore(join(directory, "snapshots"));
		const snapshot = await loadEvaluationSnapshot(fixture.target, datasetId, selectedVersionId, store);
		assert.deepEqual(
			snapshot.items.map((entry) => entry.validation),
			[
				{ kind: "valid", input: "", expectedOutput: "" },
				{ kind: "invalid_input", reason: "input_missing" },
				{ kind: "invalid_input", reason: "input_not_string" },
				{ kind: "invalid_input", reason: "expected_output_missing" },
				{ kind: "invalid_input", reason: "input_missing" },
				{ kind: "invalid_input", reason: "field_too_large", field: "input" },
				{ kind: "invalid_input", reason: "field_too_large", field: "expected_output" },
				{ kind: "invalid_input", reason: "data_not_object" },
			],
		);
		assert.deepEqual(snapshot.items[4]?.data, values[4]?.data);
		assertReadOnlyFixture(fixture);
	} finally {
		await fixture.close();
		await rm(directory, { recursive: true, force: true });
	}
});

test("immutable snapshot publication reuses identical data and rejects changed content", async () => {
	const fixture = await startFauxOpik();
	const directory = await mkdtemp(join(tmpdir(), "evaluation-snapshot-race-"));
	try {
		const store = new EvaluationSnapshotStore(join(directory, "snapshots"));
		const [first, concurrent] = await Promise.all([
			loadEvaluationSnapshot(fixture.target, datasetId, selectedVersionId, store),
			loadEvaluationSnapshot(fixture.target, datasetId, selectedVersionId, store),
		]);
		assert.equal(first.snapshotId, concurrent.snapshotId);
		assert.equal(first.contentHash, concurrent.contentHash);
		assert.deepEqual(await filesIn(join(directory, "snapshots")), [`${first.snapshotId}.json`]);

		fixture.state.itemsByVersionHash.set(selectedVersionHash, [
			item("item-1", { input: "question", expected_output: "changed" }),
			item("item-2", { export_id: "old-export", payload: { output: "answer" } }),
		]);
		await assert.rejects(
			loadEvaluationSnapshot(fixture.target, datasetId, selectedVersionId, store),
			/immutable|conflict|different/i,
		);
		assert.deepEqual(await store.read(first.snapshotId), first);
	} finally {
		await fixture.close();
		await rm(directory, { recursive: true, force: true });
	}
});

test("snapshot matching accepts identical content and rejects same-version data or identity drift without writing", async () => {
	const fixture = await startFauxOpik();
	const directory = await mkdtemp(join(tmpdir(), "evaluation-snapshot-match-"));
	try {
		const root = join(directory, "snapshots");
		const store = new EvaluationSnapshotStore(root);
		const snapshot = await loadEvaluationSnapshot(fixture.target, datasetId, selectedVersionId, store);
		const path = join(root, `${snapshot.snapshotId}.json`);
		const original = await readFile(path, "utf8");
		const { snapshotId: _snapshotId, contentHash: _contentHash, ...draft } = snapshot;

		assert.doesNotThrow(() => assertEvaluationSnapshotMatches(snapshot, draft));

		const changedGold: EvaluationDatasetSnapshotDraft = {
			...draft,
			items: draft.items.map((entry, index) =>
				index === 0
					? {
							...entry,
							data: { input: "question", expected_output: "changed gold" },
							validation: { kind: "valid", input: "question", expectedOutput: "changed gold" },
						}
					: entry,
			),
		};
		assert.throws(() => assertEvaluationSnapshotMatches(snapshot, changedGold), /match|conflict|immutable/i);

		const changedIdentity: EvaluationDatasetSnapshotDraft = { ...draft, projectName: "renamed project" };
		assert.throws(() => assertEvaluationSnapshotMatches(snapshot, changedIdentity), /match|conflict|immutable/i);
		assert.equal(await readFile(path, "utf8"), original);
		assert.deepEqual(await filesIn(root), [`${snapshot.snapshotId}.json`]);
	} finally {
		await fixture.close();
		await rm(directory, { recursive: true, force: true });
	}
});

test("corrupted snapshot content is rejected by its persisted content hash", async () => {
	const fixture = await startFauxOpik();
	const directory = await mkdtemp(join(tmpdir(), "evaluation-snapshot-corrupt-"));
	try {
		const root = join(directory, "snapshots");
		const store = new EvaluationSnapshotStore(root);
		const snapshot = await loadEvaluationSnapshot(fixture.target, datasetId, selectedVersionId, store);
		const path = join(root, `${snapshot.snapshotId}.json`);
		const raw = await readFile(path, "utf8");
		await writeFile(path, raw.replace(snapshot.contentHash, "0".repeat(64)));
		await assert.rejects(store.read(snapshot.snapshotId), /hash|invalid|corrupt/i);
		await writeFile(path, raw.replace('{"schemaVersion":1', '{"unboundField":true,"schemaVersion":1'));
		await assert.rejects(store.read(snapshot.snapshotId), /hash|invalid|corrupt/i);
	} finally {
		await fixture.close();
		await rm(directory, { recursive: true, force: true });
	}
});

test("snapshot hash includes an own __proto__ property from persisted JSON", async () => {
	const fixture = await startFauxOpik();
	const directory = await mkdtemp(join(tmpdir(), "evaluation-snapshot-proto-key-"));
	try {
		const root = join(directory, "snapshots");
		const store = new EvaluationSnapshotStore(root);
		const snapshot = await loadEvaluationSnapshot(fixture.target, datasetId, selectedVersionId, store);
		const path = join(root, `${snapshot.snapshotId}.json`);
		const raw = await readFile(path, "utf8");
		const tampered: unknown = JSON.parse(raw);
		assert.ok(isRecord(tampered));
		Object.defineProperty(tampered, "__proto__", {
			value: { unbound: true },
			enumerable: true,
		});
		const serialized = JSON.stringify(tampered);
		assert.match(serialized, /"__proto__":/);
		const parsed: unknown = JSON.parse(serialized);
		assert.ok(isRecord(parsed));
		assert.equal(Object.hasOwn(parsed, "__proto__"), true);
		await writeFile(path, serialized);
		await assert.rejects(store.read(snapshot.snapshotId), /hash|invalid|corrupt/i);
	} finally {
		await fixture.close();
		await rm(directory, { recursive: true, force: true });
	}
});

test("snapshot size overflow leaves no published file", async () => {
	const largeText = "x".repeat(3 * 1024 * 1024);
	const values = Array.from({ length: 51 }, (_, index) =>
		item(`large-${index}`, index % 25 === 0 ? { padding: largeText } : { input: "small", expected_output: "small" }),
	);
	const fixture = await startFauxOpik({
		versions: [version(selectedVersionLabel, selectedVersionHash, values.length)],
		itemsByVersionHash: new Map([[selectedVersionHash, values]]),
	});
	const directory = await mkdtemp(join(tmpdir(), "evaluation-snapshot-too-large-"));
	try {
		const root = join(directory, "snapshots");
		const store = new EvaluationSnapshotStore(root);
		await assert.rejects(
			loadEvaluationSnapshot(fixture.target, datasetId, selectedVersionId, store),
			/8 MiB|snapshot.*size|size limit/i,
		);
		assert.deepEqual(await filesIn(root), []);
	} finally {
		await fixture.close();
		await rm(directory, { recursive: true, force: true });
	}
});

test("snapshot capacity check and publication agree at the 8 MiB boundary", async () => {
	const fixture = await startFauxOpik();
	const directory = await mkdtemp(join(tmpdir(), "evaluation-snapshot-capacity-boundary-"));
	try {
		const itemIds = Array.from({ length: 200 }, (_, index) => uuid(`capacity-${index}`));
		const makeDraft = (fieldLength: number): EvaluationDatasetSnapshotDraft => {
			const value = "\u0000".repeat(fieldLength);
			return {
				schemaVersion: 1,
				target: fixture.target,
				datasetId,
				datasetName: "Capacity boundary dataset",
				projectId,
				projectName: "Evaluation fixture project",
				versionId: selectedVersionId,
				versionHash: "00000000",
				itemsTotal: itemIds.length,
				itemIds,
				items: itemIds.map((id) => ({
					id,
					data: { input: value, expected_output: value },
					validation: { kind: "valid", input: value, expectedOutput: value },
				})),
			};
		};
		const limit = 8 * 1024 * 1024;
		let minimum = 0;
		let maximum = 8192;
		let fittingLength = -1;
		let fittingBytes = 0;
		while (minimum <= maximum) {
			const fieldLength = Math.floor((minimum + maximum) / 2);
			try {
				fittingBytes = assertEvaluationSnapshotFits(makeDraft(fieldLength));
				fittingLength = fieldLength;
				minimum = fieldLength + 1;
			} catch (error) {
				if (!(error instanceof Error) || !/snapshot exceeds the 8 MiB size limit/i.test(error.message)) throw error;
				maximum = fieldLength - 1;
			}
		}
		assert.ok(fittingLength >= 0);
		assert.ok(limit - fittingBytes < 8192, `expected boundary-adjacent snapshot, got ${fittingBytes} bytes`);
		const root = join(directory, "snapshots");
		const store = new EvaluationSnapshotStore(root);
		const fittingDraft = makeDraft(fittingLength);
		assert.equal(assertEvaluationSnapshotFits(fittingDraft), fittingBytes);
		const snapshot = await store.publish(fittingDraft);
		assert.equal(
			Buffer.byteLength(await readFile(join(root, `${snapshot.snapshotId}.json`), "utf8"), "utf8"),
			fittingBytes,
		);
		const overflowingDraft = makeDraft(fittingLength + 1);
		assert.throws(() => assertEvaluationSnapshotFits(overflowingDraft), /8 MiB/);
		await assert.rejects(store.publish(overflowingDraft), /8 MiB/);
		assert.deepEqual(await filesIn(root), [`${snapshot.snapshotId}.json`]);
	} finally {
		await fixture.close();
		await rm(directory, { recursive: true, force: true });
	}
});

test("read adapter rejects redirects without following or exposing response bodies", async () => {
	const fixture = await startFauxOpik({
		override: (url) =>
			url.pathname.endsWith("/datasets")
				? { status: 302, headers: { location: "http://127.0.0.1:1/private" }, body: "sensitive response text" }
				: undefined,
	});
	try {
		const operation = createOpikReadOperation(fixture.target);
		await assert.rejects(operation.listDatasets(1, 100), (error: unknown) => {
			assert.ok(error instanceof Error);
			assert.match(error.message, /HTTP 302/);
			assert.equal(error.message.includes("sensitive response text"), false);
			return true;
		});
		assert.equal(fixture.requests.length, 1);
	} finally {
		await fixture.close();
	}
});

test("read adapter sends no request when its external signal is already aborted", async () => {
	const fixture = await startFauxOpik();
	const controller = new AbortController();
	controller.abort();
	try {
		const operation = createOpikReadOperation(fixture.target, controller.signal);
		await assert.rejects(operation.listDatasets(1, 100), /cancel|unavailable|timed out/i);
		assert.deepEqual(fixture.requests, []);
	} finally {
		await fixture.close();
	}
});

test("experiment GET accepts 404 as missing but rejects a null body with status 200", async () => {
	const fixture = await startFauxOpik({
		override: (url) => (url.pathname.startsWith("/api/v1/private/experiments/") ? { body: "null" } : undefined),
	});
	try {
		await assert.rejects(
			createOpikReadOperation(fixture.target).getExperiment(uuid("missing-experiment")),
			/Invalid Opik experiment/i,
		);
		assert.equal(fixture.requests.length, 1);
		assert.equal(fixture.requests[0]?.method, "GET");
	} finally {
		await fixture.close();
	}
});

test("read adapter cancellation interrupts a native fetch while its response body is streaming", async () => {
	const responseClosed = Promise.withResolvers<boolean>();
	const fixture = await startFauxOpik({
		override: (url) =>
			url.pathname.endsWith("/datasets")
				? { body: '{"partial":', keepOpen: true, onClose: responseClosed.resolve }
				: undefined,
	});
	const firstChunkRead = Promise.withResolvers<void>();
	const controller = new AbortController();
	const nativeFetch = globalThis.fetch;
	globalThis.fetch = async (input, init) => {
		const response = await nativeFetch(input, init);
		if (new URL(String(input)).pathname.endsWith("/datasets")) {
			const reader = response.body?.getReader();
			assert.ok(reader);
			let observedFirstChunk = false;
			const body = new ReadableStream<Uint8Array>({
				async pull(stream) {
					const chunk = await reader.read();
					if (chunk.done) {
						stream.close();
						return;
					}
					stream.enqueue(chunk.value);
					if (!observedFirstChunk) {
						observedFirstChunk = true;
						firstChunkRead.resolve();
					}
				},
				cancel(reason) {
					return reader.cancel(reason);
				},
			});
			return new Response(body, { status: response.status, headers: response.headers });
		}
		return response;
	};
	try {
		const operation = createOpikReadOperation(fixture.target, controller.signal);
		const reading = operation.listDatasets(1, 100);
		await firstChunkRead.promise;
		const abortedAt = performance.now();
		controller.abort();
		await assert.rejects(reading, (error: unknown) => {
			assert.ok(error instanceof Error);
			assert.equal(error.message, "Opik request cancelled");
			return true;
		});
		assert.ok(
			performance.now() - abortedAt < 1000,
			"the external signal should interrupt the read before its 5s timeout",
		);
		assert.equal(await responseClosed.promise, false);
		assert.equal(fixture.requests.length, 1);
	} finally {
		globalThis.fetch = nativeFetch;
		await fixture.close();
	}
});

test("read adapter cancels an oversized streamed response", async () => {
	const responseClosed = Promise.withResolvers<boolean>();
	const fixture = await startFauxOpik({
		override: (url) =>
			url.pathname.endsWith("/datasets")
				? {
						body: Buffer.alloc(4 * 1024 * 1024 + 1, 32),
						keepOpen: true,
						onClose: responseClosed.resolve,
					}
				: undefined,
	});
	try {
		const operation = createOpikReadOperation(fixture.target);
		await assert.rejects(operation.listDatasets(1, 100), /response exceeds .*size limit/i);
		assert.equal(await responseClosed.promise, false, "the server never completed its response");
	} finally {
		await fixture.close();
	}
});

test("read adapter applies a five-second request timeout", { timeout: 10000 }, async () => {
	const fixture = await startFauxOpik({
		override: (url) =>
			url.pathname.endsWith("/datasets") ? { delayMs: 6000, body: page([], 1, 0, { sortable_by: [] }) } : undefined,
	});
	try {
		const operation = createOpikReadOperation(fixture.target);
		await assert.rejects(operation.listDatasets(1, 100), /unavailable|timed out/i);
		assert.equal(fixture.requests.length, 1);
	} finally {
		await fixture.close();
	}
});

test("read adapter hides body-stream timeout details", { timeout: 10000 }, async () => {
	const fixture = await startFauxOpik({
		override: (url) => (url.pathname.endsWith("/datasets") ? { body: '{"partial":', keepOpen: true } : undefined),
	});
	try {
		const operation = createOpikReadOperation(fixture.target);
		await assert.rejects(
			operation.listDatasets(1, 100),
			(error: unknown) => error instanceof Error && error.message === "Opik is unavailable or timed out",
		);
	} finally {
		await fixture.close();
	}
});

test("read adapter rejects non-loopback targets before opening a request", async () => {
	assert.throws(() => createOpikReadOperation({ url: "http://example.invalid", workspace }), /loopback/i);
});

test("inbound Opik IDs and hash path segments are rejected before any request", async () => {
	const fixture = await startFauxOpik();
	const directory = await mkdtemp(join(tmpdir(), "evaluation-invalid-ids-"));
	try {
		const operation = createOpikReadOperation(fixture.target);
		const store = new EvaluationSnapshotStore(join(directory, "snapshots"));
		await assert.rejects(
			Promise.resolve().then(() => operation.getDataset("..")),
			/UUID/i,
		);
		await assert.rejects(
			Promise.resolve().then(() => operation.getProject("..")),
			/UUID/i,
		);
		await assert.rejects(
			Promise.resolve().then(() => operation.listVersions("..", 1, 100)),
			/UUID/i,
		);
		await assert.rejects(
			Promise.resolve().then(() => operation.getVersionByHash(datasetId, "..")),
			/hash/i,
		);
		await assert.rejects(
			Promise.resolve().then(() => operation.listItems(datasetId, "..", 1, 25)),
			/hash/i,
		);
		await assert.rejects(
			Promise.resolve().then(() => operation.listItems("..", selectedVersionHash, 1, 25)),
			/UUID/i,
		);
		await assert.rejects(listEvaluationVersions(fixture.target, ".."), /UUID/i);
		await assert.rejects(loadEvaluationSnapshot(fixture.target, "..", selectedVersionId, store), /UUID/i);
		await assert.rejects(loadEvaluationSnapshot(fixture.target, datasetId, "..", store), /UUID/i);
		assert.equal(fixture.requests.length, 0);
	} finally {
		await fixture.close();
		await rm(directory, { recursive: true, force: true });
	}
});

test("read operation enforces its 80-request budget", async () => {
	const fixture = await startFauxOpik();
	try {
		const operation = createOpikReadOperation(fixture.target);
		for (let request = 0; request < 80; request++) await operation.listDatasets(1, 100);
		await assert.rejects(operation.listDatasets(1, 100), /80/);
		assert.equal(fixture.requests.length, 80);
	} finally {
		await fixture.close();
	}
});
