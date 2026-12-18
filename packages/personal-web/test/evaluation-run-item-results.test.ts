// Verifies durable single-item Opik result publication and read-only reconciliation.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { type EvaluationRemoteRunIntent, EvaluationRemoteRunStore } from "../src/evaluation/remote-run-store.ts";
import { EvaluationRunItemResultPublisher } from "../src/evaluation/run-item-results.ts";
import { type EvaluationRunLease, EvaluationRunStore } from "../src/evaluation/run-store.ts";
import { EvaluationSnapshotStore } from "../src/evaluation/snapshot-store.ts";
import type {
	EvaluationDatasetSnapshot,
	EvaluationDatasetSnapshotDraft,
	EvaluationRunItemState,
	EvaluationRunRecord,
	EvaluationRunState,
	EvaluationTarget,
} from "../src/evaluation/types.ts";
import type { EvaluationWriteDescriptor } from "../src/evaluation/write-claims.ts";

const datasetId = uuidV7("result-dataset");
const projectId = uuidV7("result-project");
const versionId = uuidV7("result-version");
const datasetItemId = uuidV7("result-dataset-item");
const sampleId = datasetItemId;
const startedAt = "2026-12-04T08:00:00.000Z";
const createdBy = "fixture-author";

interface FauxRequest {
	method: string;
	path: string;
	body: unknown;
	workspace: string | undefined;
}

interface FauxState {
	experiment: Record<string, unknown> | null;
	traces: Map<string, Record<string, unknown>>;
	experimentItems: Map<string, Record<string, unknown>>;
	traceMetadataProviders: boolean;
	traceStartTime: string | undefined;
	traceCreatedBy: string;
	traceAuthorAfterScoreWrite: string | undefined;
	scoreWasWritten: boolean;
	scoreAuthor: string;
	tracePostDisposition: MutationDisposition;
	scorePutDisposition: MutationDisposition;
	itemPostDisposition: MutationDisposition;
	traceFeedbackScores: unknown[] | null | undefined;
	traceReadNull: boolean;
	itemReadNull: boolean;
	requestGate: FauxRequestGate | undefined;
}

type MutationDisposition = "normal" | "saved_disconnect" | "unsaved_disconnect" | "accepted_without_save";

interface FauxOpikFixture {
	target: EvaluationTarget;
	requests: FauxRequest[];
	state: FauxState;
	close(): Promise<void>;
}

interface FauxRequestGate {
	method: string;
	path: RegExp;
	arrived: Promise<void>;
	released: Promise<void>;
	completed: Promise<void>;
	markArrived(): void;
	markCompleted(): void;
	open(): void;
}

interface PreparedRun {
	agentDir: string;
	run: EvaluationRunRecord;
	snapshot: EvaluationDatasetSnapshot;
	lease: EvaluationRunLease;
	runStore: EvaluationRunStore;
	snapshotStore: EvaluationSnapshotStore;
	intent: EvaluationRemoteRunIntent | null;
	publisher: EvaluationRunItemResultPublisher;
	dispose(): Promise<void>;
}

interface SetupOptions {
	itemState?: EvaluationRunItemState;
	runState?: EvaluationRunState;
	validation?: "valid" | "invalid_input";
	inputValue?: string;
	withIntent?: boolean;
	withExperiment?: boolean;
	deadlineAt?: string;
}

function uuidV7(label: string): string {
	const suffix = createHash("sha256").update(label).digest("hex").slice(0, 12);
	return `00000000-0000-7000-8000-${suffix}`;
}

function uuidV4(label: string): string {
	const suffix = createHash("sha256").update(label).digest("hex").slice(0, 12);
	return `10000000-0000-4000-8000-${suffix}`;
}

function makeDraft(
	target: EvaluationTarget,
	validation: "valid" | "invalid_input" = "valid",
	inputValue = "question",
): EvaluationDatasetSnapshotDraft {
	const data = validation === "valid" ? { input: inputValue, expected_output: "human gold sentinel" } : { input: 42 };
	return {
		schemaVersion: 1,
		target,
		datasetId,
		datasetName: "Result dataset",
		projectId,
		projectName: "Result project",
		versionId,
		versionHash: "fixed-result-version",
		itemsTotal: 1,
		itemIds: [datasetItemId],
		items: [
			{
				id: datasetItemId,
				data,
				validation:
					validation === "valid"
						? { kind: "valid", input: inputValue, expectedOutput: "human gold sentinel" }
						: { kind: "invalid_input", reason: "input_not_string" },
			},
		],
	};
}

