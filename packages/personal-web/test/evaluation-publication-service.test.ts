import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import {
	EvaluationPublicationService,
	EvaluationPublicationServiceError,
} from "../src/evaluation/publication-service.ts";
import { EvaluationTaskSetPublicationStore } from "../src/evaluation/publication-store.ts";
import { EvaluationTaskSetStore } from "../src/evaluation/task-set.ts";
import type { EvaluationTarget } from "../src/evaluation/types.ts";

const project = { id: "019a1234-5678-7000-8000-000000000001", name: "evaluation-project" };
const versionId = "019a1234-5678-7000-8000-000000000002";
const versionHash = "publication-version-hash";
const temporaryPrefix = "evaluation-publication-service-";

interface FauxRequest {
	method: string;
	path: string;
	body: unknown;
}

interface FauxState {
	dataset: Record<string, unknown> | null;
	versions: Record<string, unknown>[];
	items: Record<string, unknown>[];
}

interface FauxOpikFixture {
	target: EvaluationTarget;
	requests: FauxRequest[];
	state: FauxState;
	close(): Promise<void>;
}

interface TemporaryAgentDirectory {
	agentDir: string;
	dispose(): Promise<void>;
}

interface ReadGate {
	started: Promise<void>;
	reach(): void;
	wait(): Promise<void>;
	open(): void;
}

async function startFauxOpik(): Promise<FauxOpikFixture> {
	const state: FauxState = { dataset: null, versions: [], items: [] };
	const requests: FauxRequest[] = [];
	let baseUrl = "";
	const server = createServer((incoming, response) => {
		void readRequest(incoming)
			.then((request) => {
				requests.push(request);
				return handleRequest(state, request, response, baseUrl);
			})
			.catch(() => {
				if (!response.headersSent) response.writeHead(500).end();
				else response.destroy();
			});
	});
	await new Promise<void>((resolveListen, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolveListen);
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Faux Opik did not bind a TCP port");
	baseUrl = `http://127.0.0.1:${address.port}`;
	return {
		target: { url: baseUrl, workspace: "publication-test" },
		requests,
		state,
		async close() {
			server.closeAllConnections();
			await new Promise<void>((resolveClose, reject) => {
				server.close((error) => (error ? reject(error) : resolveClose()));
			});
		},
	};
}

async function readRequest(request: IncomingMessage): Promise<FauxRequest> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(Buffer.from(chunk));
	const raw = Buffer.concat(chunks).toString("utf8");
	return {
		method: request.method ?? "",
		path: request.url ?? "/",
		body: raw.length === 0 ? undefined : (JSON.parse(raw) as unknown),
	};
}

function handleRequest(state: FauxState, request: FauxRequest, response: ServerResponse, baseUrl: string): void {
	const url = new URL(request.path, baseUrl);
	const path = url.pathname;
	if (request.method === "POST" && path === "/api/v1/private/projects/retrieve") {
		if (isRecord(request.body) && request.body.name === project.name) sendJson(response, 200, project);
		else sendJson(response, 404, {});
		return;
	}
	if (request.method === "GET" && path === `/api/v1/private/projects/${project.id}`) {
		sendJson(response, 200, project);
		return;
	}
	const datasetPath = /^\/api\/v1\/private\/datasets\/([^/]+)$/.exec(path);
	if (request.method === "GET" && datasetPath) {
		if (state.dataset && datasetPath[1] === state.dataset.id) sendJson(response, 200, state.dataset);
		else sendJson(response, 404, {});
		return;
	}
	if (request.method === "POST" && path === "/api/v1/private/datasets") {
		if (!isRecord(request.body)) throw new Error("Expected dataset create body");
		state.dataset = {
			id: request.body.id,
			name: request.body.name,
			project_id: request.body.project_id,
			description: request.body.description,
		};
		response
			.writeHead(201, {
				location: `${baseUrl}/api/v1/private/datasets/${String(state.dataset.id)}`,
			})
			.end();
		return;
	}
	if (request.method === "GET" && /^\/api\/v1\/private\/datasets\/[^/]+\/versions$/.test(path)) {
		sendJson(response, 200, page(state.versions, Number(url.searchParams.get("page")), 100));
		return;
	}
	const versionPath = /^\/api\/v1\/private\/datasets\/[^/]+\/versions\/hash\/([^/]+)$/.exec(path);
	if (request.method === "GET" && versionPath) {
		const hash = decodeURIComponent(versionPath[1] ?? "");
		const version = state.versions.find((item) => item.version_hash === hash);
		if (version) sendJson(response, 200, version);
		else sendJson(response, 404, {});
		return;
	}
	if (request.method === "PUT" && path === "/api/v1/private/datasets/items") {
		const body = request.body;
		if (!isRecord(body) || !Array.isArray(body.items)) throw new Error("Expected dataset items body");
		const datasetId = body.dataset_id;
		state.items = body.items.filter(isRecord).map((item) => ({
			id: item.id,
			dataset_id: datasetId,
			source: item.source,
			data: item.data,
			trace_id: item.trace_id,
			span_id: item.span_id,
		}));
		state.versions = [
			{
				id: versionId,
				dataset_id: state.dataset?.id,
				version_hash: versionHash,
				version_name: "first",
				items_total: state.items.length,
			},
		];
		response.writeHead(204).end();
		return;
	}
	const itemsPath = /^\/api\/v1\/private\/datasets\/[^/]+\/items$/.exec(path);
	if (request.method === "GET" && itemsPath) {
		const pageNumber = Number(url.searchParams.get("page"));
		const size = Number(url.searchParams.get("size"));
		const start = Math.max(0, (pageNumber - 1) * size);
		const rows = state.items.slice(start, start + size);
		sendJson(response, 200, {
			content: rows,
			page: pageNumber,
			size: rows.length,
			total: state.items.length,
			columns: [],
			sortable_by: [],
		});
		return;
	}
	response.writeHead(404).end();
}

