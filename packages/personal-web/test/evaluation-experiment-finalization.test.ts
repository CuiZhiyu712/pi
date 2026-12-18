import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { EvaluationExperimentFinalizer } from "../src/evaluation/experiment-finalization.ts";
import { EvaluationExperimentPreparer } from "../src/evaluation/experiment-preparation.ts";
import {
	type EvaluationExperimentTerminalStatus,
	EvaluationFinalizationStore,
} from "../src/evaluation/finalization-store.ts";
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
import { EvaluationWriteClaimStore, type EvaluationWriteDescriptor } from "../src/evaluation/write-claims.ts";

const startedAt = "2026-12-05T01:02:03.000Z";
const createdBy = "finalization-fixture-author";

interface FauxRequest {
	method: string;
	path: string;
	body: unknown;
	workspace: string | undefined;
}

type PatchMode =
	| "normal"
	| "saved_disconnect"
	| "unsaved_disconnect"
	| "accepted_without_save"
	| "missing_after_accept"
	| "wrong_terminal"
	| "wrong_identity"
	| "invalid_wire";

interface FauxState {
	experiment: Record<string, unknown> | null;
	traces: Map<string, Record<string, unknown>>;
	experimentItems: Map<string, Record<string, unknown>>;
	patchMode: PatchMode;
	patchStatuses: string[];
}

interface FauxOpikServer {
	target: EvaluationTarget;
	requests: FauxRequest[];
	state: FauxState;
	close(): Promise<void>;
}

interface FinalizationFixture extends FauxOpikServer {
	agentDir: string;
	run: EvaluationRunRecord;
	snapshot: EvaluationDatasetSnapshot;
	remoteIntent: EvaluationRemoteRunIntent;
	lease: EvaluationRunLease;
	runStore: EvaluationRunStore;
	snapshotStore: EvaluationSnapshotStore;
	finalizer: EvaluationExperimentFinalizer;
	dispose(): Promise<void>;
}

