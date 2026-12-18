import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EvaluationExperimentPreparer } from "../src/evaluation/experiment-preparation.ts";
import { EvaluationRemoteRunStore } from "../src/evaluation/remote-run-store.ts";
import { type EvaluationRunLease, EvaluationRunStore } from "../src/evaluation/run-store.ts";
import { EvaluationSnapshotStore } from "../src/evaluation/snapshot-store.ts";
import type {
	EvaluationDatasetSnapshot,
	EvaluationDatasetSnapshotDraft,
	EvaluationRunRecord,
	EvaluationRunState,
	EvaluationTarget,
} from "../src/evaluation/types.ts";
import { EvaluationWriteClaimStore, type EvaluationWriteDescriptor } from "../src/evaluation/write-claims.ts";

const datasetId = uuidV7("dataset");
const projectId = uuidV7("project");
const versionId = uuidV7("version");
const versionHash = "fixed-version-hash";
const datasetName = "Selected evaluation dataset";
const projectName = "Selected dataset project";

interface FauxRequest {
	method: string;
	path: string;
	body: unknown;
	workspace: string | undefined;
	authorization: string | undefined;
}

interface FauxState {
	dataset: Record<string, unknown>;
	project: Record<string, unknown>;
	version: Record<string, unknown>;
	items: Record<string, unknown>[];
	experiment: Record<string, unknown> | null;
	experimentCreateBody: unknown;
	experimentPostMode: "normal" | "saved_disconnect" | "unsaved_disconnect" | "saved_stall" | "stall_readback";
	experimentReadMode: "normal" | "stall";
	versioningEnabled: boolean;
}

interface FauxOpikFixture {
	target: EvaluationTarget;
	requests: FauxRequest[];
	state: FauxState;
	postSaved: Promise<void>;
	close(): Promise<void>;
}

interface PreparedRun {
	agentDir: string;
	run: EvaluationRunRecord;
	snapshot: EvaluationDatasetSnapshot;
	lease: EvaluationRunLease;
	runStore: EvaluationRunStore;
	snapshotStore: EvaluationSnapshotStore;
	preparer: EvaluationExperimentPreparer;
	dispose(): Promise<void>;
}

function uuidV7(label: string): string {
	const suffix = createHash("sha256").update(label).digest("hex").slice(0, 12);
	return `00000000-0000-7000-8000-${suffix}`;
}

function uuidV4(label: string): string {
	const suffix = createHash("sha256").update(label).digest("hex").slice(0, 12);
	return `10000000-0000-4000-8000-${suffix}`;
}

function makeDraft(target: EvaluationTarget, itemCount = 2): EvaluationDatasetSnapshotDraft {
	const itemIds = Array.from({ length: itemCount }, (_, index) => uuidV7(`dataset-item-${index}`));
	return {
		schemaVersion: 1,
		target,
		datasetId,
		datasetName,
		projectId,
		projectName,
		versionId,
		versionHash,
		itemsTotal: itemCount,
		itemIds,
		items: itemIds.map((id, index) => ({
			id,
			data: { input: `private input ${index}`, expected_output: `private gold ${index}` },
			validation: {
				kind: "valid",
				input: `private input ${index}`,
				expectedOutput: `private gold ${index}`,
			},
		})),
	};
}

function version(itemsTotal: number, versionIdValue = versionId, hash = versionHash): Record<string, unknown> {
	return {
		id: versionIdValue,
		dataset_id: datasetId,
		version_hash: hash,
		version_name: "selected",
		items_total: itemsTotal,
	};
}

function itemsFromDraft(draft: EvaluationDatasetSnapshotDraft): Record<string, unknown>[] {
	return draft.items.map((entry) => ({
		id: entry.id,
		dataset_id: draft.datasetId,
		source: "sdk",
		data: entry.data,
	}));
}