function metadataForIntent(intent: EvaluationRemoteRunIntent): Record<string, unknown> {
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

async function startFauxOpik(): Promise<FauxOpikFixture> {
	const state: FauxState = {
		experiment: null,
		traces: new Map(),
		experimentItems: new Map(),
		traceMetadataProviders: false,
		traceStartTime: undefined,
		traceCreatedBy: createdBy,
		traceAuthorAfterScoreWrite: undefined,
		scoreWasWritten: false,
		scoreAuthor: createdBy,
		tracePostDisposition: "normal",
		scorePutDisposition: "normal",
		itemPostDisposition: "normal",
		traceFeedbackScores: undefined,
		traceReadNull: false,
		itemReadNull: false,
		requestGate: undefined,
	};
	const requests: FauxRequest[] = [];
	let baseUrl = "";
	const server = createServer((incoming, response) => {
		void readRequest(incoming)
			.then(async (request) => {
				requests.push(request);
				const gate = state.requestGate;
				if (gate && gate.method === request.method && gate.path.test(new URL(request.path, baseUrl).pathname)) {
					state.requestGate = undefined;
					gate.markArrived();
					await gate.released;
				}
				handleRequest(state, request, response, baseUrl);
				if (gate && gate.method === request.method && gate.path.test(new URL(request.path, baseUrl).pathname))
					gate.markCompleted();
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
	const target = { url: baseUrl, workspace: "e1-run-item-test" };
	return {
		target,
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

function gateNextRequest(fixture: FauxOpikFixture, method: string, path: RegExp): FauxRequestGate {
	let arrive: () => void = () => undefined;
	let release: () => void = () => undefined;
	let complete: () => void = () => undefined;
	const arrived = new Promise<void>((resolve) => {
		arrive = resolve;
	});
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	const completed = new Promise<void>((resolve) => {
		complete = resolve;
	});
	const gate = {
		method,
		path,
		arrived,
		released,
		completed,
		markArrived: arrive,
		markCompleted: complete,
		open: release,
	};
	fixture.state.requestGate = gate;
	return gate;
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
	};
}

function handleRequest(state: FauxState, request: FauxRequest, response: ServerResponse, baseUrl: string): void {
	const path = new URL(request.path, baseUrl).pathname;
	const experimentMatch = /^\/api\/v1\/private\/experiments\/([^/]+)$/.exec(path);
	if (request.method === "GET" && experimentMatch) {
		if (!state.experiment) sendJson(response, 404, {});
		else sendJson(response, 200, { ...state.experiment, items_count: 1 });
		return;
	}
	const traceMatch = /^\/api\/v1\/private\/traces\/([^/]+)$/.exec(path);
	if (request.method === "GET" && traceMatch) {
		if (state.traceReadNull) {
			sendJson(response, 200, null);
			return;
		}
		const trace = state.traces.get(traceMatch[1] ?? "");
		if (!trace) {
			sendJson(response, 404, {});
			return;
		}
		const result = { ...trace };
		if (state.traceMetadataProviders && isRecord(trace.metadata))
			result.metadata = { ...trace.metadata, providers: ["fixture-derived"] };
		if (state.scoreWasWritten && state.traceAuthorAfterScoreWrite !== undefined)
			result.created_by = state.traceAuthorAfterScoreWrite;
		sendJson(response, 200, result);
		return;
	}
	if (request.method === "POST" && path === "/api/v1/private/traces") {
		if (!isRecord(request.body) || typeof request.body.id !== "string") throw new Error("Invalid trace body");
		if (state.tracePostDisposition === "unsaved_disconnect") {
			response.destroy();
			return;
		}
		if (state.tracePostDisposition === "accepted_without_save") {
			response.writeHead(201, { location: `${baseUrl}/api/v1/private/traces/${request.body.id}` }).end();
			return;
		}
		state.traces.set(request.body.id, {
			id: request.body.id,
			project_id: projectId,
			name: request.body.name,
			start_time: state.traceStartTime ?? request.body.start_time,
			input: request.body.input,
			output: request.body.output,
			metadata: request.body.metadata,
			created_by: state.traceCreatedBy,
			...(state.traceFeedbackScores === undefined ? {} : { feedback_scores: state.traceFeedbackScores }),
		});
		if (state.tracePostDisposition === "saved_disconnect") {
			response.destroy();
			return;
		}
		response.writeHead(201, { location: `${baseUrl}/api/v1/private/traces/${request.body.id}` }).end();
		return;
	}
	const scoreMatch = /^\/api\/v1\/private\/traces\/([^/]+)\/feedback-scores$/.exec(path);
	if (request.method === "PUT" && scoreMatch) {
		const trace = state.traces.get(scoreMatch[1] ?? "");
		if (!trace || !isRecord(request.body)) {
			response.writeHead(404).end();
			return;
		}
		if (state.scorePutDisposition === "unsaved_disconnect") {
			response.destroy();
			return;
		}
		if (state.scorePutDisposition !== "accepted_without_save") {
			const valueByAuthor = {
				[state.scoreAuthor]: {
					value: request.body.value,
					source: request.body.source,
					reason: request.body.reason,
				},
			};
			trace.feedback_scores = [
				{
					name: request.body.name,
					value: request.body.value,
					source: request.body.source,
					reason: request.body.reason,
					created_by: state.scoreAuthor,
					value_by_author: valueByAuthor,
				},
			];
		}
		if (state.scorePutDisposition === "saved_disconnect") {
			state.scoreWasWritten = true;
			response.destroy();
			return;
		}
		state.scoreWasWritten = true;
		if (state.traceAuthorAfterScoreWrite !== undefined) state.traceCreatedBy = state.traceAuthorAfterScoreWrite;
		response.writeHead(204).end();
		return;
	}
	const experimentItemMatch = /^\/api\/v1\/private\/experiments\/items\/([^/]+)$/.exec(path);
	if (request.method === "GET" && experimentItemMatch) {
		if (state.itemReadNull) {
			sendJson(response, 200, null);
			return;
		}
		const item = state.experimentItems.get(experimentItemMatch[1] ?? "");
		if (!item) sendJson(response, 404, {});
		else sendJson(response, 200, item);
		return;
	}
	if (request.method === "POST" && path === "/api/v1/private/experiments/items") {
		if (!isRecord(request.body) || !Array.isArray(request.body.experiment_items))
			throw new Error("Invalid item body");
		const item = request.body.experiment_items[0];
		if (!isRecord(item) || typeof item.id !== "string") throw new Error("Invalid item row");
		if (state.itemPostDisposition === "unsaved_disconnect") {
			response.destroy();
			return;
		}
		if (state.itemPostDisposition !== "accepted_without_save") state.experimentItems.set(item.id, { ...item });
		if (state.itemPostDisposition === "saved_disconnect") {
			response.destroy();
			return;
		}
		response.writeHead(204).end();
		return;
	}
	response.writeHead(404).end();
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
	response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function setupRun(fixture: FauxOpikFixture, options: SetupOptions = {}): Promise<PreparedRun> {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-run-item-"));
	const snapshotStore = new EvaluationSnapshotStore(join(agentDir, "snapshots"));
	const snapshot = await snapshotStore.publish(
		makeDraft(fixture.target, options.validation ?? "valid", options.inputValue),
	);
	const itemState = options.itemState ?? {
		kind: "scored",
		output: "actual prediction",
		score: 1,
		durationMs: 12.5,
		startedAt,
	};
	const createdAt = new Date(Date.now() - 60_000).toISOString();
	const deadlineAt = options.deadlineAt ?? new Date(Date.now() + 600_000).toISOString();
	let run: EvaluationRunRecord = {
		schemaVersion: 1,
		runId: uuidV4("result-run"),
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
		deadlineAt,
		state: { kind: "running" },
		items: [{ sampleId, state: itemState }],
	};
	const runStore = new EvaluationRunStore(agentDir);
	await runStore.create(run);
	const lease = await runStore.acquireLease(run.runId);
	const remoteStore = new EvaluationRemoteRunStore(agentDir);
	let intent: EvaluationRemoteRunIntent | null = null;
	if (options.withIntent !== false) intent = (await remoteStore.createIntent(run, snapshot, fixture.target)).intent;
	if (options.withExperiment !== false && intent) fixture.state.experiment = experimentForIntent(intent);
	if (options.runState && options.runState.kind !== "running") {
		run = { ...run, state: options.runState };
		await runStore.update(run, lease);
	}
	const publisher = new EvaluationRunItemResultPublisher(agentDir, runStore, snapshotStore);
	return {
		agentDir,
		run,
		snapshot,
		lease,
		runStore,
		snapshotStore,
		intent,
		publisher,
		async dispose() {
			await lease.release();
			assert.equal(dirname(agentDir), tmpdir());
			assert.ok(basename(agentDir).startsWith("evaluation-run-item-"));
			await rm(agentDir, { recursive: true, force: true });
		},
	};
}

function experimentForIntent(intent: EvaluationRemoteRunIntent): Record<string, unknown> {
	return {
		id: intent.experimentId,
		name: intent.experimentName,
		dataset_id: intent.datasetId,
		dataset_name: intent.datasetName,
		project_id: intent.projectId,
		dataset_version_id: intent.versionId,
		status: "running",
		metadata: metadataForIntent(intent),
	};
}

function inputFor(prepared: PreparedRun, signal = new AbortController().signal) {
	return { runId: prepared.run.runId, sampleId, lease: prepared.lease, target: prepared.run.target, signal };
}

function requestsFor(fixture: FauxOpikFixture, method: string, path: RegExp): FauxRequest[] {
	return fixture.requests.filter(
		(request) => request.method === method && path.test(new URL(request.path, fixture.target.url).pathname),
	);
}

function abortAfterOwnedReads(
	prepared: PreparedRun,
	fixture: FauxOpikFixture,
	method: string,
	path: RegExp,
	baselineRequests: number,
	readNumber: number,
	controller: AbortController,
): () => number {
	const readOwned = prepared.runStore.readOwned.bind(prepared.runStore);
	let matchingReads = 0;
	prepared.runStore.readOwned = async (runId, lease) => {
		const run = await readOwned(runId, lease);
		if (requestsFor(fixture, method, path).length > baselineRequests) {
			matchingReads += 1;
			if (matchingReads === readNumber) queueMicrotask(() => queueMicrotask(() => controller.abort()));
		}
		return run;
	};
	return () => matchingReads;
}

async function claimFiles(prepared: PreparedRun): Promise<string[]> {
	try {
		return await readdir(join(prepared.agentDir, "platforms", "opik", "evaluations", "write-claims"));
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
		throw error;
	}
}

async function storedDescriptor(
	prepared: PreparedRun,
	kind: EvaluationWriteDescriptor["kind"],
): Promise<{ operationId: string; descriptor: EvaluationWriteDescriptor }> {
	for (const fileName of await claimFiles(prepared)) {
		if (!fileName.endsWith(".claim.json")) continue;
		const stored: unknown = JSON.parse(
			await readFile(join(prepared.agentDir, "platforms", "opik", "evaluations", "write-claims", fileName), "utf8"),
		);
		if (!isRecord(stored) || !isRecord(stored.descriptor) || stored.descriptor.kind !== kind) continue;
		if (typeof stored.operationId !== "string") throw new Error("Test claim has no operation ID");
		return {
			operationId: stored.operationId,
			// The test wrote this store record; the kind tag above selects the asserted operation.
			descriptor: stored.descriptor as EvaluationWriteDescriptor,
		};
	}
	throw new Error(`Test claim for ${kind} was not found`);
}

async function rewriteStoredDescriptor(
	prepared: PreparedRun,
	operationId: string,
	descriptor: EvaluationWriteDescriptor,
	confirmed: boolean,
): Promise<void> {
	const directory = join(prepared.agentDir, "platforms", "opik", "evaluations", "write-claims");
	const claimPath = join(directory, `${operationId}.claim.json`);
	const claim: unknown = JSON.parse(await readFile(claimPath, "utf8"));
	if (!isRecord(claim)) throw new Error("Test claim record is invalid");
	claim.descriptor = descriptor;
	await writeFile(claimPath, JSON.stringify(claim), "utf8");
	const confirmationPath = join(directory, `${operationId}.confirmed.json`);
	if (!confirmed) {
		await rm(confirmationPath);
		return;
	}
	const confirmation: unknown = JSON.parse(await readFile(confirmationPath, "utf8"));
	if (!isRecord(confirmation)) throw new Error("Test confirmation record is invalid");
	confirmation.descriptor = descriptor;
	await writeFile(confirmationPath, JSON.stringify(confirmation), "utf8");
}

async function createIntent(prepared: PreparedRun): Promise<EvaluationRemoteRunIntent> {
	const intent = await new EvaluationRemoteRunStore(prepared.agentDir).readIntent(
		prepared.run,
		prepared.snapshot,
		prepared.run.target,
	);
	assert.ok(intent);
	return intent;
}

function seedTrace(
	prepared: PreparedRun,
	fixture: FauxOpikFixture,
	options: { createdBy?: string; feedbackScores?: unknown; startTime?: string } = {},
): void {
	const intent = prepared.intent;
	assert.ok(intent);
	const remoteItem = intent.items[0];
	const item = prepared.run.items[0];
	const snapshotItem = prepared.snapshot.items[0];
	assert.ok(remoteItem && item && snapshotItem);
	const state = item.state;
	const input =
		snapshotItem.validation.kind === "valid"
			? { dataset_item_id: remoteItem.datasetItemId, input: snapshotItem.validation.input }
			: { dataset_item_id: remoteItem.datasetItemId };
	let startedAtValue: string;
	let output: Record<string, unknown>;
	const personalAgent: Record<string, unknown> = {
		schema_version: 1,
		kind: "evaluation_item_result",
		event_kind: "sample_processing",
		run_id: intent.runId,
		snapshot_id: intent.snapshotId,
		snapshot_content_hash: intent.snapshotContentHash,
		dataset_item_id: remoteItem.datasetItemId,
		dataset_version_id: intent.versionId,
		dataset_version_hash: intent.versionHash,
		experiment_id: intent.experimentId,
		runner_kind: intent.runner.kind,
		runner_version: intent.runner.version,
		evaluator_kind: intent.evaluator.kind,
		evaluator_version: intent.evaluator.version,
		outcome_kind: state.kind,
	};
	switch (state.kind) {
		case "scored":
			startedAtValue = state.startedAt ?? startedAt;
			output = { prediction: state.output };
			personalAgent.agent_executed = true;
			personalAgent.duration_ms = state.durationMs;
			break;
		case "task_failed":
			startedAtValue = state.startedAt ?? startedAt;
			output = { error_category: state.code };
			personalAgent.outcome_code = state.code;
			personalAgent.agent_executed = state.code !== "invalid_input";
			if (state.durationMs !== undefined) personalAgent.duration_ms = state.durationMs;
			break;
		case "infrastructure_failed":
			startedAtValue = state.startedAt ?? startedAt;
			output = { error_category: state.code };
			personalAgent.outcome_code = state.code;
			if (state.code === "runner_initialization_failed") personalAgent.agent_executed = false;
			if (state.durationMs !== undefined) personalAgent.duration_ms = state.durationMs;
			break;
		default:
			throw new Error("Test fixture requires a publishable run item");
	}
	fixture.state.traces.set(remoteItem.traceId, {
		id: remoteItem.traceId,
		project_id: prepared.snapshot.projectId,
		name: `pa-eval-${intent.runId}-${remoteItem.datasetItemId}`,
		start_time: options.startTime ?? startedAtValue,
		input,
		output,
		metadata: { personal_agent: personalAgent },
		created_by: options.createdBy ?? createdBy,
		...(options.feedbackScores === undefined ? {} : { feedback_scores: options.feedbackScores }),
	});
}

function seedScore(
	value: 0 | 1,
	reason: string,
	author = createdBy,
	aggregate = value,
	sourceQueueId?: string | null,
): Record<string, unknown> {
	const score: Record<string, unknown> = {
		name: "exact_match",
		value: aggregate,
		source: "sdk",
		created_by: "aggregate-author",
		value_by_author: {
			[author]: { value, source: "sdk", reason },
			"aggregate-author": { value: 0, source: "sdk", reason: "independent author" },
		},
	};
	if (sourceQueueId !== undefined) score.source_queue_id = sourceQueueId;
	return score;
}

function seedExperimentItem(prepared: PreparedRun, fixture: FauxOpikFixture): void {
	const intent = prepared.intent;
	assert.ok(intent);
	const remoteItem = intent.items[0];
	assert.ok(remoteItem);
	fixture.state.experimentItems.set(remoteItem.experimentItemId, {
		id: remoteItem.experimentItemId,
		experiment_id: intent.experimentId,
		dataset_item_id: remoteItem.datasetItemId,
		trace_id: remoteItem.traceId,
	});
}

function seedCompleteRemoteResult(prepared: PreparedRun, fixture: FauxOpikFixture): void {
	const state = prepared.run.items[0]?.state;
	const scores =
		state?.kind === "scored"
			? [seedScore(state.score, state.score === 1 ? "exact string match" : "exact string mismatch")]
			: [];
	seedTrace(prepared, fixture, { feedbackScores: scores });
	seedExperimentItem(prepared, fixture);
}

test("exports the single-item result publisher", () => {
	assert.equal(typeof EvaluationRunItemResultPublisher, "function");
});

test("rejects a foreign lease, wrong target, missing run, and missing snapshot before HTTP", async () => {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture);
	try {
		const foreignLease: EvaluationRunLease = { runId: prepared.run.runId, release: async () => undefined };
		await assert.rejects(prepared.publisher.publish({ ...inputFor(prepared), lease: foreignLease }), /lease/i);
		await assert.rejects(
			prepared.publisher.publish({ ...inputFor(prepared), target: { ...fixture.target, workspace: "other" } }),
			/binding|snapshot|target/i,
		);
		await assert.rejects(
			prepared.publisher.publish({ ...inputFor(prepared), runId: uuidV4("missing result run") }),
			/lease|unavailable/i,
		);
		await rm(join(prepared.agentDir, "snapshots", `${prepared.snapshot.snapshotId}.json`));
		await assert.rejects(prepared.publisher.publish(inputFor(prepared)), /snapshot/i);
		assert.equal(fixture.requests.length, 0);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("a missing immutable intent asks for explicit preparation without network or claims", async () => {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture, { withIntent: false, withExperiment: false });
	try {
		assert.deepEqual(await prepared.publisher.publish(inputFor(prepared)), {
			kind: "awaiting_explicit_publish",
			stage: "preparation",
		});
		assert.deepEqual(await prepared.publisher.reconcile(inputFor(prepared)), {
			kind: "awaiting_explicit_publish",
			stage: "preparation",
		});
		assert.equal(fixture.requests.length, 0);
		assert.deepEqual(await claimFiles(prepared), []);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("pending, running, unresolved, and old result records remain unpublishable without HTTP", async () => {
	const cases: Array<{
		state: EvaluationRunItemState;
		reason: "not_terminal" | "execution_unresolved" | "missing_started_at";
		validation?: "valid" | "invalid_input";
	}> = [
		{ state: { kind: "pending" }, reason: "not_terminal" },
		{ state: { kind: "running", startedAt }, reason: "not_terminal" },
		{ state: { kind: "cancelled", startedAt }, reason: "execution_unresolved" },
		{ state: { kind: "interrupted", reason: "process_restarted", startedAt }, reason: "execution_unresolved" },
		{ state: { kind: "scored", output: "stored output", score: 1, durationMs: 1 }, reason: "missing_started_at" },
		{
			state: { kind: "task_failed", code: "invalid_input" },
			reason: "missing_started_at",
			validation: "invalid_input",
		},
		{ state: { kind: "infrastructure_failed", code: "runner_initialization_failed" }, reason: "missing_started_at" },
	];
	for (const entry of cases) {
		const fixture = await startFauxOpik();
		const prepared = await setupRun(fixture, {
			itemState: entry.state,
			...(entry.validation === undefined ? {} : { validation: entry.validation }),
		});
		try {
			assert.deepEqual(await prepared.publisher.publish(inputFor(prepared)), {
				kind: "not_publishable",
				reason: entry.reason,
			});
			assert.equal(fixture.requests.length, 0);
			assert.deepEqual(await claimFiles(prepared), []);
		} finally {
			await fixture.close();
			await prepared.dispose();
		}
	}
});

test("a persisted task result must match its selected snapshot validation", async () => {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture, {
		itemState: { kind: "task_failed", code: "invalid_input", startedAt },
	});
	try {
		await assert.rejects(prepared.publisher.publish(inputFor(prepared)), /snapshot|validation|invalid input/i);
		assert.equal(fixture.requests.length, 0);
		assert.deepEqual(await claimFiles(prepared), []);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("publish rejects an expired original deadline before parent or item requests", async () => {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture, { deadlineAt: new Date(Date.now() - 1000).toISOString() });
	try {
		await assert.rejects(prepared.publisher.publish(inputFor(prepared)), /deadline|active/i);
		assert.equal(fixture.requests.length, 0);
		assert.deepEqual(await claimFiles(prepared), []);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("invalid input publishes only an error trace and item without exporting raw data or score", async () => {
	const fixture = await startFauxOpik();
	fixture.state.itemReadNull = true;
	const prepared = await setupRun(fixture, {
		itemState: { kind: "task_failed", code: "invalid_input", startedAt },
		validation: "invalid_input",
	});
	try {
		const intent = await createIntent(prepared);
		const traceId = intent.items[0]?.traceId;
		assert.ok(traceId);
		assert.deepEqual(await prepared.publisher.publish(inputFor(prepared)), {
			kind: "outcome_unknown",
			stage: "item",
		});
		assert.deepEqual(
			fixture.requests.map(({ method }) => method),
			["GET", "GET", "POST", "GET", "GET"],
		);
		assert.deepEqual(fixture.requests[2]?.body, {
			id: traceId,
			project_name: "Result project",
			name: `pa-eval-${prepared.run.runId}-${datasetItemId}`,
			start_time: startedAt,
			input: { dataset_item_id: datasetItemId },
			output: { error_category: "invalid_input" },
			metadata: {
				personal_agent: {
					schema_version: 1,
					kind: "evaluation_item_result",
					event_kind: "sample_processing",
					run_id: prepared.run.runId,
					snapshot_id: prepared.snapshot.snapshotId,
					snapshot_content_hash: prepared.snapshot.contentHash,
					dataset_item_id: datasetItemId,
					dataset_version_id: prepared.snapshot.versionId,
					dataset_version_hash: prepared.snapshot.versionHash,
					experiment_id: intent.experimentId,
					runner_kind: "pi-sdk-faux",
					runner_version: 1,
					evaluator_kind: "exact_match",
					evaluator_version: 1,
					outcome_kind: "task_failed",
					outcome_code: "invalid_input",
					agent_executed: false,
				},
			},
		});
		assert.equal(requestsFor(fixture, "POST", /^\/api\/v1\/private\/traces$/).length, 1);
		assert.equal(requestsFor(fixture, "PUT", /^\/api\/v1\/private\/traces\/[^/]+\/feedback-scores$/).length, 0);
		assert.equal(requestsFor(fixture, "POST", /^\/api\/v1\/private\/experiments\/items$/).length, 0);
		assert.equal((await claimFiles(prepared)).filter((name) => name.endsWith(".confirmed.json")).length, 2);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("invalid-input trace omits persisted duration because validation ran before the runner", async () => {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture, {
		itemState: { kind: "task_failed", code: "invalid_input", durationMs: 12.5, startedAt },
		validation: "invalid_input",
	});
	try {
		assert.deepEqual(await prepared.publisher.publish(inputFor(prepared)), {
			kind: "confirmed",
			traceId: prepared.intent?.items[0]?.traceId,
			experimentItemId: prepared.intent?.items[0]?.experimentItemId,
		});
		const request = requestsFor(fixture, "POST", /^\/api\/v1\/private\/traces$/)[0];
		assert.ok(isRecord(request?.body) && isRecord(request.body.metadata));
		assert.ok(isRecord(request.body.metadata.personal_agent));
		assert.equal(Object.hasOwn(request.body.metadata.personal_agent, "duration_ms"), false);
		assert.equal(request.body.metadata.personal_agent.agent_executed, false);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("full 8 KiB input and output survive trace creation and ID readback", async () => {
	const fixture = await startFauxOpik();
	const input = "i".repeat(8 * 1024);
	const output = "o".repeat(8 * 1024);
	const prepared = await setupRun(fixture, {
		inputValue: input,
		itemState: { kind: "scored", output, score: 1, durationMs: 12.5, startedAt },
	});
	try {
		assert.equal((await prepared.publisher.publish(inputFor(prepared))).kind, "confirmed");
		const body = requestsFor(fixture, "POST", /^\/api\/v1\/private\/traces$/)[0]?.body;
		assert.ok(isRecord(body));
		assert.deepEqual(body.input, { dataset_item_id: datasetItemId, input });
		assert.deepEqual(body.output, { prediction: output });
		assert.ok(input.length > 1000 && output.length > 1000);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("error-only sample results preserve only verified execution evidence", async () => {
	const cases: Array<{
		state: EvaluationRunItemState;
		expectedCode: string;
		expectedExecuted: boolean | undefined;
		expectedDuration: number | undefined;
	}> = [
		{
			state: { kind: "task_failed", code: "output_too_large", durationMs: 17, startedAt },
			expectedCode: "output_too_large",
			expectedExecuted: true,
			expectedDuration: 17,
		},
		{
			state: { kind: "infrastructure_failed", code: "runner_initialization_failed", durationMs: 19, startedAt },
			expectedCode: "runner_initialization_failed",
			expectedExecuted: false,
			expectedDuration: 19,
		},
		{
			state: { kind: "infrastructure_failed", code: "provider_failed", durationMs: 23, startedAt },
			expectedCode: "provider_failed",
			expectedExecuted: undefined,
			expectedDuration: 23,
		},
		{
			state: { kind: "infrastructure_failed", code: "cleanup_failed", startedAt },
			expectedCode: "cleanup_failed",
			expectedExecuted: undefined,
			expectedDuration: undefined,
		},
	];
	for (const entry of cases) {
		const fixture = await startFauxOpik();
		const prepared = await setupRun(fixture, { itemState: entry.state });
		try {
			assert.equal((await prepared.publisher.publish(inputFor(prepared))).kind, "confirmed");
			const body = requestsFor(fixture, "POST", /^\/api\/v1\/private\/traces$/)[0]?.body;
			assert.ok(isRecord(body));
			assert.deepEqual(body.input, { dataset_item_id: datasetItemId, input: "question" });
			assert.deepEqual(body.output, { error_category: entry.expectedCode });
			assert.ok(isRecord(body.metadata) && isRecord(body.metadata.personal_agent));
			const metadata = body.metadata.personal_agent;
			assert.equal(metadata.outcome_code, entry.expectedCode);
			assert.equal(metadata.agent_executed, entry.expectedExecuted);
			assert.equal(metadata.duration_ms, entry.expectedDuration);
			assert.equal(Object.hasOwn(body.output, "prediction"), false);
			assert.equal(requestsFor(fixture, "PUT", /^\/api\/v1\/private\/traces\/[^/]+\/feedback-scores$/).length, 0);
		} finally {
			await fixture.close();
			await prepared.dispose();
		}
	}
});

test("trace Instant comparison accepts equivalent Z spellings and rejects distinct nanoseconds", async () => {
	const equivalentFixture = await startFauxOpik();
	equivalentFixture.state.traceStartTime = "2026-12-04T08:00:00Z";
	const equivalent = await setupRun(equivalentFixture);
	try {
		assert.equal((await equivalent.publisher.publish(inputFor(equivalent))).kind, "confirmed");
	} finally {
		await equivalentFixture.close();
		await equivalent.dispose();
	}

	const preciseFixture = await startFauxOpik();
	preciseFixture.state.traceStartTime = "2026-12-04T08:00:00.000000002Z";
	const precise = await setupRun(preciseFixture, {
		itemState: { kind: "scored", output: "actual prediction", score: 1, durationMs: 12.5, startedAt },
	});
	try {
		await assert.rejects(precise.publisher.publish(inputFor(precise)), /identity|time|conflict/i);
		assert.equal(requestsFor(preciseFixture, "POST", /^\/api\/v1\/private\/traces$/).length, 1);
		assert.equal(
			requestsFor(preciseFixture, "PUT", /^\/api\/v1\/private\/traces\/[^/]+\/feedback-scores$/).length,
			0,
		);
		assert.equal(requestsFor(preciseFixture, "POST", /^\/api\/v1\/private\/experiments\/items$/).length, 0);
	} finally {
		await preciseFixture.close();
		await precise.dispose();
	}
});

test("score stage writes the durable score once and confirms its own-author value", async () => {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture);
	try {
		const intent = await createIntent(prepared);
		const traceId = intent.items[0]?.traceId;
		assert.ok(traceId);
		fixture.state.itemReadNull = true;
		assert.deepEqual(await prepared.publisher.publish(inputFor(prepared)), {
			kind: "outcome_unknown",
			stage: "item",
		});
		assert.deepEqual(
			fixture.requests.map(({ method, path }) => [method, new URL(path, fixture.target.url).pathname]),
			[
				["GET", `/api/v1/private/experiments/${intent.experimentId}`],
				["GET", `/api/v1/private/traces/${traceId}`],
				["POST", "/api/v1/private/traces"],
				["GET", `/api/v1/private/traces/${traceId}`],
				["PUT", `/api/v1/private/traces/${traceId}/feedback-scores`],
				["GET", `/api/v1/private/traces/${traceId}`],
				["GET", `/api/v1/private/experiments/items/${intent.items[0]?.experimentItemId}`],
			],
		);
		assert.deepEqual(fixture.requests[4]?.body, {
			name: "exact_match",
			value: 1,
			source: "sdk",
			reason: "exact string match",
		});
		assert.equal(requestsFor(fixture, "PUT", /^\/api\/v1\/private\/traces\/[^/]+\/feedback-scores$/).length, 1);
		assert.equal(requestsFor(fixture, "POST", /^\/api\/v1\/private\/experiments\/items$/).length, 0);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("an exact-match mismatch publishes the persisted zero score with its distinct reason", async () => {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture, {
		itemState: { kind: "scored", output: "actual prediction", score: 0, durationMs: 12.5, startedAt },
	});
	try {
		assert.equal((await prepared.publisher.publish(inputFor(prepared))).kind, "confirmed");
		assert.deepEqual(requestsFor(fixture, "PUT", /^\/api\/v1\/private\/traces\/[^/]+\/feedback-scores$/)[0]?.body, {
			name: "exact_match",
			value: 0,
			source: "sdk",
			reason: "exact string mismatch",
		});
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("score confirmation ignores aggregate values and rejects a conflicting selected author", async () => {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture);
	try {
		const intent = await createIntent(prepared);
		const traceId = intent.items[0]?.traceId;
		assert.ok(traceId);
		await prepared.publisher.publish(inputFor(prepared));
		const trace = fixture.state.traces.get(traceId);
		assert.ok(trace);
		trace.feedback_scores = [
			{
				name: "exact_match",
				value: 1,
				source: "sdk",
				created_by: "other-author",
				value_by_author: {
					[createdBy]: { value: 0, source: "sdk", reason: "exact string mismatch" },
					"other-author": { value: 1, source: "sdk", reason: "other score" },
				},
			},
		];
		fixture.requests.length = 0;
		await assert.rejects(prepared.publisher.publish(inputFor(prepared)), /score|author|conflict/i);
		assert.equal(requestsFor(fixture, "PUT", /^\/api\/v1\/private\/traces\/[^/]+\/feedback-scores$/).length, 0);
		assert.equal(requestsFor(fixture, "POST", /^\/api\/v1\/private\/experiments\/items$/).length, 0);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("score reconciliation uses the trace author's exact value even when aggregate fields differ", async () => {
	for (const sourceQueueId of [undefined, null]) {
		const fixture = await startFauxOpik();
		const prepared = await setupRun(fixture);
		try {
			seedTrace(prepared, fixture, {
				feedbackScores: [seedScore(1, "exact string match", createdBy, 0, sourceQueueId)],
			});
			seedExperimentItem(prepared, fixture);
			assert.equal((await prepared.publisher.reconcile(inputFor(prepared))).kind, "confirmed");
			assert.equal(requestsFor(fixture, "PUT", /^\/api\/v1\/private\/traces\/[^/]+\/feedback-scores$/).length, 0);
		} finally {
			await fixture.close();
			await prepared.dispose();
		}
	}
});

test("first score write may add a missing author value but never trusts missing trace authors", async () => {
	const missingValueFixture = await startFauxOpik();
	const missingValue = await setupRun(missingValueFixture);
	try {
		seedTrace(missingValue, missingValueFixture, {
			feedbackScores: [
				{
					name: "exact_match",
					value: 0,
					source: "sdk",
					created_by: "other-author",
					value_by_author: { "other-author": { value: 0, source: "sdk", reason: "other" } },
				},
			],
		});
		assert.equal((await missingValue.publisher.publish(inputFor(missingValue))).kind, "confirmed");
		assert.equal(
			requestsFor(missingValueFixture, "PUT", /^\/api\/v1\/private\/traces\/[^/]+\/feedback-scores$/).length,
			1,
		);
	} finally {
		await missingValueFixture.close();
		await missingValue.dispose();
	}

	const missingAuthorFixture = await startFauxOpik();
	missingAuthorFixture.state.traceCreatedBy = " ";
	const missingAuthor = await setupRun(missingAuthorFixture);
	try {
		seedTrace(missingAuthor, missingAuthorFixture, { createdBy: " " });
		await assert.rejects(missingAuthor.publisher.publish(inputFor(missingAuthor)), /author/i);
		assert.equal(
			requestsFor(missingAuthorFixture, "PUT", /^\/api\/v1\/private\/traces\/[^/]+\/feedback-scores$/).length,
			0,
		);
	} finally {
		await missingAuthorFixture.close();
		await missingAuthor.dispose();
	}
});

test("score readback refuses malformed, conflicting, or ambiguous author entries", async () => {
	const scores: unknown[] = [
		[null],
		[
			{
				name: "exact_match",
				value: 1,
				source: "sdk",
				created_by: createdBy,
				value_by_author: { [createdBy]: { value: 1, source: "wrong", reason: "exact string match" } },
			},
		],
		[
			{
				name: "exact_match",
				value: 1,
				source: "sdk",
				created_by: createdBy,
				value_by_author: { [createdBy]: { value: 1, source: "sdk", reason: null } },
			},
		],
		[{ name: "exact_match", value: 1, source: "sdk", created_by: createdBy }],
		[
			{
				name: "exact_match",
				value: 1,
				source: "sdk",
				created_by: createdBy,
				value_by_author: { [createdBy]: { value: 1, source: "sdk" } },
			},
		],
		[seedScore(1, "exact string match"), seedScore(1, "exact string match")],
	];
	for (const entry of scores) {
		const fixture = await startFauxOpik();
		const prepared = await setupRun(fixture);
		try {
			seedTrace(prepared, fixture, { feedbackScores: entry });
			await assert.rejects(prepared.publisher.publish(inputFor(prepared)), /feedback|score/i);
			assert.equal(requestsFor(fixture, "PUT", /^\/api\/v1\/private\/traces\/[^/]+\/feedback-scores$/).length, 0);
			assert.equal(requestsFor(fixture, "POST", /^\/api\/v1\/private\/experiments\/items$/).length, 0);
		} finally {
			await fixture.close();
			await prepared.dispose();
		}
	}
});

test("score confirmation rejects a trace author change during the score write", async () => {
	const fixture = await startFauxOpik();
	fixture.state.traceAuthorAfterScoreWrite = "new-trace-author";
	const prepared = await setupRun(fixture);
	try {
		await assert.rejects(prepared.publisher.publish(inputFor(prepared)), /author identity changed/i);
		assert.equal(requestsFor(fixture, "PUT", /^\/api\/v1\/private\/traces\/[^/]+\/feedback-scores$/).length, 1);
		assert.equal(requestsFor(fixture, "POST", /^\/api\/v1\/private\/experiments\/items$/).length, 0);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("a score saved by a different server author remains unknown and blocks the item", async () => {
	const fixture = await startFauxOpik();
	fixture.state.scoreAuthor = "different-score-author";
	const prepared = await setupRun(fixture);
	try {
		assert.deepEqual(await prepared.publisher.publish(inputFor(prepared)), {
			kind: "outcome_unknown",
			stage: "score",
		});
		assert.equal(requestsFor(fixture, "PUT", /^\/api\/v1\/private\/traces\/[^/]+\/feedback-scores$/).length, 1);
		assert.equal(requestsFor(fixture, "POST", /^\/api\/v1\/private\/experiments\/items$/).length, 0);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("invalid singleton trace responses and conflicting owned trace fields never start later stages", async () => {
	const nullFixture = await startFauxOpik();
	const nullPrepared = await setupRun(nullFixture);
	try {
		nullFixture.state.traceReadNull = true;
		assert.deepEqual(await nullPrepared.publisher.publish(inputFor(nullPrepared)), {
			kind: "outcome_unknown",
			stage: "trace",
		});
		assert.equal(requestsFor(nullFixture, "POST", /^\/api\/v1\/private\/traces$/).length, 0);
		assert.equal(requestsFor(nullFixture, "PUT", /^\/api\/v1\/private\/traces\/[^/]+\/feedback-scores$/).length, 0);
	} finally {
		await nullFixture.close();
		await nullPrepared.dispose();
	}

	for (const field of ["input", "output", "namespace"] as const) {
		const fixture = await startFauxOpik();
		const prepared = await setupRun(fixture);
		try {
			seedTrace(prepared, fixture);
			const intent = await createIntent(prepared);
			const traceId = intent.items[0]?.traceId;
			assert.ok(traceId);
			const trace = fixture.state.traces.get(traceId);
			assert.ok(trace);
			if (field === "input") trace.input = { dataset_item_id: datasetItemId, input: "altered input" };
			if (field === "output") trace.output = { prediction: "altered output" };
			if (field === "namespace") trace.metadata = { personal_agent: { kind: "different event" } };
			await assert.rejects(prepared.publisher.publish(inputFor(prepared)), /owned fields|identity|conflict/i);
			assert.equal(requestsFor(fixture, "POST", /^\/api\/v1\/private\/traces$/).length, 0);
			assert.equal(requestsFor(fixture, "PUT", /^\/api\/v1\/private\/traces\/[^/]+\/feedback-scores$/).length, 0);
			assert.equal(requestsFor(fixture, "POST", /^\/api\/v1\/private\/experiments\/items$/).length, 0);
		} finally {
			await fixture.close();
			await prepared.dispose();
		}
	}
});

test("experiment-item identity mismatch is not overwritten", async () => {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture);
	try {
		seedCompleteRemoteResult(prepared, fixture);
		const intent = await createIntent(prepared);
		const experimentItemId = intent.items[0]?.experimentItemId;
		assert.ok(experimentItemId);
		const remoteItem = fixture.state.experimentItems.get(experimentItemId);
		assert.ok(remoteItem);
		remoteItem.dataset_item_id = uuidV7("foreign-item");
		await assert.rejects(prepared.publisher.publish(inputFor(prepared)), /experiment-item identity|conflict/i);
		assert.equal(requestsFor(fixture, "POST", /^\/api\/v1\/private\/experiments\/items$/).length, 0);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("publishes a scored item through trace, author score, and experiment-item readback once", async () => {
	const fixture = await startFauxOpik();
	fixture.state.traceMetadataProviders = true;
	const prepared = await setupRun(fixture);
	try {
		const intent = await createIntent(prepared);
		const traceId = intent.items[0]?.traceId;
		const experimentItemId = intent.items[0]?.experimentItemId;
		assert.ok(traceId);
		assert.ok(experimentItemId);
		assert.deepEqual(await prepared.publisher.publish(inputFor(prepared)), {
			kind: "confirmed",
			traceId,
			experimentItemId,
		});
		assert.deepEqual(
			fixture.requests.map(({ method, path }) => [method, new URL(path, fixture.target.url).pathname]),
			[
				["GET", `/api/v1/private/experiments/${intent.experimentId}`],
				["GET", `/api/v1/private/traces/${traceId}`],
				["POST", "/api/v1/private/traces"],
				["GET", `/api/v1/private/traces/${traceId}`],
				["PUT", `/api/v1/private/traces/${traceId}/feedback-scores`],
				["GET", `/api/v1/private/traces/${traceId}`],
				["GET", `/api/v1/private/experiments/items/${experimentItemId}`],
				["POST", "/api/v1/private/experiments/items"],
				["GET", `/api/v1/private/experiments/items/${experimentItemId}`],
			],
		);
		assert.deepEqual(fixture.requests[2]?.body, {
			id: traceId,
			project_name: "Result project",
			name: `pa-eval-${prepared.run.runId}-${datasetItemId}`,
			start_time: startedAt,
			input: { dataset_item_id: datasetItemId, input: "question" },
			output: { prediction: "actual prediction" },
			metadata: {
				personal_agent: {
					schema_version: 1,
					kind: "evaluation_item_result",
					event_kind: "sample_processing",
					run_id: prepared.run.runId,
					snapshot_id: prepared.snapshot.snapshotId,
					snapshot_content_hash: prepared.snapshot.contentHash,
					dataset_item_id: datasetItemId,
					dataset_version_id: prepared.snapshot.versionId,
					dataset_version_hash: prepared.snapshot.versionHash,
					experiment_id: intent.experimentId,
					runner_kind: "pi-sdk-faux",
					runner_version: 1,
					evaluator_kind: "exact_match",
					evaluator_version: 1,
					outcome_kind: "scored",
					agent_executed: true,
					duration_ms: 12.5,
				},
			},
		});
		assert.deepEqual(fixture.requests[4]?.body, {
			name: "exact_match",
			value: 1,
			source: "sdk",
			reason: "exact string match",
		});
		assert.deepEqual(fixture.requests[7]?.body, {
			experiment_items: [
				{
					id: experimentItemId,
					experiment_id: intent.experimentId,
					dataset_item_id: datasetItemId,
					trace_id: traceId,
				},
			],
		});
		assert.ok(fixture.requests.every((request) => request.workspace === fixture.target.workspace));
		assert.equal(requestsFor(fixture, "POST", /^\/api\/v1\/private\/traces$/).length, 1);
		assert.equal(requestsFor(fixture, "PUT", /^\/api\/v1\/private\/traces\/[^/]+\/feedback-scores$/).length, 1);
		assert.equal(requestsFor(fixture, "POST", /^\/api\/v1\/private\/experiments\/items$/).length, 1);
		const files = await claimFiles(prepared);
		assert.equal(files.filter((name) => name.endsWith(".claim.json")).length, 4);
		assert.equal(files.filter((name) => name.endsWith(".confirmed.json")).length, 4);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("reconcile confirms complete remote results without sending mutations", async () => {
	const fixture = await startFauxOpik();
	fixture.state.traceMetadataProviders = true;
	const prepared = await setupRun(fixture);
	try {
		seedCompleteRemoteResult(prepared, fixture);
		const intent = await createIntent(prepared);
		assert.deepEqual(await prepared.publisher.reconcile(inputFor(prepared)), {
			kind: "confirmed",
			traceId: intent.items[0]?.traceId,
			experimentItemId: intent.items[0]?.experimentItemId,
		});
		assert.deepEqual(
			fixture.requests.map(({ method, path }) => [method, new URL(path, fixture.target.url).pathname]),
			[
				["GET", `/api/v1/private/experiments/${intent.experimentId}`],
				["GET", `/api/v1/private/traces/${intent.items[0]?.traceId}`],
				["GET", `/api/v1/private/experiments/items/${intent.items[0]?.experimentItemId}`],
			],
		);
		assert.equal(
			fixture.requests.some((request) => request.method === "POST" || request.method === "PUT"),
			false,
		);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("repeated publish rechecks confirmed resources but does not resend any mutation", async () => {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture);
	try {
		const first = await prepared.publisher.publish(inputFor(prepared));
		assert.equal(first.kind, "confirmed");
		fixture.requests.length = 0;
		assert.deepEqual(await prepared.publisher.publish(inputFor(prepared)), first);
		assert.deepEqual(
			fixture.requests.map(({ method }) => method),
			["GET", "GET", "GET"],
		);
		assert.equal(
			fixture.requests.some((request) => request.method === "POST" || request.method === "PUT"),
			false,
		);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("trace, score, and item response loss never permits a second mutation", async () => {
	const stages = ["trace", "score", "item"] as const;
	const dispositions: MutationDisposition[] = ["saved_disconnect", "unsaved_disconnect", "accepted_without_save"];
	for (const stage of stages) {
		for (const disposition of dispositions) {
			const fixture = await startFauxOpik();
			if (stage === "trace") fixture.state.tracePostDisposition = disposition;
			if (stage === "score") fixture.state.scorePutDisposition = disposition;
			if (stage === "item") fixture.state.itemPostDisposition = disposition;
			const prepared = await setupRun(fixture);
			try {
				const first = await prepared.publisher.publish(inputFor(prepared));
				assert.deepEqual(first, { kind: "outcome_unknown", stage });
				const retry = await prepared.publisher.publish(inputFor(prepared));
				assert.equal(retry.kind, disposition === "saved_disconnect" ? "confirmed" : "outcome_unknown");
				assert.equal(requestsFor(fixture, "POST", /^\/api\/v1\/private\/traces$/).length, 1);
				assert.equal(
					requestsFor(fixture, "PUT", /^\/api\/v1\/private\/traces\/[^/]+\/feedback-scores$/).length,
					stage === "trace" && disposition !== "saved_disconnect" ? 0 : 1,
				);
				assert.equal(
					requestsFor(fixture, "POST", /^\/api\/v1\/private\/experiments\/items$/).length,
					stage === "item" || disposition === "saved_disconnect" ? 1 : 0,
				);
			} finally {
				await fixture.close();
				await prepared.dispose();
			}
		}
	}
});

test("concurrent publish calls share the permanent one-write claim for every stage", async () => {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture);
	try {
		const outcomes = await Promise.all([
			prepared.publisher.publish(inputFor(prepared)),
			prepared.publisher.publish(inputFor(prepared)),
		]);
		assert.ok(outcomes.some((outcome) => outcome.kind === "confirmed"));
		assert.equal(requestsFor(fixture, "POST", /^\/api\/v1\/private\/traces$/).length, 1);
		assert.equal(requestsFor(fixture, "PUT", /^\/api\/v1\/private\/traces\/[^/]+\/feedback-scores$/).length, 1);
		assert.equal(requestsFor(fixture, "POST", /^\/api\/v1\/private\/experiments\/items$/).length, 1);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("unknown and confirmed claims reject target, resource, and payload conflicts at every stage", async () => {
	const kinds = ["trace_create", "feedback_score", "experiment_item"] as const;
	const differences = ["target", "resource", "payload"] as const;
	for (const kind of kinds) {
		for (const difference of differences) {
			for (const confirmed of [false, true]) {
				const fixture = await startFauxOpik();
				const prepared = await setupRun(fixture);
				try {
					seedCompleteRemoteResult(prepared, fixture);
					assert.equal((await prepared.publisher.reconcile(inputFor(prepared))).kind, "confirmed");
					const prior = await storedDescriptor(prepared, kind);
					const conflicting: EvaluationWriteDescriptor = {
						...prior.descriptor,
						target:
							difference === "target"
								? { ...prior.descriptor.target, workspace: "other-e1-run-item-test" }
								: prior.descriptor.target,
						resourceId:
							difference === "resource" ? uuidV7(`wrong-${kind}-${difference}`) : prior.descriptor.resourceId,
						payloadHash: difference === "payload" ? "a".repeat(64) : prior.descriptor.payloadHash,
					};
					await rewriteStoredDescriptor(prepared, prior.operationId, conflicting, confirmed);
					fixture.requests.length = 0;
					await assert.rejects(prepared.publisher.publish(inputFor(prepared)), /descriptor|conflict/i);
					assert.equal(
						fixture.requests.some((request) => request.method === "POST" || request.method === "PUT"),
						false,
					);
				} finally {
					await fixture.close();
					await prepared.dispose();
				}
			}
		}
	}
});

test("missing and terminal parent experiments stop before sample writes", async () => {
	const missingFixture = await startFauxOpik();
	const missing = await setupRun(missingFixture);
	try {
		missingFixture.state.experiment = null;
		assert.deepEqual(await missing.publisher.publish(inputFor(missing)), {
			kind: "awaiting_explicit_publish",
			stage: "preparation",
		});
		assert.deepEqual(
			missingFixture.requests.map(({ method }) => method),
			["GET"],
		);
	} finally {
		await missingFixture.close();
		await missing.dispose();
	}

	const terminalFixture = await startFauxOpik();
	const terminal = await setupRun(terminalFixture);
	try {
		assert.ok(terminalFixture.state.experiment);
		terminalFixture.state.experiment.status = "completed";
		await assert.rejects(terminal.publisher.publish(inputFor(terminal)), /not running|terminal/i);
		assert.deepEqual(
			terminalFixture.requests.map(({ method }) => method),
			["GET"],
		);
	} finally {
		await terminalFixture.close();
		await terminal.dispose();
	}
});

test("reconcile remains read-only for an expired terminal run", async () => {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture, {
		runState: { kind: "completed" },
		deadlineAt: new Date(Date.now() - 1000).toISOString(),
	});
	try {
		seedCompleteRemoteResult(prepared, fixture);
		const intent = await createIntent(prepared);
		await assert.rejects(prepared.publisher.publish(inputFor(prepared)), /run is no longer active/i);
		assert.equal(fixture.requests.length, 0);
		assert.deepEqual(await prepared.publisher.reconcile(inputFor(prepared)), {
			kind: "confirmed",
			traceId: intent.items[0]?.traceId,
			experimentItemId: intent.items[0]?.experimentItemId,
		});
		assert.equal(
			fixture.requests.some((request) => request.method === "POST" || request.method === "PUT"),
			false,
		);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("read-only reconciliation stops at the first missing remote stage without claiming it", async () => {
	const traceFixture = await startFauxOpik();
	const trace = await setupRun(traceFixture);
	try {
		assert.deepEqual(await trace.publisher.reconcile(inputFor(trace)), {
			kind: "awaiting_explicit_publish",
			stage: "trace",
		});
		await assert.rejects(storedDescriptor(trace, "trace_create"), /not found/i);
	} finally {
		await traceFixture.close();
		await trace.dispose();
	}

	const scoreFixture = await startFauxOpik();
	const score = await setupRun(scoreFixture);
	try {
		seedTrace(score, scoreFixture);
		assert.deepEqual(await score.publisher.reconcile(inputFor(score)), {
			kind: "awaiting_explicit_publish",
			stage: "score",
		});
		assert.ok((await storedDescriptor(score, "trace_create")).operationId);
		await assert.rejects(storedDescriptor(score, "feedback_score"), /not found/i);
		assert.equal(requestsFor(scoreFixture, "PUT", /^\/api\/v1\/private\/traces\/[^/]+\/feedback-scores$/).length, 0);
	} finally {
		await scoreFixture.close();
		await score.dispose();
	}

	const itemFixture = await startFauxOpik();
	const item = await setupRun(itemFixture);
	try {
		seedTrace(item, itemFixture, { feedbackScores: [seedScore(1, "exact string match")] });
		assert.deepEqual(await item.publisher.reconcile(inputFor(item)), {
			kind: "awaiting_explicit_publish",
			stage: "item",
		});
		assert.ok((await storedDescriptor(item, "trace_create")).operationId);
		assert.ok((await storedDescriptor(item, "feedback_score")).operationId);
		await assert.rejects(storedDescriptor(item, "experiment_item"), /not found/i);
		assert.equal(requestsFor(itemFixture, "POST", /^\/api\/v1\/private\/experiments\/items$/).length, 0);
	} finally {
		await itemFixture.close();
		await item.dispose();
	}
});

test("read-only reconciliation accepts a terminal parent experiment", async () => {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture);
	try {
		assert.ok(fixture.state.experiment);
		fixture.state.experiment.status = "completed";
		seedCompleteRemoteResult(prepared, fixture);
		assert.equal((await prepared.publisher.reconcile(inputFor(prepared))).kind, "confirmed");
		assert.equal(
			fixture.requests.some((request) => request.method === "POST" || request.method === "PUT"),
			false,
		);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("a selected item change or lost lease at a network await blocks the next write", async () => {
	for (const mode of ["item_changed", "lease_released"] as const) {
		const fixture = await startFauxOpik();
		const prepared = await setupRun(fixture);
		const intent = await createIntent(prepared);
		const traceId = intent.items[0]?.traceId;
		assert.ok(traceId);
		const gate = gateNextRequest(fixture, "GET", new RegExp(`/api/v1/private/traces/${traceId}$`));
		const operation = prepared.publisher.publish(inputFor(prepared));
		try {
			await gate.arrived;
			if (mode === "item_changed") {
				await prepared.runStore.update(
					{
						...prepared.run,
						items: [
							{
								sampleId,
								state: { kind: "scored", output: "changed result", score: 1, durationMs: 12.5, startedAt },
							},
						],
					},
					prepared.lease,
				);
			} else {
				await prepared.lease.release();
			}
			gate.open();
			await assert.rejects(operation, mode === "item_changed" ? /sample result changed/i : /lease/i);
			await gate.completed;
			assert.equal(requestsFor(fixture, "POST", /^\/api\/v1\/private\/traces$/).length, 0);
			await assert.rejects(storedDescriptor(prepared, "trace_create"), /not found/i);
		} finally {
			gate.open();
			await fixture.close();
			await prepared.dispose();
		}
	}
});

test("cancellation during any claimed mutation keeps its marker and blocks later stages", async () => {
	for (const stage of ["trace", "score", "item"] as const) {
		const fixture = await startFauxOpik();
		const prepared = await setupRun(fixture);
		const intent = await createIntent(prepared);
		const traceId = intent.items[0]?.traceId;
		assert.ok(traceId);
		const method = stage === "score" ? "PUT" : "POST";
		const path =
			stage === "trace"
				? /^\/api\/v1\/private\/traces$/
				: stage === "score"
					? new RegExp(`/api/v1/private/traces/${traceId}/feedback-scores$`)
					: /^\/api\/v1\/private\/experiments\/items$/;
		const gate = gateNextRequest(fixture, method, path);
		const controller = new AbortController();
		const operation = prepared.publisher.publish(inputFor(prepared, controller.signal));
		try {
			await gate.arrived;
			controller.abort();
			gate.open();
			await assert.rejects(operation, /cancelled|deadline/i);
			await gate.completed;
			assert.equal(requestsFor(fixture, "POST", /^\/api\/v1\/private\/traces$/).length, 1);
			assert.equal(
				requestsFor(fixture, "PUT", /^\/api\/v1\/private\/traces\/[^/]+\/feedback-scores$/).length,
				stage === "trace" ? 0 : 1,
			);
			assert.equal(
				requestsFor(fixture, "POST", /^\/api\/v1\/private\/experiments\/items$/).length,
				stage === "item" ? 1 : 0,
			);
			const claimKind =
				stage === "trace" ? "trace_create" : stage === "score" ? "feedback_score" : "experiment_item";
			const stageClaim = await storedDescriptor(prepared, claimKind);
			const files = await claimFiles(prepared);
			assert.ok(files.includes(`${stageClaim.operationId}.claim.json`));
			assert.equal(files.includes(`${stageClaim.operationId}.confirmed.json`), false);
		} finally {
			gate.open();
			await fixture.close();
			await prepared.dispose();
		}
	}
});

test("Opik may omit empty feedback_scores for scored and error-only traces", async () => {
	const omittedFixture = await startFauxOpik();
	const omitted = await setupRun(omittedFixture);
	try {
		const intent = await createIntent(omitted);
		assert.equal(await omitted.publisher.publish(inputFor(omitted)).then((result) => result.kind), "confirmed");
		assert.ok(Array.isArray(omittedFixture.state.traces.get(intent.items[0]?.traceId ?? "")?.feedback_scores));
	} finally {
		await omittedFixture.close();
		await omitted.dispose();
	}

	const errorFixture = await startFauxOpik();
	const errorOnly = await setupRun(errorFixture, {
		validation: "invalid_input",
		itemState: { kind: "task_failed", code: "invalid_input", startedAt },
	});
	try {
		const intent = await createIntent(errorOnly);
		seedTrace(errorOnly, errorFixture);
		assert.equal(await errorOnly.publisher.publish(inputFor(errorOnly)).then((result) => result.kind), "confirmed");
		assert.equal(
			Object.hasOwn(errorFixture.state.traces.get(intent.items[0]?.traceId ?? "") ?? {}, "feedback_scores"),
			false,
		);
		assert.equal(requestsFor(errorFixture, "PUT", /^\/api\/v1\/private\/traces\/[^/]+\/feedback-scores$/).length, 0);
	} finally {
		await errorFixture.close();
		await errorOnly.dispose();
	}
});

test("explicit null feedback_scores is treated as an empty score list", async () => {
	const nullFixture = await startFauxOpik();
	const explicitNull = await setupRun(nullFixture);
	try {
		const intent = await createIntent(explicitNull);
		seedTrace(explicitNull, nullFixture, { feedbackScores: null });
		assert.equal(
			await explicitNull.publisher.publish(inputFor(explicitNull)).then((result) => result.kind),
			"confirmed",
		);
		assert.equal(requestsFor(nullFixture, "PUT", /^\/api\/v1\/private\/traces\/[^/]+\/feedback-scores$/).length, 1);
		assert.ok(intent.items[0]);
	} finally {
		await nullFixture.close();
		await explicitNull.dispose();
	}
});

test("non-array feedback_scores remains an invalid trace response", async () => {
	const invalidFixture = await startFauxOpik();
	const invalidShape = await setupRun(invalidFixture);
	try {
		seedTrace(invalidShape, invalidFixture, { feedbackScores: { invalid: true } });
		await assert.rejects(invalidShape.publisher.publish(inputFor(invalidShape)), /feedback-score response/i);
		assert.equal(
			requestsFor(invalidFixture, "PUT", /^\/api\/v1\/private\/traces\/[^/]+\/feedback-scores$/).length,
			0,
		);
	} finally {
		await invalidFixture.close();
		await invalidShape.dispose();
	}
});

test("trace cancellation after first claim but before POST keeps the unknown claim", async () => {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture);
	const controller = new AbortController();
	const tracePath = /^\/api\/v1\/private\/traces\/[^/]+$/;
	const ownedReads = abortAfterOwnedReads(prepared, fixture, "GET", tracePath, 0, 3, controller);
	const nativeFetch = globalThis.fetch;
	let postFetches = 0;
	globalThis.fetch = async (input, init) => {
		if (init?.method === "POST") postFetches += 1;
		return nativeFetch(input, init);
	};
	try {
		await assert.rejects(prepared.publisher.publish(inputFor(prepared, controller.signal)), /cancelled|deadline/i);
		assert.equal(controller.signal.aborted, true);
		assert.equal(ownedReads(), 3);
		assert.equal(requestsFor(fixture, "POST", /^\/api\/v1\/private\/traces$/).length, 0);
		const traceClaim = await storedDescriptor(prepared, "trace_create");
		assert.equal((await claimFiles(prepared)).includes(`${traceClaim.operationId}.confirmed.json`), false);
		assert.deepEqual(await prepared.publisher.publish(inputFor(prepared)), {
			kind: "outcome_unknown",
			stage: "trace",
		});
		assert.equal(requestsFor(fixture, "GET", tracePath).length, 2);
		assert.equal(postFetches, 0);
	} finally {
		globalThis.fetch = nativeFetch;
		await fixture.close();
		await prepared.dispose();
	}
});

test("trace cancellation before first claim preserves the one-write permit", async () => {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture);
	const controller = new AbortController();
	const tracePath = /^\/api\/v1\/private\/traces\/[^/]+$/;
	const ownedReads = abortAfterOwnedReads(prepared, fixture, "GET", tracePath, 0, 2, controller);
	try {
		await assert.rejects(prepared.publisher.publish(inputFor(prepared, controller.signal)), /cancelled|deadline/i);
		assert.equal(controller.signal.aborted, true);
		assert.equal(ownedReads(), 2);
		assert.equal(requestsFor(fixture, "POST", /^\/api\/v1\/private\/traces$/).length, 0);
		await assert.rejects(storedDescriptor(prepared, "trace_create"), /not found/i);
		assert.equal((await prepared.publisher.publish(inputFor(prepared))).kind, "confirmed");
		assert.equal(requestsFor(fixture, "POST", /^\/api\/v1\/private\/traces$/).length, 1);
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
});

test("score cancellation before its first claim creates no claim or remote mutation", async () => {
	const scoreFixture = await startFauxOpik();
	const score = await setupRun(scoreFixture);
	try {
		seedTrace(score, scoreFixture, { feedbackScores: [] });
		assert.equal((await score.publisher.reconcile(inputFor(score))).kind, "awaiting_explicit_publish");
		const tracePath = /^\/api\/v1\/private\/traces\/[^/]+$/;
		const traceGets = requestsFor(scoreFixture, "GET", tracePath).length;
		const controller = new AbortController();
		const ownedReads = abortAfterOwnedReads(score, scoreFixture, "GET", tracePath, traceGets, 4, controller);
		await assert.rejects(score.publisher.publish(inputFor(score, controller.signal)), /cancelled|deadline/i);
		assert.equal(controller.signal.aborted, true);
		assert.equal(ownedReads(), 4);
		assert.equal(requestsFor(scoreFixture, "PUT", /^\/api\/v1\/private\/traces\/[^/]+\/feedback-scores$/).length, 0);
		assert.equal(requestsFor(scoreFixture, "POST", /^\/api\/v1\/private\/experiments\/items$/).length, 0);
		await assert.rejects(storedDescriptor(score, "feedback_score"), /not found/i);
	} finally {
		await scoreFixture.close();
		await score.dispose();
	}
});

test("item cancellation before its first claim creates no claim or remote mutation", async () => {
	const itemFixture = await startFauxOpik();
	const item = await setupRun(itemFixture);
	try {
		seedTrace(item, itemFixture, { feedbackScores: [seedScore(1, "exact string match")] });
		assert.deepEqual(await item.publisher.reconcile(inputFor(item)), {
			kind: "awaiting_explicit_publish",
			stage: "item",
		});
		const itemPath = /^\/api\/v1\/private\/experiments\/items\/[^/]+$/;
		const itemGets = requestsFor(itemFixture, "GET", itemPath).length;
		const controller = new AbortController();
		const ownedReads = abortAfterOwnedReads(item, itemFixture, "GET", itemPath, itemGets, 2, controller);
		await assert.rejects(item.publisher.publish(inputFor(item, controller.signal)), /cancelled|deadline/i);
		assert.equal(controller.signal.aborted, true);
		assert.equal(ownedReads(), 2);
		assert.equal(requestsFor(itemFixture, "POST", /^\/api\/v1\/private\/experiments\/items$/).length, 0);
		assert.equal(requestsFor(itemFixture, "PUT", /^\/api\/v1\/private\/traces\/[^/]+\/feedback-scores$/).length, 0);
		await assert.rejects(storedDescriptor(item, "experiment_item"), /not found/i);
	} finally {
		await itemFixture.close();
		await item.dispose();
	}
});

async function cancellationAfterFinalItemConfirmation(mode: "publish" | "reconcile"): Promise<boolean> {
	const fixture = await startFauxOpik();
	const prepared = await setupRun(fixture);
	try {
		seedCompleteRemoteResult(prepared, fixture);
		const itemPath = /^\/api\/v1\/private\/experiments\/items\/[^/]+$/;
		const controller = new AbortController();
		const ownedReads = abortAfterOwnedReads(prepared, fixture, "GET", itemPath, 0, 4, controller);
		const input = inputFor(prepared, controller.signal);
		const operation = mode === "publish" ? prepared.publisher.publish(input) : prepared.publisher.reconcile(input);
		let cancelled = false;
		try {
			await operation;
		} catch (error) {
			cancelled = error instanceof Error && /cancelled|deadline/i.test(error.message);
		}
		assert.equal(controller.signal.aborted, true);
		assert.equal(ownedReads(), 4);
		const itemClaim = await storedDescriptor(prepared, "experiment_item");
		const files = await claimFiles(prepared);
		assert.ok(files.includes(`${itemClaim.operationId}.confirmed.json`));
		assert.equal(
			fixture.requests.some(({ method }) => method === "POST" || method === "PUT"),
			false,
		);
		return cancelled;
	} finally {
		await fixture.close();
		await prepared.dispose();
	}
}

test("publish cancellation after final item confirmation never returns confirmed", async () => {
	assert.equal(await cancellationAfterFinalItemConfirmation("publish"), true);
});

test("reconcile cancellation after final item confirmation never returns confirmed", async () => {
	assert.equal(await cancellationAfterFinalItemConfirmation("reconcile"), true);
});