interface SetupOptions {
	status?: EvaluationExperimentTerminalStatus | null;
	runState?: EvaluationRunState;
	itemState?: EvaluationRunItemState;
	parentStatus?: string | null;
	seedResults?: boolean;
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

function makeDraft(target: EvaluationTarget): EvaluationDatasetSnapshotDraft {
	const datasetItemId = uuidV7("finalization-dataset-item");
	return {
		schemaVersion: 1,
		target,
		datasetId: uuidV7("finalization-dataset"),
		datasetName: "Finalization dataset",
		projectId: uuidV7("finalization-project"),
		projectName: "Finalization project",
		versionId: uuidV7("finalization-version"),
		versionHash: "fixed-finalization-version",
		itemsTotal: 1,
		itemIds: [datasetItemId],
		items: [
			{
				id: datasetItemId,
				data: { input: "private input", expected_output: "private expected" },
				validation: { kind: "valid", input: "private input", expectedOutput: "private expected" },
			},
		],
	};
}

async function startFauxOpik(): Promise<FauxOpikServer> {
	const state: FauxState = {
		experiment: null,
		traces: new Map(),
		experimentItems: new Map(),
		patchMode: "normal",
		patchStatuses: [],
	};
	const requests: FauxRequest[] = [];
	let baseUrl = "";
	const server = createServer((incoming, response) => {
		void readRequest(incoming)
			.then((request) => {
				requests.push(request);
				handleRequest(state, request, response, baseUrl);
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
	return {
		target: { url: baseUrl, workspace: "evaluation-finalization-test" },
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
		else sendJson(response, 200, state.experiment);
		return;
	}
	if (request.method === "PATCH" && experimentMatch) {
		const experiment = state.experiment;
		if (!experiment || !isRecord(request.body) || typeof request.body.status !== "string") {
			response.writeHead(404).end();
			return;
		}
		state.patchStatuses.push(request.body.status);
		if (state.patchMode === "saved_disconnect") experiment.status = request.body.status;
		if (state.patchMode === "wrong_terminal") experiment.status = "failed";
		if (state.patchMode === "wrong_identity") experiment.dataset_id = uuidV7("wrong-finalization-dataset");
		if (state.patchMode === "invalid_wire") experiment.status = "queued";
		if (state.patchMode === "normal") experiment.status = request.body.status;
		if (state.patchMode === "missing_after_accept") state.experiment = null;
		if (state.patchMode === "saved_disconnect" || state.patchMode === "unsaved_disconnect") {
			response.destroy();
			return;
		}
		response.writeHead(204).end();
		return;
	}
	const traceMatch = /^\/api\/v1\/private\/traces\/([^/]+)$/.exec(path);
	if (request.method === "GET" && traceMatch) {
		const trace = state.traces.get(traceMatch[1] ?? "");
		if (!trace) sendJson(response, 404, {});
		else sendJson(response, 200, trace);
		return;
	}
	const itemMatch = /^\/api\/v1\/private\/experiments\/items\/([^/]+)$/.exec(path);
	if (request.method === "GET" && itemMatch) {
		const item = state.experimentItems.get(itemMatch[1] ?? "");
		if (!item) sendJson(response, 404, {});
		else sendJson(response, 200, item);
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

function experimentForIntent(intent: EvaluationRemoteRunIntent, status: string): Record<string, unknown> {
	return {
		id: intent.experimentId,
		name: intent.experimentName,
		dataset_id: intent.datasetId,
		dataset_name: intent.datasetName,
		project_id: intent.projectId,
		dataset_version_id: intent.versionId,
		status,
		metadata: metadataForIntent(intent),
	};
}

function terminalState(status: EvaluationExperimentTerminalStatus): {
	state: EvaluationRunState;
	itemState: EvaluationRunItemState;
} {
	switch (status) {
		case "completed":
			return {
				state: { kind: "completed" },
				itemState: { kind: "task_failed", code: "output_too_large", durationMs: 9, startedAt },
			};
		case "failed":
			return {
				state: { kind: "failed", code: "provider_failed" },
				itemState: { kind: "infrastructure_failed", code: "provider_failed", startedAt },
			};
		case "cancelled":
			return { state: { kind: "cancelled" }, itemState: { kind: "cancelled", startedAt } };
	}
}

function traceForItem(
	run: EvaluationRunRecord,
	snapshot: EvaluationDatasetSnapshot,
	remoteIntent: EvaluationRemoteRunIntent,
	state: Extract<EvaluationRunItemState, { kind: "scored" | "task_failed" | "infrastructure_failed" }>,
): Record<string, unknown> {
	const remoteItem = remoteIntent.items[0];
	const snapshotItem = snapshot.items[0];
	assert.ok(remoteItem && snapshotItem);
	const output = state.kind === "scored" ? { prediction: state.output } : { error_category: state.code };
	const personalAgent: Record<string, unknown> = {
		schema_version: 1,
		kind: "evaluation_item_result",
		event_kind: "sample_processing",
		run_id: remoteIntent.runId,
		snapshot_id: remoteIntent.snapshotId,
		snapshot_content_hash: remoteIntent.snapshotContentHash,
		dataset_item_id: remoteItem.datasetItemId,
		dataset_version_id: remoteIntent.versionId,
		dataset_version_hash: remoteIntent.versionHash,
		experiment_id: remoteIntent.experimentId,
		runner_kind: remoteIntent.runner.kind,
		runner_version: remoteIntent.runner.version,
		evaluator_kind: remoteIntent.evaluator.kind,
		evaluator_version: remoteIntent.evaluator.version,
		outcome_kind: state.kind,
	};
	if (state.kind === "scored") {
		personalAgent.agent_executed = true;
		personalAgent.duration_ms = state.durationMs;
	} else {
		personalAgent.outcome_code = state.code;
		if (state.kind === "task_failed") personalAgent.agent_executed = state.code !== "invalid_input";
		if (state.kind === "infrastructure_failed" && state.code === "runner_initialization_failed")
			personalAgent.agent_executed = false;
		if (state.durationMs !== undefined) personalAgent.duration_ms = state.durationMs;
	}
	return {
		id: remoteItem.traceId,
		project_id: snapshot.projectId,
		name: `pa-eval-${run.runId}-${remoteItem.datasetItemId}`,
		start_time: state.startedAt ?? startedAt,
		input: {
			dataset_item_id: remoteItem.datasetItemId,
			input: snapshotItem.validation.kind === "valid" ? snapshotItem.validation.input : "",
		},
		output,
		metadata: { personal_agent: personalAgent },
		created_by: createdBy,
		...(state.kind === "scored"
			? {
					feedback_scores: [
						{
							name: "exact_match",
							value: state.score,
							created_by: createdBy,
							value_by_author: {
								[createdBy]: {
									value: state.score,
									source: "sdk",
									reason: state.score === 1 ? "exact string match" : "exact string mismatch",
								},
							},
						},
					],
				}
			: {}),
	};
}

async function setupRun(options: SetupOptions = {}): Promise<FinalizationFixture> {
	const prefix = "evaluation-experiment-finalization-";
	const agentDir = await mkdtemp(join(tmpdir(), prefix));
	let lease: EvaluationRunLease | undefined;
	let closeServer: (() => Promise<void>) | undefined;
	try {
		const server = await startFauxOpik();
		closeServer = () => server.close();
		const snapshotStore = new EvaluationSnapshotStore(join(agentDir, "snapshots"));
		const snapshot = await snapshotStore.publish(makeDraft(server.target));
		const createdAt = new Date(Date.now() - 60_000).toISOString();
		const deadlineAt = options.deadlineAt ?? new Date(Date.now() + 10 * 60_000).toISOString();
		const pending: EvaluationRunRecord = {
			schemaVersion: 1,
			runId: uuidV4("finalization-run"),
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
		lease = await runStore.acquireLease(pending.runId);
		const running: EvaluationRunRecord = { ...pending, deadlineAt, state: { kind: "running" } };
		await runStore.update(running, lease);
		const remoteIntent = (await new EvaluationRemoteRunStore(agentDir).createIntent(running, snapshot, server.target))
			.intent;
		const status = options.status === undefined ? "completed" : options.status;
		let run: EvaluationRunRecord;
		if (status === null) {
			run = {
				...running,
				state: options.runState ?? { kind: "running" },
				items: [{ sampleId: snapshot.itemIds[0]!, state: options.itemState ?? { kind: "pending" } }],
			};
		} else {
			const terminal = terminalState(status);
			run = {
				...running,
				state: options.runState ?? terminal.state,
				items: [{ sampleId: snapshot.itemIds[0]!, state: options.itemState ?? terminal.itemState }],
			};
		}
		await runStore.update(run, lease);
		server.state.experiment =
			options.parentStatus === null ? null : experimentForIntent(remoteIntent, options.parentStatus ?? "running");
		if (
			options.seedResults !== false &&
			run.items[0]?.state.kind !== "cancelled" &&
			run.items[0]?.state.kind !== "interrupted" &&
			run.items[0]?.state.kind !== "pending" &&
			run.items[0]?.state.kind !== "running"
		) {
			const state = run.items[0].state;
			server.state.traces.set(remoteIntent.items[0]!.traceId, traceForItem(run, snapshot, remoteIntent, state));
			server.state.experimentItems.set(remoteIntent.items[0]!.experimentItemId, {
				id: remoteIntent.items[0]!.experimentItemId,
				experiment_id: remoteIntent.experimentId,
				dataset_item_id: remoteIntent.items[0]!.datasetItemId,
				trace_id: remoteIntent.items[0]!.traceId,
			});
		}
		return {
			...server,
			agentDir,
			run,
			snapshot,
			remoteIntent,
			lease,
			runStore,
			snapshotStore,
			finalizer: new EvaluationExperimentFinalizer(agentDir, runStore, snapshotStore),
			async dispose() {
				await server.close();
				await lease!.release();
				if (dirname(agentDir) !== tmpdir() || !basename(agentDir).startsWith(prefix))
					throw new Error("Refusing to remove a directory not owned by this test");
				await rm(agentDir, { recursive: true, force: true });
			},
		};
	} catch (error) {
		await closeServer?.();
		await lease?.release();
		if (dirname(agentDir) === tmpdir() && basename(agentDir).startsWith(prefix))
			await rm(agentDir, { recursive: true, force: true });
		throw error;
	}
}

function inputFor(fixture: FinalizationFixture, signal = new AbortController().signal, lease = fixture.lease) {
	return { runId: fixture.run.runId, lease, target: fixture.target, signal };
}

function pathFor(fixture: FinalizationFixture, directory: string): string {
	return join(fixture.agentDir, "platforms", "opik", "evaluations", directory);
}

async function filesIn(directory: string): Promise<string[]> {
	try {
		return await readdir(directory);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
		throw error;
	}
}

function finalizationPatches(fixture: FauxOpikServer): FauxRequest[] {
	return fixture.requests.filter(
		(request) =>
			request.method === "PATCH" &&
			/^\/api\/v1\/private\/experiments\/[^/]+$/.test(new URL(request.path, fixture.target.url).pathname),
	);
}

function noRemoteMutations(fixture: FauxOpikServer): void {
	assert.equal(
		fixture.requests.some(
			(request) => request.method === "PATCH" || request.method === "POST" || request.method === "PUT",
		),
		false,
	);
}

async function finalizationClaims(
	fixture: FinalizationFixture,
): Promise<Array<{ fileName: string; descriptor: EvaluationWriteDescriptor }>> {
	const directory = pathFor(fixture, "write-claims");
	const records: Array<{ fileName: string; descriptor: EvaluationWriteDescriptor }> = [];
	for (const fileName of await filesIn(directory)) {
		if (!fileName.endsWith(".claim.json")) continue;
		const value: unknown = JSON.parse(await readFile(join(directory, fileName), "utf8"));
		if (isRecord(value) && isRecord(value.descriptor) && value.descriptor.kind === "experiment_finalize") {
			records.push({ fileName, descriptor: value.descriptor as unknown as EvaluationWriteDescriptor });
		}
	}
	return records;
}

test("finalizes completed, failed, and cancelled runs with only their matching status", async () => {
	for (const status of ["completed", "failed", "cancelled"] as const) {
		const fixture = await setupRun({ status });
		try {
			const result = await fixture.finalizer.finalize(inputFor(fixture));
			assert.deepEqual(result, { kind: "confirmed", experimentId: fixture.remoteIntent.experimentId, status });
			assert.deepEqual(fixture.state.patchStatuses, [status]);
			assert.equal(finalizationPatches(fixture).length, 1);
			assert.deepEqual(finalizationPatches(fixture)[0]?.body, { status });
			assert.equal((await filesIn(pathFor(fixture, "finalizations"))).length, 1);
			assert.equal((await finalizationClaims(fixture)).length, 1);
			assert.ok(fixture.requests.every((request) => request.workspace === fixture.target.workspace));
		} finally {
			await fixture.dispose();
		}
	}
});

test("a completed run may contain a confirmed task failure, while pending cancellation is not finalized", async () => {
	const complete = await setupRun({
		status: "completed",
		itemState: { kind: "task_failed", code: "output_too_large", durationMs: 9, startedAt },
	});
	try {
		assert.deepEqual(await complete.finalizer.finalize(inputFor(complete)), {
			kind: "confirmed",
			experimentId: complete.remoteIntent.experimentId,
			status: "completed",
		});
	} finally {
		await complete.dispose();
	}

	const pending = await setupRun({ status: "cancelled", itemState: { kind: "pending" } });
	try {
		assert.deepEqual(await pending.finalizer.finalize(inputFor(pending)), {
			kind: "not_ready",
			reason: "items_incomplete",
		});
		assert.deepEqual(await filesIn(pathFor(pending, "finalizations")), []);
		assert.equal((await finalizationClaims(pending)).length, 0);
		noRemoteMutations(pending);
	} finally {
		await pending.dispose();
	}
});

test("interrupted runs, including unresolved remote results, do not create finalization state", async () => {
	for (const itemState of [
		{ kind: "interrupted", reason: "process_restarted", startedAt } as const,
		{ kind: "scored", output: "prediction", score: 1, durationMs: 1, startedAt } as const,
	]) {
		const fixture = await setupRun({
			status: null,
			runState: {
				kind: "interrupted",
				reason: itemState.kind === "interrupted" ? "process_restarted" : "remote_results_unresolved",
			},
			itemState,
		});
		try {
			assert.deepEqual(await fixture.finalizer.finalize(inputFor(fixture)), {
				kind: "not_ready",
				reason: "run_not_terminal",
			});
			assert.deepEqual(await filesIn(pathFor(fixture, "finalizations")), []);
			assert.equal((await finalizationClaims(fixture)).length, 0);
			noRemoteMutations(fixture);
		} finally {
			await fixture.dispose();
		}
	}
});

test("reconcile without an explicit finalization intent is read-only and does not infer a status", async () => {
	const fixture = await setupRun({ status: "completed" });
	try {
		assert.deepEqual(await fixture.finalizer.reconcile(inputFor(fixture)), { kind: "awaiting_explicit_finalize" });
		assert.deepEqual(await filesIn(pathFor(fixture, "finalizations")), []);
		assert.equal((await finalizationClaims(fixture)).length, 0);
		assert.equal(fixture.requests.length, 0);
	} finally {
		await fixture.dispose();
	}
});

test("preparation and result uncertainty stop before finalization intent, claim, or PATCH", async () => {
	const noParent = await setupRun({ status: "completed", parentStatus: null });
	try {
		assert.deepEqual(await noParent.finalizer.finalize(inputFor(noParent)), {
			kind: "not_ready",
			reason: "preparation_unconfirmed",
		});
		assert.deepEqual(await filesIn(pathFor(noParent, "finalizations")), []);
		assert.equal((await finalizationClaims(noParent)).length, 0);
		noRemoteMutations(noParent);
	} finally {
		await noParent.dispose();
	}

	const missingResult = await setupRun({ status: "completed", seedResults: false });
	try {
		assert.deepEqual(await missingResult.finalizer.finalize(inputFor(missingResult)), {
			kind: "not_ready",
			reason: "results_unconfirmed",
		});
		assert.deepEqual(await filesIn(pathFor(missingResult, "finalizations")), []);
		assert.equal((await finalizationClaims(missingResult)).length, 0);
		noRemoteMutations(missingResult);
	} finally {
		await missingResult.dispose();
	}
});

test("an already matching terminal experiment is confirmed with no PATCH", async () => {
	const fixture = await setupRun({ status: "completed", parentStatus: "completed" });
	try {
		fixture.state.experiment!.finished_at = null;
		assert.deepEqual(await fixture.finalizer.finalize(inputFor(fixture)), {
			kind: "confirmed",
			experimentId: fixture.remoteIntent.experimentId,
			status: "completed",
		});
		assert.equal(finalizationPatches(fixture).length, 0);
		assert.equal((await finalizationClaims(fixture)).length, 1);
		const second = await setupRun({ status: "completed", parentStatus: "completed" });
		try {
			delete second.state.experiment!.finished_at;
			assert.equal((await second.finalizer.finalize(inputFor(second))).kind, "confirmed");
			assert.equal(finalizationPatches(second).length, 0);
		} finally {
			await second.dispose();
		}
	} finally {
		await fixture.dispose();
	}
});

test("other terminal parent status and mismatched experiment identity are conflicts", async () => {
	for (const mode of ["terminal", "identity"] as const) {
		const fixture = await setupRun({ status: "completed", parentStatus: mode === "terminal" ? "failed" : "running" });
		try {
			if (mode === "identity") fixture.state.experiment!.name = "foreign experiment";
			await assert.rejects(
				fixture.finalizer.finalize(inputFor(fixture)),
				/terminal|status|identity|metadata|conflict/i,
			);
			assert.deepEqual(await filesIn(pathFor(fixture, "finalizations")), []);
			assert.equal((await finalizationClaims(fixture)).length, 0);
			noRemoteMutations(fixture);
		} finally {
			await fixture.dispose();
		}
	}
});

test("a 204 is not confirmation when readback stays running or conflicts with status, identity, or wire", async () => {
	for (const mode of ["accepted_without_save", "wrong_terminal", "wrong_identity", "invalid_wire"] as const) {
		const fixture = await setupRun({ status: "completed" });
		fixture.state.patchMode = mode;
		try {
			if (mode === "accepted_without_save") {
				assert.deepEqual(await fixture.finalizer.finalize(inputFor(fixture)), {
					kind: "outcome_unknown",
					experimentId: fixture.remoteIntent.experimentId,
					status: "completed",
				});
			} else {
				await assert.rejects(fixture.finalizer.finalize(inputFor(fixture)), /terminal|status|conflict/i);
			}
			assert.equal(finalizationPatches(fixture).length, 1);
		} finally {
			await fixture.dispose();
		}
	}
});

test("a 404 readback remains unknown and later reconciliation confirms without another PATCH", async () => {
	const fixture = await setupRun({ status: "completed" });
	fixture.state.patchMode = "missing_after_accept";
	try {
		assert.deepEqual(await fixture.finalizer.finalize(inputFor(fixture)), {
			kind: "outcome_unknown",
			experimentId: fixture.remoteIntent.experimentId,
			status: "completed",
		});
		assert.equal(finalizationPatches(fixture).length, 1);
		fixture.state.experiment = experimentForIntent(fixture.remoteIntent, "completed");
		await fixture.runStore.update(
			{ ...fixture.run, state: { kind: "interrupted", reason: "remote_results_unresolved" } },
			fixture.lease,
		);
		const recovered = await new EvaluationExperimentFinalizer(
			fixture.agentDir,
			fixture.runStore,
			fixture.snapshotStore,
		).reconcile(inputFor(fixture));
		assert.deepEqual(recovered, {
			kind: "confirmed",
			experimentId: fixture.remoteIntent.experimentId,
			status: "completed",
		});
		assert.equal(finalizationPatches(fixture).length, 1);
	} finally {
		await fixture.dispose();
	}
});

test("lost PATCH responses use the persisted status during fresh read-only reconciliation", async () => {
	for (const mode of ["saved_disconnect", "unsaved_disconnect"] as const) {
		const fixture = await setupRun({ status: "completed" });
		fixture.state.patchMode = mode;
		try {
			assert.deepEqual(await fixture.finalizer.finalize(inputFor(fixture)), {
				kind: "outcome_unknown",
				experimentId: fixture.remoteIntent.experimentId,
				status: "completed",
			});
			await fixture.runStore.update(
				{ ...fixture.run, state: { kind: "interrupted", reason: "remote_results_unresolved" } },
				fixture.lease,
			);
			fixture.state.patchMode = "normal";
			const recovered = await new EvaluationExperimentFinalizer(
				fixture.agentDir,
				fixture.runStore,
				fixture.snapshotStore,
			).reconcile(inputFor(fixture));
			assert.deepEqual(
				recovered,
				mode === "saved_disconnect"
					? { kind: "confirmed", experimentId: fixture.remoteIntent.experimentId, status: "completed" }
					: { kind: "outcome_unknown", experimentId: fixture.remoteIntent.experimentId, status: "completed" },
			);
			assert.equal(finalizationPatches(fixture).length, 1);
			assert.equal(fixture.state.patchStatuses.length, 1);
		} finally {
			await fixture.dispose();
		}
	}
});

test("a prior confirmation marker never replaces a fresh parent status read", async () => {
	const fixture = await setupRun({ status: "completed" });
	try {
		assert.equal((await fixture.finalizer.finalize(inputFor(fixture))).kind, "confirmed");
		fixture.state.experiment!.status = "running";
		assert.deepEqual(
			await new EvaluationExperimentFinalizer(fixture.agentDir, fixture.runStore, fixture.snapshotStore).reconcile(
				inputFor(fixture),
			),
			{
				kind: "outcome_unknown",
				experimentId: fixture.remoteIntent.experimentId,
				status: "completed",
			},
		);
		assert.equal(finalizationPatches(fixture).length, 1);
	} finally {
		await fixture.dispose();
	}
});

test("concurrent finalizers issue at most one PATCH", async () => {
	const fixture = await setupRun({ status: "completed" });
	try {
		const [left, right] = await Promise.all([
			fixture.finalizer.finalize(inputFor(fixture)),
			new EvaluationExperimentFinalizer(fixture.agentDir, fixture.runStore, fixture.snapshotStore).finalize(
				inputFor(fixture),
			),
		]);
		assert.ok([left, right].some((result) => result.kind === "confirmed"));
		assert.equal(finalizationPatches(fixture).length, 1);
		assert.equal(new Set(fixture.state.patchStatuses).size, 1);
	} finally {
		await fixture.dispose();
	}
});

test("finalization claim descriptor conflicts cannot be adopted", async () => {
	const fixture = await setupRun({ status: "completed" });
	try {
		assert.equal((await fixture.finalizer.finalize(inputFor(fixture))).kind, "confirmed");
		const [claim] = await finalizationClaims(fixture);
		assert.ok(claim);
		const claimPath = join(pathFor(fixture, "write-claims"), claim.fileName);
		const record: unknown = JSON.parse(await readFile(claimPath, "utf8"));
		assert.ok(isRecord(record) && isRecord(record.descriptor));
		record.descriptor.payloadHash = "d".repeat(64);
		await rm(join(pathFor(fixture, "write-claims"), claim.fileName.replace(".claim.json", ".confirmed.json")));
		await writeFile(claimPath, JSON.stringify(record), "utf8");
		await assert.rejects(
			new EvaluationExperimentFinalizer(fixture.agentDir, fixture.runStore, fixture.snapshotStore).reconcile(
				inputFor(fixture),
			),
			/conflict|descriptor/i,
		);
		assert.equal(finalizationPatches(fixture).length, 1);
	} finally {
		await fixture.dispose();
	}
});

test("reconcile rejects an already confirmed finalization claim with a different descriptor", async () => {
	const fixture = await setupRun({ status: "completed", parentStatus: "completed" });
	try {
		const intent = (
			await new EvaluationFinalizationStore(fixture.agentDir).createIntent(
				fixture.run,
				fixture.snapshot,
				fixture.remoteIntent,
				"completed",
			)
		).intent;
		const descriptor: EvaluationWriteDescriptor = {
			schemaVersion: 1,
			kind: "experiment_finalize",
			owner: { kind: "run", runId: fixture.run.runId },
			target: fixture.target,
			resourceId: intent.experimentId,
			payloadHash: "d".repeat(64),
		};
		const claims = new EvaluationWriteClaimStore(fixture.agentDir);
		assert.equal((await claims.claim(descriptor)).kind, "first_claim");
		await claims.confirm(descriptor);
		await assert.rejects(fixture.finalizer.reconcile(inputFor(fixture)), /descriptor|conflict/i);
		assert.equal(finalizationPatches(fixture).length, 0);
	} finally {
		await fixture.dispose();
	}
});

test("a local preparer claim error is preserved when the caller cancels", async () => {
	const fixture = await setupRun({ status: "completed" });
	const controller = new AbortController();
	const localError = new Error("fixture local claim read failure");
	const originalRead = EvaluationWriteClaimStore.prototype.read;
	EvaluationWriteClaimStore.prototype.read = async () => {
		controller.abort();
		throw localError;
	};
	try {
		await assert.rejects(
			fixture.finalizer.finalize(inputFor(fixture, controller.signal)),
			(error: unknown) => error === localError,
		);
		assert.deepEqual(await filesIn(pathFor(fixture, "finalizations")), []);
		assert.equal((await finalizationClaims(fixture)).length, 0);
		noRemoteMutations(fixture);
	} finally {
		EvaluationWriteClaimStore.prototype.read = originalRead;
		await fixture.dispose();
	}
});

test("read-only reconciliation can confirm an expired intent without another PATCH", async () => {
	const fixture = await setupRun({ status: "completed" });
	try {
		assert.equal((await fixture.finalizer.finalize(inputFor(fixture))).kind, "confirmed");
		await fixture.runStore.update(
			{ ...fixture.run, state: { kind: "interrupted", reason: "remote_results_unresolved" } },
			fixture.lease,
		);
		const originalNow = Date.now;
		Date.now = () => Date.parse(fixture.run.deadlineAt ?? "") + 1;
		try {
			assert.deepEqual(
				await new EvaluationExperimentFinalizer(
					fixture.agentDir,
					fixture.runStore,
					fixture.snapshotStore,
				).reconcile(inputFor(fixture)),
				{
					kind: "confirmed",
					experimentId: fixture.remoteIntent.experimentId,
					status: "completed",
				},
			);
		} finally {
			Date.now = originalNow;
		}
		assert.equal(finalizationPatches(fixture).length, 1);
	} finally {
		await fixture.dispose();
	}
});

test("a lease failure prevents preparation, intent, claim, and PATCH", async () => {
	const fixture = await setupRun({ status: "completed" });
	try {
		const foreignLease: EvaluationRunLease = { runId: fixture.run.runId, release: async () => undefined };
		await assert.rejects(
			fixture.finalizer.finalize(inputFor(fixture, new AbortController().signal, foreignLease)),
			/lease/i,
		);
		assert.equal(fixture.requests.length, 0);
		assert.deepEqual(await filesIn(pathFor(fixture, "finalizations")), []);
		assert.equal((await finalizationClaims(fixture)).length, 0);
	} finally {
		await fixture.dispose();
	}
});

test("cancellation after preparer or publisher return cannot create a finalization intent", async () => {
	for (const stage of ["preparer", "publisher"] as const) {
		const fixture = await setupRun({ status: "completed" });
		const controller = new AbortController();
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const originalPreparer = EvaluationExperimentPreparer.prototype.reconcile;
		const originalPublisher = EvaluationRunItemResultPublisher.prototype.reconcile;
		let paused = false;
		if (stage === "preparer") {
			EvaluationExperimentPreparer.prototype.reconcile = async function (input) {
				const result = await originalPreparer.call(this, input);
				if (!paused) {
					paused = true;
					reached.resolve();
					await release.promise;
				}
				return result;
			};
		} else {
			EvaluationRunItemResultPublisher.prototype.reconcile = async function (input) {
				const result = await originalPublisher.call(this, input);
				if (!paused) {
					paused = true;
					reached.resolve();
					await release.promise;
				}
				return result;
			};
		}
		try {
			const pending = fixture.finalizer.finalize(inputFor(fixture, controller.signal));
			await reached.promise;
			controller.abort();
			release.resolve();
			await assert.rejects(pending, /cancel|deadline/i);
			assert.deepEqual(await filesIn(pathFor(fixture, "finalizations")), []);
			assert.equal((await finalizationClaims(fixture)).length, 0);
			noRemoteMutations(fixture);
		} finally {
			release.resolve();
			EvaluationExperimentPreparer.prototype.reconcile = originalPreparer;
			EvaluationRunItemResultPublisher.prototype.reconcile = originalPublisher;
			await fixture.dispose();
		}
	}
});

test("deadline after preparer or publisher return prevents a new finalization intent", async () => {
	for (const stage of ["preparer", "publisher"] as const) {
		const fixture = await setupRun({ status: "completed" });
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const originalNow = Date.now;
		const originalPreparer = EvaluationExperimentPreparer.prototype.reconcile;
		const originalPublisher = EvaluationRunItemResultPublisher.prototype.reconcile;
		let paused = false;
		if (stage === "preparer") {
			EvaluationExperimentPreparer.prototype.reconcile = async function (input) {
				const result = await originalPreparer.call(this, input);
				if (!paused) {
					paused = true;
					reached.resolve();
					await release.promise;
				}
				return result;
			};
		} else {
			EvaluationRunItemResultPublisher.prototype.reconcile = async function (input) {
				const result = await originalPublisher.call(this, input);
				if (!paused) {
					paused = true;
					reached.resolve();
					await release.promise;
				}
				return result;
			};
		}
		try {
			const pending = fixture.finalizer.finalize(inputFor(fixture));
			await reached.promise;
			Date.now = () => Date.parse(fixture.run.deadlineAt ?? "") + 1;
			release.resolve();
			assert.deepEqual(await pending, { kind: "not_ready", reason: "deadline_expired" });
			assert.deepEqual(await filesIn(pathFor(fixture, "finalizations")), []);
			assert.equal((await finalizationClaims(fixture)).length, 0);
			noRemoteMutations(fixture);
		} finally {
			Date.now = originalNow;
			release.resolve();
			EvaluationExperimentPreparer.prototype.reconcile = originalPreparer;
			EvaluationRunItemResultPublisher.prototype.reconcile = originalPublisher;
			await fixture.dispose();
		}
	}
});

test("cancellation or deadline after intent creation preserves it without claiming or PATCH", async () => {
	const fixture = await setupRun({ status: "completed" });
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const controller = new AbortController();
	const originalCreate = EvaluationFinalizationStore.prototype.createIntent;
	EvaluationFinalizationStore.prototype.createIntent = async function (...args) {
		const result = await originalCreate.apply(this, args);
		reached.resolve();
		await release.promise;
		return result;
	};
	try {
		const pending = fixture.finalizer.finalize(inputFor(fixture, controller.signal));
		await reached.promise;
		controller.abort();
		release.resolve();
		assert.deepEqual(await pending, {
			kind: "outcome_unknown",
			experimentId: fixture.remoteIntent.experimentId,
			status: "completed",
		});
		assert.equal((await filesIn(pathFor(fixture, "finalizations"))).length, 1);
		assert.equal((await finalizationClaims(fixture)).length, 0);
		noRemoteMutations(fixture);
	} finally {
		release.resolve();
		EvaluationFinalizationStore.prototype.createIntent = originalCreate;
		await fixture.dispose();
	}
});

test("cancellation after first finalization claim keeps the claim and skips PATCH", async () => {
	const fixture = await setupRun({ status: "completed" });
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const controller = new AbortController();
	const originalClaim = EvaluationWriteClaimStore.prototype.claim;
	EvaluationWriteClaimStore.prototype.claim = async function (descriptor) {
		const result = await originalClaim.call(this, descriptor);
		if (descriptor.kind === "experiment_finalize" && result.kind === "first_claim") {
			reached.resolve();
			await release.promise;
		}
		return result;
	};
	try {
		const pending = fixture.finalizer.finalize(inputFor(fixture, controller.signal));
		await reached.promise;
		controller.abort();
		release.resolve();
		assert.deepEqual(await pending, {
			kind: "outcome_unknown",
			experimentId: fixture.remoteIntent.experimentId,
			status: "completed",
		});
		assert.equal((await finalizationClaims(fixture)).length, 1);
		assert.equal(finalizationPatches(fixture).length, 0);
	} finally {
		release.resolve();
		EvaluationWriteClaimStore.prototype.claim = originalClaim;
		await fixture.dispose();
	}
});

test("deadline after intent, claim, or final readback preserves all durable markers", async () => {
	for (const stage of ["intent", "claim", "readback"] as const) {
		const fixture = await setupRun({ status: "completed" });
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const originalNow = Date.now;
		const originalCreate = EvaluationFinalizationStore.prototype.createIntent;
		const originalClaim = EvaluationWriteClaimStore.prototype.claim;
		const originalReconcile = EvaluationExperimentPreparer.prototype.reconcile;
		let reads = 0;
		if (stage === "intent") {
			EvaluationFinalizationStore.prototype.createIntent = async function (...args) {
				const result = await originalCreate.apply(this, args);
				reached.resolve();
				await release.promise;
				return result;
			};
		} else if (stage === "claim") {
			EvaluationWriteClaimStore.prototype.claim = async function (descriptor) {
				const result = await originalClaim.call(this, descriptor);
				if (descriptor.kind === "experiment_finalize" && result.kind === "first_claim") {
					reached.resolve();
					await release.promise;
				}
				return result;
			};
		} else {
			EvaluationExperimentPreparer.prototype.reconcile = async function (input) {
				const result = await originalReconcile.call(this, input);
				reads++;
				if (reads === 3) {
					reached.resolve();
					await release.promise;
				}
				return result;
			};
		}
		try {
			const pending = fixture.finalizer.finalize(inputFor(fixture));
			await reached.promise;
			Date.now = () => Date.parse(fixture.run.deadlineAt ?? "") + 1;
			release.resolve();
			assert.deepEqual(await pending, {
				kind: "outcome_unknown",
				experimentId: fixture.remoteIntent.experimentId,
				status: "completed",
			});
			assert.equal((await filesIn(pathFor(fixture, "finalizations"))).length, 1);
			assert.equal((await finalizationClaims(fixture)).length, stage === "intent" ? 0 : 1);
			assert.equal(finalizationPatches(fixture).length, stage === "readback" ? 1 : 0);
			if (stage === "readback") {
				const [claim] = await finalizationClaims(fixture);
				assert.ok(claim);
				assert.equal(
					(await filesIn(pathFor(fixture, "write-claims"))).includes(
						claim.fileName.replace(".claim.json", ".confirmed.json"),
					),
					false,
				);
			}
		} finally {
			Date.now = originalNow;
			release.resolve();
			EvaluationFinalizationStore.prototype.createIntent = originalCreate;
			EvaluationWriteClaimStore.prototype.claim = originalClaim;
			EvaluationExperimentPreparer.prototype.reconcile = originalReconcile;
			await fixture.dispose();
		}
	}
});

test("cancellation after final readback cannot return confirmed before the marker", async () => {
	const fixture = await setupRun({ status: "completed" });
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const controller = new AbortController();
	const original = EvaluationExperimentPreparer.prototype.reconcile;
	let calls = 0;
	EvaluationExperimentPreparer.prototype.reconcile = async function (input) {
		const result = await original.call(this, input);
		calls++;
		if (calls === 3) {
			reached.resolve();
			await release.promise;
		}
		return result;
	};
	try {
		const pending = fixture.finalizer.finalize(inputFor(fixture, controller.signal));
		await reached.promise;
		controller.abort();
		release.resolve();
		assert.deepEqual(await pending, {
			kind: "outcome_unknown",
			experimentId: fixture.remoteIntent.experimentId,
			status: "completed",
		});
		const [claim] = await finalizationClaims(fixture);
		assert.ok(claim);
		assert.equal(
			(await filesIn(pathFor(fixture, "write-claims"))).includes(
				claim.fileName.replace(".claim.json", ".confirmed.json"),
			),
			false,
		);
	} finally {
		release.resolve();
		EvaluationExperimentPreparer.prototype.reconcile = original;
		await fixture.dispose();
	}
});

test("cancellation while local confirmation is pending stays unknown and later reconcile uses a fresh GET", async () => {
	const fixture = await setupRun({ status: "completed" });
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const controller = new AbortController();
	const originalConfirm = EvaluationWriteClaimStore.prototype.confirm;
	EvaluationWriteClaimStore.prototype.confirm = async function (descriptor) {
		const result = await originalConfirm.call(this, descriptor);
		if (descriptor.kind === "experiment_finalize") {
			reached.resolve();
			await release.promise;
		}
		return result;
	};
	try {
		const pending = fixture.finalizer.finalize(inputFor(fixture, controller.signal));
		await reached.promise;
		controller.abort();
		release.resolve();
		assert.deepEqual(await pending, {
			kind: "outcome_unknown",
			experimentId: fixture.remoteIntent.experimentId,
			status: "completed",
		});
		await fixture.runStore.update(
			{ ...fixture.run, state: { kind: "interrupted", reason: "remote_results_unresolved" } },
			fixture.lease,
		);
		const recovered = await new EvaluationExperimentFinalizer(
			fixture.agentDir,
			fixture.runStore,
			fixture.snapshotStore,
		).reconcile(inputFor(fixture));
		assert.deepEqual(recovered, {
			kind: "confirmed",
			experimentId: fixture.remoteIntent.experimentId,
			status: "completed",
		});
		assert.equal(finalizationPatches(fixture).length, 1);
	} finally {
		release.resolve();
		EvaluationWriteClaimStore.prototype.confirm = originalConfirm;
		await fixture.dispose();
	}
});

test("read-only reconciliation checks cancellation after GET and local confirmation", async () => {
	for (const stage of ["get", "confirm"] as const) {
		const fixture = await setupRun({ status: "completed" });
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const controller = new AbortController();
		const originalReconcile = EvaluationExperimentPreparer.prototype.reconcile;
		const originalConfirm = EvaluationWriteClaimStore.prototype.confirm;
		let paused = false;
		try {
			assert.equal((await fixture.finalizer.finalize(inputFor(fixture))).kind, "confirmed");
			const [claim] = await finalizationClaims(fixture);
			assert.ok(claim);
			if (stage === "confirm") {
				await rm(join(pathFor(fixture, "write-claims"), claim.fileName.replace(".claim.json", ".confirmed.json")));
			}
			if (stage === "get") {
				EvaluationExperimentPreparer.prototype.reconcile = async function (input) {
					const result = await originalReconcile.call(this, input);
					if (!paused) {
						paused = true;
						reached.resolve();
						await release.promise;
					}
					return result;
				};
			} else {
				EvaluationWriteClaimStore.prototype.confirm = async function (descriptor) {
					const result = await originalConfirm.call(this, descriptor);
					if (descriptor.kind === "experiment_finalize") {
						reached.resolve();
						await release.promise;
					}
					return result;
				};
			}
			const pending = new EvaluationExperimentFinalizer(
				fixture.agentDir,
				fixture.runStore,
				fixture.snapshotStore,
			).reconcile(inputFor(fixture, controller.signal));
			await reached.promise;
			controller.abort();
			release.resolve();
			assert.deepEqual(await pending, {
				kind: "outcome_unknown",
				experimentId: fixture.remoteIntent.experimentId,
				status: "completed",
			});
			assert.equal(finalizationPatches(fixture).length, 1);
			const recovered = await new EvaluationExperimentFinalizer(
				fixture.agentDir,
				fixture.runStore,
				fixture.snapshotStore,
			).reconcile(inputFor(fixture));
			assert.deepEqual(recovered, {
				kind: "confirmed",
				experimentId: fixture.remoteIntent.experimentId,
				status: "completed",
			});
			assert.equal(finalizationPatches(fixture).length, 1);
		} finally {
			release.resolve();
			EvaluationExperimentPreparer.prototype.reconcile = originalReconcile;
			EvaluationWriteClaimStore.prototype.confirm = originalConfirm;
			await fixture.dispose();
		}
	}
});

test("deadline after local confirmation remains unknown until a fresh read-only reconcile", async () => {
	const fixture = await setupRun({ status: "completed" });
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const originalNow = Date.now;
	const originalConfirm = EvaluationWriteClaimStore.prototype.confirm;
	EvaluationWriteClaimStore.prototype.confirm = async function (descriptor) {
		const result = await originalConfirm.call(this, descriptor);
		if (descriptor.kind === "experiment_finalize") {
			reached.resolve();
			await release.promise;
		}
		return result;
	};
	try {
		const pending = fixture.finalizer.finalize(inputFor(fixture));
		await reached.promise;
		Date.now = () => Date.parse(fixture.run.deadlineAt ?? "") + 1;
		release.resolve();
		assert.deepEqual(await pending, {
			kind: "outcome_unknown",
			experimentId: fixture.remoteIntent.experimentId,
			status: "completed",
		});
		Date.now = originalNow;
		await fixture.runStore.update(
			{ ...fixture.run, state: { kind: "interrupted", reason: "remote_results_unresolved" } },
			fixture.lease,
		);
		const recovered = await new EvaluationExperimentFinalizer(
			fixture.agentDir,
			fixture.runStore,
			fixture.snapshotStore,
		).reconcile(inputFor(fixture));
		assert.deepEqual(recovered, {
			kind: "confirmed",
			experimentId: fixture.remoteIntent.experimentId,
			status: "completed",
		});
		assert.equal(finalizationPatches(fixture).length, 1);
	} finally {
		Date.now = originalNow;
		release.resolve();
		EvaluationWriteClaimStore.prototype.confirm = originalConfirm;
		await fixture.dispose();
	}
});

test("a local claim failure prevents PATCH and a confirmation failure never reports success", async () => {
	const claimFailure = await setupRun({ status: "completed" });
	const originalClaim = EvaluationWriteClaimStore.prototype.claim;
	EvaluationWriteClaimStore.prototype.claim = async function (descriptor) {
		if (descriptor.kind === "experiment_finalize") throw new Error("fixture claim failure");
		return originalClaim.call(this, descriptor);
	};
	try {
		await assert.rejects(claimFailure.finalizer.finalize(inputFor(claimFailure)), /claim failure/i);
		assert.equal(finalizationPatches(claimFailure).length, 0);
	} finally {
		EvaluationWriteClaimStore.prototype.claim = originalClaim;
		await claimFailure.dispose();
	}

	const confirmFailure = await setupRun({ status: "completed" });
	const originalConfirm = EvaluationWriteClaimStore.prototype.confirm;
	EvaluationWriteClaimStore.prototype.confirm = async function (descriptor) {
		if (descriptor.kind === "experiment_finalize") throw new Error("fixture confirmation failure");
		return originalConfirm.call(this, descriptor);
	};
	try {
		await assert.rejects(confirmFailure.finalizer.finalize(inputFor(confirmFailure)), /confirmation failure/i);
		assert.equal(finalizationPatches(confirmFailure).length, 1);
		assert.equal((await finalizationClaims(confirmFailure)).length, 1);
	} finally {
		EvaluationWriteClaimStore.prototype.confirm = originalConfirm;
		await confirmFailure.dispose();
	}
});