async function startFauxOpik(): Promise<FauxOpikFixture> {
	const state: FauxState = {
		dataset: { id: datasetId, name: datasetName, project_id: projectId },
		project: { id: projectId, name: projectName },
		version: version(2),
		items: itemsFromDraft(makeDraft({ url: "http://127.0.0.1", workspace: "fixture" })),
		experiment: null,
		experimentCreateBody: null,
		experimentPostMode: "normal",
		experimentReadMode: "normal",
		versioningEnabled: true,
	};
	const requests: FauxRequest[] = [];
	const postSaved = Promise.withResolvers<void>();
	let baseUrl = "";
	const server = createServer((incoming, response) => {
		void readRequest(incoming)
			.then(async (request) => {
				requests.push(request);
				await handleRequest(state, request, response, baseUrl, () => postSaved.resolve());
			})
			.catch(() => {
				if (!response.headersSent) response.writeHead(500).end();
			});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address() as AddressInfo;
	baseUrl = `http://127.0.0.1:${address.port}`;
	state.items = itemsFromDraft(makeDraft({ url: baseUrl, workspace: "e1-experiment-test" }));
	return {
		target: { url: baseUrl, workspace: "e1-experiment-test" },
		requests,
		state,
		postSaved: postSaved.promise,
		async close() {
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()));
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
		workspace:
			typeof request.headers["comet-workspace"] === "string" ? request.headers["comet-workspace"] : undefined,
		authorization: request.headers.authorization,
	};
}

async function handleRequest(
	state: FauxState,
	request: FauxRequest,
	response: ServerResponse,
	baseUrl: string,
	onPostSaved: () => void,
): Promise<void> {
	const url = new URL(request.path, baseUrl);
	const path = url.pathname;
	if (request.method === "GET" && path === `/api/v1/private/datasets/${datasetId}`) {
		sendJson(response, 200, state.dataset);
		return;
	}
	if (request.method === "GET" && path === `/api/v1/private/projects/${projectId}`) {
		sendJson(response, 200, state.project);
		return;
	}
	if (request.method === "GET" && path === `/api/v1/private/datasets/${datasetId}/versions`) {
		if (!state.versioningEnabled) {
			sendJson(response, 403, { message: "dataset versioning disabled" });
			return;
		}
		const page = Number(url.searchParams.get("page"));
		sendJson(response, 200, { content: page === 1 ? [state.version] : [], page, size: 100, total: 1 });
		return;
	}
	const hashPath = /^\/api\/v1\/private\/datasets\/([^/]+)\/versions\/hash\/([^/]+)$/.exec(path);
	if (request.method === "GET" && hashPath) {
		if (!state.versioningEnabled) {
			sendJson(response, 403, { message: "dataset versioning disabled" });
			return;
		}
		if (decodeURIComponent(hashPath[2] ?? "") !== state.version.version_hash) sendJson(response, 404, {});
		else sendJson(response, 200, state.version);
		return;
	}
	const itemsPath = /^\/api\/v1\/private\/datasets\/([^/]+)\/items$/.exec(path);
	if (request.method === "GET" && itemsPath) {
		const page = Number(url.searchParams.get("page"));
		const size = Number(url.searchParams.get("size"));
		const content = state.items.slice((page - 1) * size, page * size);
		sendJson(response, 200, {
			content,
			page,
			size: content.length,
			total: state.version.items_total,
			columns: [],
			sortable_by: [],
		});
		return;
	}
	const experimentPath = /^\/api\/v1\/private\/experiments\/([^/]+)$/.exec(path);
	if (request.method === "GET" && experimentPath) {
		if (!state.experiment) {
			sendJson(response, 404, {});
			return;
		}
		if (state.experimentReadMode === "stall") {
			response.writeHead(200, { "content-type": "application/json" });
			response.write(JSON.stringify(state.experiment).slice(0, 64));
			response.flushHeaders();
			return;
		}
		sendJson(response, 200, { ...state.experiment, items_count: 2, extra_service_field: "ignored" });
		return;
	}
	if (request.method === "POST" && path === "/api/v1/private/experiments") {
		state.experimentCreateBody = request.body;
		if (state.experimentPostMode === "unsaved_disconnect") {
			response.destroy();
			return;
		}
		if (!isRecord(request.body)) throw new Error("Expected experiment create DTO");
		state.experiment = experimentFromBody(request.body);
		onPostSaved();
		if (state.experimentPostMode === "saved_disconnect") {
			response.destroy();
			return;
		}
		const location = `${baseUrl}/api/v1/private/experiments/${String(request.body.id)}`;
		if (state.experimentPostMode === "saved_stall") {
			response.writeHead(201, { location });
			response.write("{");
			response.flushHeaders();
			return;
		}
		if (state.experimentPostMode === "stall_readback") state.experimentReadMode = "stall";
		response.writeHead(201, { location }).end();
		return;
	}
	response.writeHead(404).end();
}

function experimentFromBody(body: Record<string, unknown>): Record<string, unknown> {
	return {
		id: body.id,
		name: body.name,
		dataset_id: datasetId,
		dataset_name: body.dataset_name,
		project_id: body.project_id,
		dataset_version_id: body.dataset_version_id,
		status: body.status,
		metadata: body.metadata,
	};
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
	response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function temporaryAgentDir(): Promise<string> {
	return mkdtemp(join(tmpdir(), "evaluation-experiment-preparation-"));
}

async function setupRun(
	fixture: FauxOpikFixture,
	options: {
		itemCount?: number;
		runId?: string;
		deadlineAt?: string;
		runState?: EvaluationRunState;
		draft?: EvaluationDatasetSnapshotDraft;
	} = {},
): Promise<PreparedRun> {
	const agentDir = await temporaryAgentDir();
	const snapshotStore = new EvaluationSnapshotStore(join(agentDir, "snapshots"));
	const snapshot = await snapshotStore.publish(options.draft ?? makeDraft(fixture.target, options.itemCount ?? 2));
	const runId = options.runId ?? uuidV4("run");
	const createdAt = new Date(Date.now() - 60_000).toISOString();
	const pending: EvaluationRunRecord = {
		schemaVersion: 1,
		runId,
		snapshotId: snapshot.snapshotId,
		contentHash: snapshot.contentHash,
		target: snapshot.target,
		datasetId: snapshot.datasetId,
		datasetName: snapshot.datasetName,
		projectId: snapshot.projectId,
		projectName: snapshot.projectName,
		versionId: snapshot.versionId,
		versionHash: snapshot.versionHash,
		runner: { kind: "pi-sdk-faux", version: 1 },
		evaluator: { kind: "exact_match", version: 1 },
		createdAt,
		deadlineAt: null,
		state: { kind: "pending" },
		items: snapshot.itemIds.map((sampleId) => ({ sampleId, state: { kind: "pending" } })),
	};
	const runStore = new EvaluationRunStore(agentDir);
	await runStore.create(pending);
	const lease = await runStore.acquireLease(runId);
	const run: EvaluationRunRecord = {
		...pending,
		deadlineAt: options.deadlineAt ?? new Date(Date.now() + 10 * 60_000).toISOString(),
		state: options.runState ?? { kind: "running" },
	};
	await runStore.update(run, lease);
	const preparer = new EvaluationExperimentPreparer(agentDir, runStore, snapshotStore);
	return {
		agentDir,
		run,
		snapshot,
		lease,
		runStore,
		snapshotStore,
		preparer,
		async dispose() {
			await lease.release();
			await rm(agentDir, { recursive: true, force: true });
		},
	};
}

function inputFor(prepared: PreparedRun, fixture: FauxOpikFixture, signal = new AbortController().signal) {
	return { runId: prepared.run.runId, lease: prepared.lease, target: fixture.target, signal };
}

function metadataForIntent(intent: {
	runId: string;
	snapshotId: string;
	snapshotContentHash: string;
	versionHash: string;
	runner: { kind: string; version: number };
	evaluator: { kind: string; version: number };
}): Record<string, unknown> {
	return {
		personal_agent: {
			kind: "evaluation_experiment",
			schema_version: 1,
			run_id: intent.runId,
			snapshot_id: intent.snapshotId,
			snapshot_content_hash: intent.snapshotContentHash,
			dataset_version_hash: intent.versionHash,
			runner_kind: intent.runner.kind,
			runner_version: intent.runner.version,
			evaluator_kind: intent.evaluator.kind,
			evaluator_version: intent.evaluator.version,
		},
	};
}

async function createLocalIntent(prepared: PreparedRun, target: EvaluationTarget) {
	return new EvaluationRemoteRunStore(prepared.agentDir).createIntent(prepared.run, prepared.snapshot, target);
}

function experimentReadRequests(fixture: FauxOpikFixture): FauxRequest[] {
	return fixture.requests.filter(
		(request) => request.method === "GET" && /^\/api\/v1\/private\/experiments\/[^/]+$/.test(request.path),
	);
}

function experimentCreateRequests(fixture: FauxOpikFixture): FauxRequest[] {
	return fixture.requests.filter(
		(request) => request.method === "POST" && request.path === "/api/v1/private/experiments",
	);
}

function otherMutationRequests(fixture: FauxOpikFixture): FauxRequest[] {
	return fixture.requests.filter(
		(request) =>
			request.method === "PUT" ||
			request.method === "PATCH" ||
			(request.method === "POST" && request.path !== "/api/v1/private/experiments"),
	);
}

async function filesIn(directory: string): Promise<string[]> {
	try {
		return await readdir(directory);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
		throw error;
	}
}

async function writeClaimFiles(prepared: PreparedRun): Promise<string[]> {
	return filesIn(join(prepared.agentDir, "platforms", "opik", "evaluations", "write-claims"));
}

async function seedConflictingExperimentClaim(
	prepared: PreparedRun,
	target: EvaluationTarget,
	label: string,
	state: { kind: "claimed" } | { kind: "confirmed" },
): Promise<void> {
	const descriptor: EvaluationWriteDescriptor = {
		schemaVersion: 1,
		kind: "experiment_create",
		owner: { kind: "run", runId: prepared.run.runId },
		target: { ...target, workspace: `${target.workspace}-stale` },
		resourceId: uuidV7(`stale-experiment-${label}`),
		payloadHash: createHash("sha256").update(`stale-payload-${label}`).digest("hex"),
	};
	const store = new EvaluationWriteClaimStore(prepared.agentDir);
	await store.claim(descriptor);
	if (state.kind === "confirmed") await store.confirm(descriptor);
}

async function setRemoteExperiment(
	prepared: PreparedRun,
	fixture: FauxOpikFixture,
	status: string,
	change?: (record: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
	const result = await createLocalIntent(prepared, fixture.target);
	const intent = result.intent;
	const record: Record<string, unknown> = {
		id: intent.experimentId,
		name: intent.experimentName,
		dataset_id: intent.datasetId,
		dataset_name: intent.datasetName,
		project_id: intent.projectId,
		dataset_version_id: intent.versionId,
		status,
		metadata: metadataForIntent(intent),
		finished_at: null,
	};
	fixture.state.experiment = change ? change(record) : record;
}

test("prepare rechecks a fixed snapshot, creates one running experiment, and reuses its confirmed ID", async () => {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture);
	try {
		const first = await prepared.preparer.prepare(inputFor(prepared, fixture));
		assert.equal(first.kind, "prepared");
		const intent = await new EvaluationRemoteRunStore(prepared.agentDir).readIntent(
			prepared.run,
			prepared.snapshot,
			fixture.target,
		);
		assert.ok(intent);
		assert.equal(first.experimentId, intent.experimentId);
		assert.equal(experimentCreateRequests(fixture).length, 1);
		assert.equal(experimentReadRequests(fixture).length, 2);
		assert.equal(otherMutationRequests(fixture).length, 0);
		assert.equal(fixture.state.experiment?.status, "running");
		assert.deepEqual(fixture.state.experimentCreateBody, {
			id: intent.experimentId,
			name: intent.experimentName,
			dataset_name: prepared.snapshot.datasetName,
			project_id: prepared.snapshot.projectId,
			dataset_version_id: prepared.snapshot.versionId,
			status: "running",
			metadata: metadataForIntent(intent),
		});
		const serializedBody = JSON.stringify(fixture.state.experimentCreateBody);
		assert.equal(serializedBody.includes("private input"), false);
		assert.equal(serializedBody.includes("private gold"), false);
		assert.equal(serializedBody.includes("agent_executed"), false);
		assert.ok(fixture.requests.every((request) => request.workspace === fixture.target.workspace));
		assert.ok(fixture.requests.every((request) => request.authorization === undefined));

		const second = await prepared.preparer.prepare(inputFor(prepared, fixture));
		assert.equal(second.kind, "prepared");
		assert.equal(second.experimentId, intent.experimentId);
		assert.equal(experimentCreateRequests(fixture).length, 1);
		assert.equal(experimentReadRequests(fixture).length, 3);
		assert.equal(otherMutationRequests(fixture).length, 0);
		const claimFiles = await writeClaimFiles(prepared);
		assert.equal(claimFiles.filter((name) => name.endsWith(".claim.json")).length, 1);
		assert.equal(claimFiles.filter((name) => name.endsWith(".confirmed.json")).length, 1);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("an already existing exact running experiment is claimed and confirmed without a POST", async () => {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture);
	try {
		await setRemoteExperiment(prepared, fixture, "running");
		const result = await prepared.preparer.prepare(inputFor(prepared, fixture));
		assert.equal(result.kind, "prepared");
		assert.equal(experimentCreateRequests(fixture).length, 0);
		assert.equal(experimentReadRequests(fixture).length, 1);
		assert.equal((await writeClaimFiles(prepared)).filter((name) => name.endsWith(".confirmed.json")).length, 1);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("prepare rejects a confirmed claim whose descriptor conflicts with the current experiment", async () => {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture);
	try {
		await setRemoteExperiment(prepared, fixture, "running");
		await seedConflictingExperimentClaim(prepared, fixture.target, "prepare-confirmed", { kind: "confirmed" });
		await assert.rejects(
			prepared.preparer.prepare(inputFor(prepared, fixture)),
			/conflicts with its immutable descriptor/i,
		);
		assert.equal(experimentCreateRequests(fixture).length, 0);
		assert.equal((await writeClaimFiles(prepared)).filter((name) => name.endsWith(".confirmed.json")).length, 1);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("prepare rejects a conflicting claim when the stable experiment is missing", async () => {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture);
	try {
		await createLocalIntent(prepared, fixture.target);
		await seedConflictingExperimentClaim(prepared, fixture.target, "prepare-unknown", { kind: "claimed" });
		await assert.rejects(
			prepared.preparer.prepare(inputFor(prepared, fixture)),
			/conflicts with its immutable descriptor/i,
		);
		assert.equal(experimentCreateRequests(fixture).length, 0);
		assert.equal((await writeClaimFiles(prepared)).filter((name) => name.endsWith(".claim.json")).length, 1);
		assert.equal((await writeClaimFiles(prepared)).filter((name) => name.endsWith(".confirmed.json")).length, 0);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("reconcile rejects a confirmed claim whose descriptor conflicts with the current experiment", async () => {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture);
	try {
		await setRemoteExperiment(prepared, fixture, "running");
		await seedConflictingExperimentClaim(prepared, fixture.target, "reconcile-confirmed", { kind: "confirmed" });
		await assert.rejects(
			prepared.preparer.reconcile(inputFor(prepared, fixture)),
			/conflicts with its immutable descriptor/i,
		);
		assert.equal(experimentCreateRequests(fixture).length, 0);
		assert.equal(otherMutationRequests(fixture).length, 0);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("reconcile rejects a conflicting claim when the stable experiment is missing", async () => {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture);
	try {
		await createLocalIntent(prepared, fixture.target);
		await seedConflictingExperimentClaim(prepared, fixture.target, "reconcile-unknown", { kind: "claimed" });
		await assert.rejects(
			prepared.preparer.reconcile(inputFor(prepared, fixture)),
			/conflicts with its immutable descriptor/i,
		);
		assert.equal(experimentCreateRequests(fixture).length, 0);
		assert.equal(otherMutationRequests(fixture).length, 0);
		assert.equal((await writeClaimFiles(prepared)).filter((name) => name.endsWith(".claim.json")).length, 1);
		assert.equal((await writeClaimFiles(prepared)).filter((name) => name.endsWith(".confirmed.json")).length, 0);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("concurrent prepares share immutable IDs and send at most one experiment POST", async () => {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture);
	try {
		const results = await Promise.all([
			prepared.preparer.prepare(inputFor(prepared, fixture)),
			prepared.preparer.prepare(inputFor(prepared, fixture)),
		]);
		assert.ok(results.every((result) => result.kind === "prepared" || result.kind === "outcome_unknown"));
		assert.equal(experimentCreateRequests(fixture).length <= 1, true);
		const intent = await new EvaluationRemoteRunStore(prepared.agentDir).readIntent(
			prepared.run,
			prepared.snapshot,
			fixture.target,
		);
		assert.ok(intent);
		assert.ok(results.every((result) => result.experimentId === intent.experimentId));
		assert.equal(otherMutationRequests(fixture).length, 0);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("freshness and DTO identity failures stop before the permanent experiment claim", async () => {
	for (const scenario of [
		"same_hash_data_drift",
		"versioning_disabled",
		"partial_items",
		"extra_items",
		"duplicate_items",
		"project_drift",
		"dataset_name_drift",
		"project_name_drift",
		"version_id_drift",
		"version_hash_drift",
	] as const) {
		const fixture = await startFauxOpik();
		const prepared = await setupRun(fixture);
		try {
			if (scenario === "same_hash_data_drift") {
				fixture.state.items[0] = {
					...fixture.state.items[0],
					data: { input: "private input 0", expected_output: "changed gold" },
				};
			}
			if (scenario === "versioning_disabled") fixture.state.versioningEnabled = false;
			if (scenario === "partial_items") fixture.state.items = fixture.state.items.slice(0, 1);
			if (scenario === "extra_items") {
				fixture.state.items.push({
					id: uuidV7("extra-dataset-item"),
					dataset_id: datasetId,
					source: "sdk",
					data: { input: "extra", expected_output: "extra" },
				});
			}
			if (scenario === "duplicate_items") fixture.state.items[1] = fixture.state.items[0]!;
			if (scenario === "project_drift")
				fixture.state.dataset = { ...fixture.state.dataset, project_id: uuidV7("other-project") };
			if (scenario === "dataset_name_drift")
				fixture.state.dataset = { ...fixture.state.dataset, name: "renamed dataset" };
			if (scenario === "project_name_drift")
				fixture.state.project = { ...fixture.state.project, name: "renamed project" };
			if (scenario === "version_id_drift")
				fixture.state.version = { ...fixture.state.version, id: uuidV7("other-version") };
			if (scenario === "version_hash_drift")
				fixture.state.version = { ...fixture.state.version, version_hash: "changed-hash" };
			await assert.rejects(prepared.preparer.prepare(inputFor(prepared, fixture)));
			assert.equal(experimentCreateRequests(fixture).length, 0);
			assert.deepEqual(await writeClaimFiles(prepared), []);
			assert.equal(
				(await filesIn(join(prepared.agentDir, "platforms", "opik", "evaluations", "remote-runs"))).length,
				1,
			);
		} finally {
			await fixture.close();
			await prepared.dispose();
		}
	}

	for (const invalidId of ["project", "version", "dataset_item"] as const) {
		const fixture = await startFauxOpik();
		const base = makeDraft(fixture.target, 1);
		const badId = "00000000-0000-4000-8000-000000000099";
		const draft: EvaluationDatasetSnapshotDraft = {
			...base,
			...(invalidId === "project" ? { projectId: badId } : {}),
			...(invalidId === "version" ? { versionId: badId } : {}),
			...(invalidId === "dataset_item"
				? {
						itemIds: [badId],
						items: [
							{
								id: badId,
								data: { input: "private input 0", expected_output: "private gold 0" },
								validation: { kind: "valid", input: "private input 0", expectedOutput: "private gold 0" },
							},
						],
					}
				: {}),
		};
		const prepared = await setupRun(fixture, { draft });
		try {
			await assert.rejects(prepared.preparer.prepare(inputFor(prepared, fixture)), /UUIDv7/i);
			assert.equal(fixture.requests.length, 0);
			assert.deepEqual(await writeClaimFiles(prepared), []);
		} finally {
			await fixture.close();
			await prepared.dispose();
		}
	}
});

test("lease, target, missing snapshot, non-running state, and expired write deadline fail before HTTP", async () => {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture);
	try {
		const foreignLease: EvaluationRunLease = { runId: prepared.run.runId, release: async () => undefined };
		await assert.rejects(
			prepared.preparer.prepare({ ...inputFor(prepared, fixture), lease: foreignLease }),
			/lease/i,
		);
		const otherStorePreparer = new EvaluationExperimentPreparer(
			prepared.agentDir,
			new EvaluationRunStore(prepared.agentDir),
			prepared.snapshotStore,
		);
		await assert.rejects(otherStorePreparer.prepare(inputFor(prepared, fixture)), /lease|unavailable/i);
		await assert.rejects(
			prepared.preparer.prepare({ ...inputFor(prepared, fixture), runId: uuidV4("missing run") }),
			/lease|unavailable/i,
		);
		await assert.rejects(
			prepared.preparer.prepare({
				...inputFor(prepared, fixture),
				target: { ...fixture.target, workspace: "other" },
			}),
			/binding|target|snapshot/i,
		);
		assert.equal(fixture.requests.length, 0);
		assert.deepEqual(await filesIn(join(prepared.agentDir, "platforms", "opik", "evaluations", "remote-runs")), []);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}

	const missingFixture = await startFauxOpik();
	const missing = await setupRun(missingFixture);
	try {
		await rm(join(missing.agentDir, "snapshots", `${missing.snapshot.snapshotId}.json`));
		await assert.rejects(missing.preparer.prepare(inputFor(missing, missingFixture)), /snapshot/i);
		assert.equal(missingFixture.requests.length, 0);
	} finally {
		await missingFixture.close();
		await missing.dispose();
	}

	for (const runState of [{ kind: "cancelled" }, { kind: "interrupted", reason: "deadline_exceeded" }] as const) {
		const stateFixture = await startFauxOpik();
		const inactive = await setupRun(stateFixture, { runState });
		try {
			await assert.rejects(inactive.preparer.prepare(inputFor(inactive, stateFixture)), /running|active/i);
			assert.equal(stateFixture.requests.length, 0);
		} finally {
			await stateFixture.close();
			await inactive.dispose();
		}
	}

	const expiredFixture = await startFauxOpik();
	const now = Date.now();
	const expired = await setupRun(expiredFixture, {
		deadlineAt: new Date(now - 1000).toISOString(),
	});
	try {
		await assert.rejects(expired.preparer.prepare(inputFor(expired, expiredFixture)), /deadline|expired/i);
		assert.equal(expiredFixture.requests.length, 0);
		assert.deepEqual(await filesIn(join(expired.agentDir, "platforms", "opik", "evaluations", "remote-runs")), []);
	} finally {
		await expiredFixture.close();
		await expired.dispose();
	}
});

test("saved and unsaved lost experiment responses remain one-POST outcomes across reconciliation", async () => {
	for (const scenario of ["saved_disconnect", "unsaved_disconnect"] as const) {
		const fixture = await startFauxOpik();
		fixture.state.experimentPostMode = scenario;
		const prepared = await setupRun(fixture);
		try {
			const first = await prepared.preparer.prepare(inputFor(prepared, fixture));
			assert.equal(first.kind, "outcome_unknown");
			assert.equal(experimentCreateRequests(fixture).length, 1);
			const recoveredPreparer = new EvaluationExperimentPreparer(
				prepared.agentDir,
				prepared.runStore,
				prepared.snapshotStore,
			);
			const reconciled = await recoveredPreparer.reconcile(inputFor(prepared, fixture));
			assert.equal(reconciled.kind, scenario === "saved_disconnect" ? "confirmed" : "outcome_unknown");
			if (reconciled.kind === "confirmed") assert.equal(reconciled.status, "running");
			assert.equal(experimentCreateRequests(fixture).length, 1);
			const retried = await recoveredPreparer.prepare(inputFor(prepared, fixture));
			assert.equal(retried.kind, scenario === "saved_disconnect" ? "prepared" : "outcome_unknown");
			assert.equal(experimentCreateRequests(fixture).length, 1);
		} finally {
			await fixture.close();
			await prepared.dispose();
		}
	}
});

test("reconcile is read-only, distinguishes missing intent and claim, and reports legal terminal statuses", async () => {
	const missingFixture = await startFauxOpik();
	const missing = await setupRun(missingFixture);
	try {
		assert.deepEqual(await missing.preparer.reconcile(inputFor(missing, missingFixture)), {
			kind: "awaiting_explicit_prepare",
		});
		assert.equal(missingFixture.requests.length, 0);
		assert.deepEqual(await filesIn(join(missing.agentDir, "platforms", "opik", "evaluations", "remote-runs")), []);
	} finally {
		await missingFixture.close();
		await missing.dispose();
	}

	const unclaimedFixture = await startFauxOpik();
	const unclaimed = await setupRun(unclaimedFixture);
	try {
		await createLocalIntent(unclaimed, unclaimedFixture.target);
		assert.deepEqual(await unclaimed.preparer.reconcile(inputFor(unclaimed, unclaimedFixture)), {
			kind: "awaiting_explicit_prepare",
		});
		assert.equal(experimentReadRequests(unclaimedFixture).length, 1);
		assert.equal(experimentCreateRequests(unclaimedFixture).length, 0);
		assert.equal(otherMutationRequests(unclaimedFixture).length, 0);
		assert.deepEqual(await writeClaimFiles(unclaimed), []);
	} finally {
		await unclaimedFixture.close();
		await unclaimed.dispose();
	}

	for (const status of ["running", "completed", "cancelled", "failed"] as const) {
		const fixture = await startFauxOpik();
		const expiredDeadline = new Date(Date.now() - 1000).toISOString();
		const prepared = await setupRun(fixture, { deadlineAt: expiredDeadline });
		try {
			await setRemoteExperiment(prepared, fixture, status);
			const result = await prepared.preparer.reconcile(inputFor(prepared, fixture));
			assert.deepEqual(result, {
				kind: "confirmed",
				experimentId: fixture.state.experiment?.id,
				status,
			});
			assert.equal(experimentCreateRequests(fixture).length, 0);
			assert.equal(otherMutationRequests(fixture).length, 0);
			assert.equal(experimentReadRequests(fixture).length, 1);
		} finally {
			await fixture.close();
			await prepared.dispose();
		}
	}
});

test("a confirmed experiment that disappears cannot be recreated", async () => {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture);
	try {
		const created = await prepared.preparer.prepare(inputFor(prepared, fixture));
		assert.equal(created.kind, "prepared");
		fixture.state.experiment = null;
		await assert.rejects(prepared.preparer.reconcile(inputFor(prepared, fixture)), /confirmed|missing/i);
		await assert.rejects(prepared.preparer.prepare(inputFor(prepared, fixture)), /confirmed|missing/i);
		assert.equal(experimentCreateRequests(fixture).length, 1);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("experiment readback rejects wrong identity, metadata, and unknown status", async () => {
	const mutations: Array<(record: Record<string, unknown>) => Record<string, unknown>> = [
		(record) => ({ ...record, id: uuidV7("wrong experiment") }),
		(record) => ({ ...record, name: "wrong name" }),
		(record) => ({ ...record, dataset_id: uuidV7("wrong dataset") }),
		(record) => ({ ...record, dataset_name: "wrong dataset name" }),
		(record) => ({ ...record, dataset_version_id: uuidV7("wrong version") }),
		(record) => ({ ...record, project_id: uuidV7("wrong project") }),
		(record) => ({ ...record, metadata: { personal_agent: { snapshot_content_hash: "f".repeat(64) } } }),
		(record) => ({ ...record, status: "unknown" }),
	];
	for (const mutate of mutations) {
		const fixture = await startFauxOpik();
		const prepared = await setupRun(fixture);
		try {
			await setRemoteExperiment(prepared, fixture, "running", mutate);
			await assert.rejects(
				prepared.preparer.prepare(inputFor(prepared, fixture)),
				/experiment|metadata|status|identity/i,
			);
			assert.equal(experimentCreateRequests(fixture).length, 0);
			assert.deepEqual(await writeClaimFiles(prepared), []);
		} finally {
			await fixture.close();
			await prepared.dispose();
		}
	}

	const terminalFixture = await startFauxOpik();
	const terminal = await setupRun(terminalFixture);
	try {
		await setRemoteExperiment(terminal, terminalFixture, "completed");
		await assert.rejects(terminal.preparer.prepare(inputFor(terminal, terminalFixture)), /running|terminal|status/i);
		assert.equal(experimentCreateRequests(terminalFixture).length, 0);
		assert.deepEqual(await writeClaimFiles(terminal), []);
	} finally {
		await terminalFixture.close();
		await terminal.dispose();
	}
});

test("cancellation before claim stops after the 404 and cancellation before POST keeps one unknown claim", async () => {
	const beforeClaimFixture = await startFauxOpik();
	const beforeClaim = await setupRun(beforeClaimFixture);
	const beforeClaimController = new AbortController();
	const nativeFetch = globalThis.fetch;
	let abortedExperimentGet = false;
	globalThis.fetch = async (input, init) => {
		const response = await nativeFetch(input, init);
		if (
			!abortedExperimentGet &&
			init?.method === "GET" &&
			new URL(String(input)).pathname.startsWith("/api/v1/private/experiments/")
		) {
			abortedExperimentGet = true;
			beforeClaimController.abort();
		}
		return response;
	};
	try {
		await assert.rejects(
			beforeClaim.preparer.prepare(inputFor(beforeClaim, beforeClaimFixture, beforeClaimController.signal)),
			/cancel/i,
		);
		assert.equal(experimentCreateRequests(beforeClaimFixture).length, 0);
		assert.deepEqual(await writeClaimFiles(beforeClaim), []);
	} finally {
		globalThis.fetch = nativeFetch;
		await beforeClaimFixture.close();
		await beforeClaim.dispose();
	}

	const afterClaimFixture = await startFauxOpik();
	const afterClaim = await setupRun(afterClaimFixture);
	const afterClaimController = new AbortController();
	let abortedBeforeWirePost = false;
	globalThis.fetch = async (input, init) => {
		if (
			!abortedBeforeWirePost &&
			init?.method === "POST" &&
			new URL(String(input)).pathname === "/api/v1/private/experiments"
		) {
			abortedBeforeWirePost = true;
			afterClaimController.abort();
		}
		return nativeFetch(input, init);
	};
	try {
		const result = await afterClaim.preparer.prepare(
			inputFor(afterClaim, afterClaimFixture, afterClaimController.signal),
		);
		assert.equal(result.kind, "outcome_unknown");
		assert.equal(abortedBeforeWirePost, true);
		assert.equal(experimentCreateRequests(afterClaimFixture).length, 0);
		const claimFiles = await writeClaimFiles(afterClaim);
		assert.equal(claimFiles.filter((name) => name.endsWith(".claim.json")).length, 1);
		assert.equal(claimFiles.filter((name) => name.endsWith(".confirmed.json")).length, 0);
	} finally {
		globalThis.fetch = nativeFetch;
		await afterClaimFixture.close();
		await afterClaim.dispose();
	}
});

test("cancellation after the final active-run read preserves the first claim for retry", async () => {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture);
	const controller = new AbortController();
	const readOwned = prepared.runStore.readOwned.bind(prepared.runStore);
	let readCount = 0;
	let readsAfterExperiment = 0;
	let abortQueued = false;
	prepared.runStore.readOwned = async (runId, lease) => {
		const run = await readOwned(runId, lease);
		readCount += 1;
		if (experimentReadRequests(fixture).length === 1) {
			readsAfterExperiment += 1;
			if (readsAfterExperiment === 2 && !abortQueued) {
				abortQueued = true;
				queueMicrotask(() => queueMicrotask(() => controller.abort()));
			}
		}
		return run;
	};
	let firstState: "resolved" | "cancelled" | "rejected" = "resolved";
	let firstKind: string | undefined;
	try {
		try {
			firstKind = (await prepared.preparer.prepare(inputFor(prepared, fixture, controller.signal))).kind;
		} catch (error) {
			firstState = error instanceof Error && /cancel|deadline/i.test(error.message) ? "cancelled" : "rejected";
		}
		const claimsBeforeRetry = await writeClaimFiles(prepared);
		const postsBeforeRetry = experimentCreateRequests(fixture).length;
		const readCountBeforeRetry = readCount;
		const readsAfterExperimentBeforeRetry = readsAfterExperiment;
		const retry = await prepared.preparer.prepare(inputFor(prepared, fixture));
		assert.deepEqual(
			{
				firstState,
				firstKind,
				signalAborted: controller.signal.aborted,
				readCount: readCountBeforeRetry,
				readsAfterExperiment: readsAfterExperimentBeforeRetry,
				claimsBeforeRetry,
				postsBeforeRetry,
				retryKind: retry.kind,
				totalPosts: experimentCreateRequests(fixture).length,
			},
			{
				firstState: "cancelled",
				firstKind: undefined,
				signalAborted: true,
				readCount: 4,
				readsAfterExperiment: 2,
				claimsBeforeRetry: [],
				postsBeforeRetry: 0,
				retryKind: "prepared",
				totalPosts: 1,
			},
		);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("abort after Opik saves the experiment keeps the claim and allows only read-only recovery", async () => {
	const fixture = await startFauxOpik();
	fixture.state.experimentPostMode = "saved_stall";
	const prepared = await setupRun(fixture);
	const controller = new AbortController();
	try {
		const preparing = prepared.preparer.prepare(inputFor(prepared, fixture, controller.signal));
		await fixture.postSaved;
		controller.abort();
		const first = await preparing;
		assert.equal(first.kind, "outcome_unknown");
		assert.equal(experimentCreateRequests(fixture).length, 1);
		assert.equal(experimentReadRequests(fixture).length, 1);
		assert.equal((await writeClaimFiles(prepared)).filter((name) => name.endsWith(".confirmed.json")).length, 0);
		fixture.state.experimentPostMode = "normal";
		const recovered = await prepared.preparer.reconcile(inputFor(prepared, fixture));
		assert.equal(recovered.kind, "confirmed");
		assert.equal(experimentCreateRequests(fixture).length, 1);
		assert.equal(otherMutationRequests(fixture).length, 0);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("cancellation during experiment readback leaves the permanent claim unconfirmed", async () => {
	const fixture = await startFauxOpik();
	fixture.state.experimentPostMode = "stall_readback";
	const prepared = await setupRun(fixture);
	const controller = new AbortController();
	const firstBodyChunk = Promise.withResolvers<void>();
	const nativeFetch = globalThis.fetch;
	globalThis.fetch = async (input, init) => {
		const response = await nativeFetch(input, init);
		if (
			init?.method === "GET" &&
			new URL(String(input)).pathname.startsWith("/api/v1/private/experiments/") &&
			response.status === 200
		) {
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
						firstBodyChunk.resolve();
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
		const preparing = prepared.preparer.prepare(inputFor(prepared, fixture, controller.signal));
		await firstBodyChunk.promise;
		controller.abort();
		const result = await preparing;
		assert.equal(result.kind, "outcome_unknown");
		assert.equal(experimentCreateRequests(fixture).length, 1);
		assert.equal((await writeClaimFiles(prepared)).filter((name) => name.endsWith(".confirmed.json")).length, 0);
	} finally {
		globalThis.fetch = nativeFetch;
		await fixture.close();
		await prepared.dispose();
	}
});

test("cancellation while confirmation is pending never returns prepared or confirmed", async () => {
	for (const mode of ["prepare_existing", "prepare_created", "reconcile_existing"] as const) {
		const fixture = await startFauxOpik();
		const prepared = await setupRun(fixture);
		const controller = new AbortController();
		const confirmationStarted = Promise.withResolvers<void>();
		const releaseConfirmation = Promise.withResolvers<void>();
		const originalConfirm = EvaluationWriteClaimStore.prototype.confirm;
		EvaluationWriteClaimStore.prototype.confirm = async function (descriptor) {
			confirmationStarted.resolve();
			await releaseConfirmation.promise;
			return originalConfirm.call(this, descriptor);
		};
		try {
			if (mode !== "prepare_created") await setRemoteExperiment(prepared, fixture, "running");
			const operation =
				mode === "reconcile_existing"
					? prepared.preparer.reconcile(inputFor(prepared, fixture, controller.signal))
					: prepared.preparer.prepare(inputFor(prepared, fixture, controller.signal));
			await confirmationStarted.promise;
			controller.abort();
			releaseConfirmation.resolve();
			await assert.rejects(operation, /cancel|deadline/i);
			assert.equal((await writeClaimFiles(prepared)).filter((name) => name.endsWith(".confirmed.json")).length, 1);
			assert.equal(experimentCreateRequests(fixture).length, mode === "prepare_created" ? 1 : 0);
		} finally {
			releaseConfirmation.resolve();
			EvaluationWriteClaimStore.prototype.confirm = originalConfirm;
			await fixture.close();
			await prepared.dispose();
		}
	}
});