function page(content: Record<string, unknown>[], pageNumber: number, size: number): Record<string, unknown> {
	const start = Math.max(0, (pageNumber - 1) * size);
	const rows = content.slice(start, start + size);
	return { content: rows, page: pageNumber, size, total: content.length, columns: [], sortable_by: [] };
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
	response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function createTemporaryAgentDirectory(): Promise<TemporaryAgentDirectory> {
	const agentDir = await mkdtemp(join(tmpdir(), temporaryPrefix));
	return {
		agentDir,
		async dispose() {
			const absolute = resolve(agentDir);
			if (dirname(absolute) !== resolve(tmpdir()) || !basename(absolute).startsWith(temporaryPrefix))
				throw new Error("Refusing to remove a directory outside this test's mkdtemp path");
			await rm(absolute, { recursive: true, force: true });
		},
	};
}

async function createTaskSet(agentDir: string, name = "private manual name") {
	return new EvaluationTaskSetStore(agentDir).create({
		schemaVersion: 1,
		name,
		samples: [
			{ sampleId: "sample-a", input: "first question", expectedOutput: "first answer" },
			{ sampleId: "sample-b", input: "second question", expectedOutput: "second answer" },
		],
	});
}

function expectedConsentId(
	target: EvaluationTarget,
	projectName: string,
	taskSetId: string,
	contentHash: string,
): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				"personal-agent:opik:evaluation-publication-consent",
				1,
				target.url,
				target.workspace,
				projectName,
				taskSetId,
				contentHash,
			]),
			"utf8",
		)
		.digest("hex");
}

function publicationDirectory(agentDir: string): string {
	return join(agentDir, "platforms", "opik", "evaluations", "publications");
}

function writeClaimDirectory(agentDir: string): string {
	return join(agentDir, "platforms", "opik", "evaluations", "write-claims");
}

function isNodeError(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}

async function filesIn(directory: string): Promise<string[]> {
	try {
		return (await readdir(directory)).sort();
	} catch (error) {
		if (isNodeError(error, "ENOENT")) return [];
		throw error;
	}
}

async function fileContents(directory: string): Promise<Map<string, string>> {
	const names = await filesIn(directory);
	const entries = await Promise.all(
		names.map(async (name) => [name, await readFile(join(directory, name), "utf8")] as const),
	);
	return new Map(entries);
}

function mutationRequests(fixture: FauxOpikFixture): FauxRequest[] {
	return fixture.requests.filter(
		(request) =>
			(request.method === "POST" && request.path === "/api/v1/private/datasets") ||
			(request.method === "PUT" && request.path === "/api/v1/private/datasets/items"),
	);
}

async function assertServiceErrorStatus(operation: Promise<unknown>, status: 400 | 404 | 409): Promise<void> {
	await assert.rejects(
		operation,
		(error: unknown) => error instanceof EvaluationPublicationServiceError && error.status === status,
	);
}

async function assertCorruptTaskSet(operation: Promise<unknown>): Promise<void> {
	await assert.rejects(
		operation,
		(error: unknown) => error instanceof Error && error.message === "Evaluation task set is invalid or corrupted",
	);
}

function createReadGate(): ReadGate {
	const reached = Promise.withResolvers<void>();
	const opened = Promise.withResolvers<void>();
	return {
		started: reached.promise,
		reach: () => reached.resolve(),
		wait: () => opened.promise,
		open: () => opened.resolve(),
	};
}

async function assertAbortError(operation: Promise<unknown>): Promise<void> {
	await assert.rejects(operation, (error: unknown) => error instanceof Error && error.name === "AbortError");
}

test("preview derives stable consent from the fixed target and immutable task-set content", async () => {
	const temporary = await createTemporaryAgentDirectory();
	const fixture = await startFauxOpik();
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		const service = new EvaluationPublicationService(temporary.agentDir, fixture.target, project.name);
		const first = await service.preview(taskSet.taskSetId);
		assert.equal(
			first.consentId,
			expectedConsentId(fixture.target, project.name, taskSet.taskSetId, taskSet.contentHash),
		);
		assert.deepEqual(first.target, fixture.target);
		assert.equal(first.projectName, project.name);

		first.target.url = "http://127.0.0.1:1";
		first.target.workspace = "changed";
		const second = await service.preview(taskSet.taskSetId);
		const restarted = await new EvaluationPublicationService(
			temporary.agentDir,
			fixture.target,
			project.name,
		).preview(taskSet.taskSetId);
		assert.equal(second.consentId, first.consentId);
		assert.equal(restarted.consentId, first.consentId);
		assert.deepEqual(second.target, fixture.target);
		assert.deepEqual(second.taskSet, taskSet);
		assert.equal(fixture.requests.length, 0);
		assert.deepEqual(await filesIn(join(temporary.agentDir, "platforms", "opik", "evaluations")), ["task-sets"]);
		assert.deepEqual(await filesIn(publicationDirectory(temporary.agentDir)), []);
		assert.deepEqual(await filesIn(writeClaimDirectory(temporary.agentDir)), []);
	} finally {
		await fixture.close();
		await temporary.dispose();
	}
});

test("the constructor follows the publisher's untrimmed project-name bounds", () => {
	const target = { url: "http://127.0.0.1:43123", workspace: "publication-test" };
	assert.throws(
		() => new EvaluationPublicationService("unused", target, ""),
		/Evaluation publication project name is invalid/,
	);
	assert.throws(
		() => new EvaluationPublicationService("unused", target, "x".repeat(151)),
		/Evaluation publication project name is invalid/,
	);
	assert.doesNotThrow(() => new EvaluationPublicationService("unused", target, " ".repeat(150)));
});

test("a confirmation is bound to URL, workspace, project, and task-set identity", async () => {
	const temporary = await createTemporaryAgentDirectory();
	const originalFixture = await startFauxOpik();
	const otherFixture = await startFauxOpik();
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		const originalPreview = await new EvaluationPublicationService(
			temporary.agentDir,
			originalFixture.target,
			project.name,
		).preview(taskSet.taskSetId);
		const changedTargets = [
			{ target: otherFixture.target, projectName: project.name },
			{ target: { ...originalFixture.target, workspace: "other-workspace" }, projectName: project.name },
			{ target: originalFixture.target, projectName: "different-project" },
		];
		for (const changed of changedTargets) {
			const service = new EvaluationPublicationService(temporary.agentDir, changed.target, changed.projectName);
			await assertServiceErrorStatus(
				service.publish(
					{ taskSetId: taskSet.taskSetId, consentId: originalPreview.consentId },
					new AbortController().signal,
				),
				409,
			);
		}
		assert.equal(originalFixture.requests.length, 0);
		assert.equal(otherFixture.requests.length, 0);
		assert.deepEqual(await filesIn(publicationDirectory(temporary.agentDir)), []);

		const freshService = new EvaluationPublicationService(temporary.agentDir, otherFixture.target, project.name);
		const freshPreview = await freshService.preview(taskSet.taskSetId);
		assert.notEqual(freshPreview.consentId, originalPreview.consentId);
		const published = await freshService.publish(
			{ taskSetId: taskSet.taskSetId, consentId: freshPreview.consentId },
			new AbortController().signal,
		);
		assert.equal(published.kind, "published");
		assert.equal(mutationRequests(otherFixture).length, 2);
	} finally {
		await Promise.all([originalFixture.close(), otherFixture.close()]);
		await temporary.dispose();
	}
});

test("all public methods validate task-set IDs and preserve missing-task-set 404s", async () => {
	const temporary = await createTemporaryAgentDirectory();
	const fixture = await startFauxOpik();
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		const service = new EvaluationPublicationService(temporary.agentDir, fixture.target, project.name);
		const invalidId = "A".repeat(64);
		await assertServiceErrorStatus(service.preview(invalidId), 400);
		await assertServiceErrorStatus(
			service.publish({ taskSetId: invalidId, consentId: "0".repeat(64) }, new AbortController().signal),
			400,
		);
		await assertServiceErrorStatus(service.reconcile(invalidId, new AbortController().signal), 400);
		await assertServiceErrorStatus(
			service.publish({ taskSetId: taskSet.taskSetId, consentId: "invalid-consent" }, new AbortController().signal),
			400,
		);

		const missingId = "f".repeat(64) === taskSet.taskSetId ? "e".repeat(64) : "f".repeat(64);
		await assertServiceErrorStatus(service.preview(missingId), 404);
		await assertServiceErrorStatus(
			service.publish({ taskSetId: missingId, consentId: "0".repeat(64) }, new AbortController().signal),
			404,
		);
		await assertServiceErrorStatus(service.reconcile(missingId, new AbortController().signal), 404);
		assert.equal(fixture.requests.length, 0);
		assert.deepEqual(await filesIn(publicationDirectory(temporary.agentDir)), []);
	} finally {
		await fixture.close();
		await temporary.dispose();
	}
});

test("a corrupted task-set file keeps the store error without starting publication", async () => {
	const temporary = await createTemporaryAgentDirectory();
	const fixture = await startFauxOpik();
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		const path = join(
			temporary.agentDir,
			"platforms",
			"opik",
			"evaluations",
			"task-sets",
			`${taskSet.taskSetId}.json`,
		);
		await writeFile(path, "{}", { mode: 0o600 });
		const service = new EvaluationPublicationService(temporary.agentDir, fixture.target, project.name);
		await assertCorruptTaskSet(service.preview(taskSet.taskSetId));
		await assertCorruptTaskSet(
			service.publish({ taskSetId: taskSet.taskSetId, consentId: "0".repeat(64) }, new AbortController().signal),
		);
		await assertCorruptTaskSet(service.reconcile(taskSet.taskSetId, new AbortController().signal));
		assert.equal(fixture.requests.length, 0);
		assert.deepEqual(await filesIn(publicationDirectory(temporary.agentDir)), []);
	} finally {
		await fixture.close();
		await temporary.dispose();
	}
});

test("a consent for one task set cannot authorize another task set", async () => {
	const temporary = await createTemporaryAgentDirectory();
	const fixture = await startFauxOpik();
	try {
		const firstTaskSet = await createTaskSet(temporary.agentDir, "first task set");
		const secondTaskSet = await createTaskSet(temporary.agentDir, "second task set");
		const service = new EvaluationPublicationService(temporary.agentDir, fixture.target, project.name);
		const preview = await service.preview(firstTaskSet.taskSetId);
		await assertServiceErrorStatus(
			service.publish(
				{ taskSetId: secondTaskSet.taskSetId, consentId: preview.consentId },
				new AbortController().signal,
			),
			409,
		);
		assert.equal(fixture.requests.length, 0);
		assert.deepEqual(await filesIn(publicationDirectory(temporary.agentDir)), []);
	} finally {
		await fixture.close();
		await temporary.dispose();
	}
});

test("a valid confirmation publishes once and repeats through its verified receipt", async () => {
	const temporary = await createTemporaryAgentDirectory();
	const fixture = await startFauxOpik();
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		const service = new EvaluationPublicationService(temporary.agentDir, fixture.target, project.name);
		const preview = await service.preview(taskSet.taskSetId);
		const confirmation = { taskSetId: taskSet.taskSetId, consentId: preview.consentId };
		const first = await service.publish(confirmation, new AbortController().signal);
		assert.equal(first.kind, "published");
		if (first.kind !== "published") throw new Error("Expected a completed publication");
		assert.equal(first.receipt.taskSetId, taskSet.taskSetId);
		assert.deepEqual(
			await new EvaluationTaskSetPublicationStore(temporary.agentDir).readReceipt(taskSet),
			first.receipt,
		);
		assert.equal(mutationRequests(fixture).length, 2);

		const requestCount = fixture.requests.length;
		const claims = await fileContents(writeClaimDirectory(temporary.agentDir));
		const repeated = await service.publish(confirmation, new AbortController().signal);
		assert.deepEqual(repeated, first);
		assert.equal(fixture.requests.length, requestCount);
		assert.deepEqual(await fileContents(writeClaimDirectory(temporary.agentDir)), claims);
	} finally {
		await fixture.close();
		await temporary.dispose();
	}
});

test("reconcile stays separate from publishing and rejects a changed existing binding locally", async () => {
	const temporary = await createTemporaryAgentDirectory();
	const fixture = await startFauxOpik();
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		const original = new EvaluationPublicationService(temporary.agentDir, fixture.target, project.name);
		assert.deepEqual(await original.reconcile(taskSet.taskSetId, new AbortController().signal), {
			kind: "awaiting_explicit_publish",
			stage: "dataset",
		});
		assert.equal(mutationRequests(fixture).length, 0);
		const intentPath = join(publicationDirectory(temporary.agentDir), `${taskSet.taskSetId}.intent.json`);
		const originalIntent = await readFile(intentPath, "utf8");
		const requestsBeforeChangedTarget = fixture.requests.length;

		const changed = new EvaluationPublicationService(
			temporary.agentDir,
			{ ...fixture.target, workspace: "other-workspace" },
			project.name,
		);
		const preview = await changed.preview(taskSet.taskSetId);
		const confirmation = { taskSetId: taskSet.taskSetId, consentId: preview.consentId };
		await assert.rejects(
			changed.reconcile(taskSet.taskSetId, new AbortController().signal),
			(error: unknown) => error instanceof Error && !(error instanceof EvaluationPublicationServiceError),
		);
		await assert.rejects(
			changed.publish(confirmation, new AbortController().signal),
			(error: unknown) => error instanceof Error && !(error instanceof EvaluationPublicationServiceError),
		);
		assert.equal(fixture.requests.length, requestsBeforeChangedTarget);
		assert.equal(mutationRequests(fixture).length, 0);
		assert.equal(await readFile(intentPath, "utf8"), originalIntent);
	} finally {
		await fixture.close();
		await temporary.dispose();
	}
});

test("publish and reconcile stop after task-set reads when their signals are aborted", async () => {
	const temporary = await createTemporaryAgentDirectory();
	const fixture = await startFauxOpik();
	const originalRead = EvaluationTaskSetStore.prototype.read;
	let nextGate: ReadGate | null = null;
	const gates: ReadGate[] = [];
	const operations: Promise<unknown>[] = [];
	EvaluationTaskSetStore.prototype.read = async function (taskSetId) {
		const taskSet = await originalRead.call(this, taskSetId);
		const gate = nextGate;
		if (gate) {
			nextGate = null;
			gate.reach();
			await gate.wait();
		}
		return taskSet;
	};
	try {
		const taskSet = await createTaskSet(temporary.agentDir);
		const service = new EvaluationPublicationService(temporary.agentDir, fixture.target, project.name);
		const preview = await service.preview(taskSet.taskSetId);
		const preCancelled = new AbortController();
		preCancelled.abort();
		await assertAbortError(
			service.publish({ taskSetId: taskSet.taskSetId, consentId: preview.consentId }, preCancelled.signal),
		);

		const publishGate = createReadGate();
		gates.push(publishGate);
		nextGate = publishGate;
		const publishController = new AbortController();
		const pendingPublish = service.publish(
			{ taskSetId: taskSet.taskSetId, consentId: preview.consentId },
			publishController.signal,
		);
		operations.push(pendingPublish);
		await publishGate.started;
		publishController.abort();
		publishGate.open();
		await assertAbortError(pendingPublish);

		const reconcileGate = createReadGate();
		gates.push(reconcileGate);
		nextGate = reconcileGate;
		const reconcileController = new AbortController();
		const pendingReconcile = service.reconcile(taskSet.taskSetId, reconcileController.signal);
		operations.push(pendingReconcile);
		await reconcileGate.started;
		reconcileController.abort();
		reconcileGate.open();
		await assertAbortError(pendingReconcile);

		assert.equal(fixture.requests.length, 0);
		assert.deepEqual(await filesIn(publicationDirectory(temporary.agentDir)), []);
	} finally {
		nextGate?.open();
		for (const gate of gates) gate.open();
		await Promise.allSettled(operations);
		EvaluationTaskSetStore.prototype.read = originalRead;
		await fixture.close();
		await temporary.dispose();
	}
});
