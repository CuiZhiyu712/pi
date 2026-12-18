import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { EvaluationComparisonReadError, EvaluationComparisonReader } from "../src/evaluation/comparison-service.ts";
import { type EvaluationRemoteRunIntent, EvaluationRemoteRunStore } from "../src/evaluation/remote-run-store.ts";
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

const workspace = "comparison-read-test";
const itemPrefix = "evaluation-comparison-service-";

interface FauxRequest {
	method: string;
	path: string;
	workspace: string | undefined;
	authorization: string | undefined;
}

interface FauxState {
	snapshot: EvaluationDatasetSnapshot | null;
	intents: EvaluationRemoteRunIntent[];
	requests: FauxRequest[];
	parentStatuses: Map<string, string>;
	missingParents: Set<string>;
	mutateExperiment: ((experiment: Record<string, unknown>) => Record<string, unknown>) | undefined;
	mutatePage: ((page: Record<string, unknown>) => unknown) | undefined;
	omitAssociations: Set<string>;
	beforeComparisonResponse: (() => Promise<void>) | undefined;
	comparisonBody: Buffer | undefined;
	comparisonResponses: Array<{ page: number; size: number; total: number; rowCount: number }>;
}

interface ComparisonFixture {
	agentDir: string;
	target: EvaluationTarget;
	snapshot: EvaluationDatasetSnapshot;
	runs: EvaluationRunRecord[];
	intents: EvaluationRemoteRunIntent[];
	requests: FauxRequest[];
	state: FauxState;
	runStore: EvaluationRunStore;
	close(): Promise<void>;
	setRunState(index: number, state: EvaluationRunState, itemStates?: readonly EvaluationRunItemState[]): Promise<void>;
}

function uuidV7(label: string): string {
	const suffix = createHash("sha256").update(label).digest("hex").slice(0, 12);
	return `20000000-0000-7000-8000-${suffix}`;
}

function uuidV4(label: string): string {
	const suffix = createHash("sha256").update(label).digest("hex").slice(0, 12);
	return `10000000-0000-4000-8000-${suffix}`;
}

function makeDraft(target: EvaluationTarget, itemCount: number): EvaluationDatasetSnapshotDraft {
	const itemIds = Array.from({ length: itemCount }, (_, index) => uuidV7(`dataset-item-${index}`));
	return {
		schemaVersion: 1,
		target,
		datasetId: uuidV7("dataset"),
		datasetName: "Comparison fixture dataset",
		projectId: uuidV7("project"),
		projectName: "Comparison fixture project",
		versionId: uuidV7("version"),
		versionHash: "fixed-version-hash",
		itemsTotal: itemCount,
		itemIds,
		items: itemIds.map((id, index) => ({
			id,
			data: { input: `private input ${index}`, expected_output: `private expected ${index}`, secret: "private" },
			validation: {
				kind: "valid",
				input: `private input ${index}`,
				expectedOutput: `private expected ${index}`,
			},
		})),
	};
}

async function startFixture(itemCount = 2, runCount = 1, leaveFirstRunPending = false): Promise<ComparisonFixture> {
	let snapshot: EvaluationDatasetSnapshot | null = null;
	const state: FauxState = {
		snapshot,
		intents: [],
		requests: [],
		parentStatuses: new Map(),
		missingParents: new Set(),
		mutateExperiment: undefined,
		mutatePage: undefined,
		omitAssociations: new Set(),
		beforeComparisonResponse: undefined,
		comparisonBody: undefined,
		comparisonResponses: [],
	};
	let baseUrl = "";
	const server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", baseUrl);
		state.requests.push({
			method: request.method ?? "",
			path: `${url.pathname}${url.search}`,
			workspace:
				typeof request.headers["comet-workspace"] === "string" ? request.headers["comet-workspace"] : undefined,
			authorization: request.headers.authorization,
		});
		void handleRequest(url, response, state).catch(() => {
			if (!response.headersSent) response.writeHead(500).end();
		});
	});
	await new Promise<void>((resolveListen, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolveListen);
	});
	const address = server.address() as AddressInfo;
	baseUrl = `http://127.0.0.1:${address.port}`;
	const target: EvaluationTarget = { url: baseUrl, workspace };
	let ownedAgentDir: string | undefined;
	try {
		const agentDir = await mkdtemp(join(tmpdir(), itemPrefix));
		ownedAgentDir = agentDir;
		const snapshotStore = new EvaluationSnapshotStore(join(agentDir, "snapshots"));
		snapshot = await snapshotStore.publish(makeDraft(target, itemCount));
		state.snapshot = snapshot;
		const runStore = new EvaluationRunStore(agentDir);
		const remoteStore = new EvaluationRemoteRunStore(agentDir);
		const runs: EvaluationRunRecord[] = [];
		const intents: EvaluationRemoteRunIntent[] = [];
		for (let index = 0; index < runCount; index++) {
			const pending = makeRun(index, snapshot);
			await runStore.create(pending);
			if (leaveFirstRunPending && index === 0) {
				runs.push(pending);
				continue;
			}
			const lease = await runStore.acquireLease(pending.runId);
			const running: EvaluationRunRecord = {
				...pending,
				deadlineAt: new Date(Date.now() + 10 * 60_000).toISOString(),
				state: { kind: "running" },
			};
			await runStore.update(running, lease);
			const intent = await remoteStore.createIntent(running, snapshot, target);
			await lease.release();
			runs.push(running);
			intents.push(intent.intent);
		}
		state.intents = intents;
		return {
			agentDir,
			target,
			snapshot,
			runs,
			intents,
			requests: state.requests,
			state,
			runStore,
			async setRunState(index, nextState, itemStates) {
				const current = runs[index];
				assert.ok(current);
				const nextItems = current.items.map((item, itemIndex) => ({
					sampleId: item.sampleId,
					state: itemStates?.[itemIndex] ?? item.state,
				}));
				const next = { ...current, state: nextState, items: nextItems };
				const lease = await runStore.acquireLease(current.runId);
				try {
					await runStore.update(next, lease);
					runs[index] = next;
				} finally {
					await lease.release();
				}
			},
			async close() {
				server.closeAllConnections();
				await new Promise<void>((resolveClose, reject) => {
					server.close((error) => (error ? reject(error) : resolveClose()));
				});
				await removeOwnedDirectory(agentDir);
			},
		};
	} catch (error) {
		server.closeAllConnections();
		await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
		if (ownedAgentDir) await removeOwnedDirectory(ownedAgentDir);
		throw error;
	}
}

function makeRun(index: number, snapshot: EvaluationDatasetSnapshot): EvaluationRunRecord {
	return {
		schemaVersion: 1,
		runId: uuidV4(`run-${index}`),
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
		createdAt: "2026-12-06T00:00:00.000Z",
		deadlineAt: null,
		state: { kind: "pending" },
		items: snapshot.itemIds.map((sampleId) => ({ sampleId, state: { kind: "pending" } })),
	};
}

function scoredStates(count: number): EvaluationRunItemState[] {
	return Array.from({ length: count }, (_, index) => ({
		kind: "scored" as const,
		output: `local output ${index}`,
		score: 1 as const,
		durationMs: 1,
	}));
}

async function handleRequest(url: URL, response: ServerResponse, state: FauxState): Promise<void> {
	const parentMatch = /^\/api\/v1\/private\/experiments\/([^/]+)$/.exec(url.pathname);
	if (parentMatch) {
		const experimentId = parentMatch[1] ?? "";
		const intent = state.intents.find((entry) => entry.experimentId === experimentId);
		if (!intent || state.missingParents.has(experimentId)) {
			sendJson(response, 404, {});
			return;
		}
		const metadata = {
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
		const experiment: Record<string, unknown> = {
			id: intent.experimentId,
			name: intent.experimentName,
			dataset_id: intent.datasetId,
			dataset_name: intent.datasetName,
			dataset_version_id: intent.versionId,
			project_id: intent.projectId,
			status: state.parentStatuses.get(experimentId) ?? "running",
			metadata,
			private_wire_value: "must not escape",
		};
		sendJson(response, 200, state.mutateExperiment?.(experiment) ?? experiment);
		return;
	}
	if (url.pathname === `/api/v1/private/datasets/${state.snapshot?.datasetId}/items/experiments/items`) {
		await state.beforeComparisonResponse?.();
		if (state.comparisonBody) {
			response.writeHead(200, { "content-type": "application/json" }).end(state.comparisonBody);
			return;
		}
		const snapshot = state.snapshot;
		if (!snapshot) throw new Error("Snapshot fixture is unavailable");
		const experimentIds = JSON.parse(url.searchParams.get("experiment_ids") ?? "null") as unknown;
		assert.ok(Array.isArray(experimentIds));
		const intents = experimentIds.map((experimentId) => {
			const intent = state.intents.find((entry) => entry.experimentId === experimentId);
			if (!intent) throw new Error("Unknown experiment in request");
			return intent;
		});
		const rows = snapshot.items.flatMap((item, itemIndex) => {
			const experimentItems = intents
				.filter((intent) => !state.omitAssociations.has(`${intent.runId}:${item.id}`))
				.map((intent) => ({
					id: intent.items[itemIndex]?.experimentItemId,
					experiment_id: intent.experimentId,
					dataset_item_id: item.id,
					trace_id: intent.items[itemIndex]?.traceId,
					feedback_scores: [{ name: "exact_match", value: 0.99 }],
				}));
			return experimentItems.length === 0 ? [] : [{ id: item.id, experiment_items: experimentItems }];
		});
		const page = Number(url.searchParams.get("page"));
		const size = Number(url.searchParams.get("size"));
		const value = {
			content: rows.slice((page - 1) * size, page * size),
			page,
			size,
			total: rows.length,
			private_wire_value: "must not escape",
		};
		state.comparisonResponses.push({ page, size, total: rows.length, rowCount: value.content.length });
		sendJson(response, 200, state.mutatePage?.(value) ?? value);
		return;
	}
	response.writeHead(404).end();
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
	response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
}

async function fileBytes(root: string): Promise<Map<string, Buffer>> {
	const files = new Map<string, Buffer>();
	const visit = async (directory: string): Promise<void> => {
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			const path = join(directory, entry.name);
			if (entry.isDirectory()) await visit(path);
			else if (entry.isFile()) files.set(path.slice(root.length), await readFile(path));
		}
	};
	await visit(root);
	return files;
}

async function removeOwnedDirectory(path: string): Promise<void> {
	const resolved = resolve(path);
	assert.equal(dirname(resolved), resolve(tmpdir()));
	assert.ok(basename(resolved).startsWith(itemPrefix));
	await rm(resolved, { recursive: true, force: true });
}

function assertReadError(
	error: unknown,
	code: "not_ready" | "recovery_required",
): asserts error is EvaluationComparisonReadError {
	assert.ok(error instanceof EvaluationComparisonReadError);
	assert.equal(error.code, code);
}

test("reads a single bound comparison with GET-only requests and leaves local records unchanged", async () => {
	const fixture = await startFixture(3);
	try {
		fixture.state.omitAssociations.add(`${fixture.runs[0]?.runId}:${fixture.snapshot.itemIds[1]}`);
		fixture.state.parentStatuses.set(fixture.intents[0]!.experimentId, "completed");
		await fixture.setRunState(0, { kind: "completed" }, [
			{ kind: "scored", output: "local zero", score: 0, durationMs: 4 },
			{ kind: "task_failed", code: "invalid_input", durationMs: 2 },
			{ kind: "scored", output: "local one", score: 1, durationMs: 3 },
		]);
		const before = await fileBytes(fixture.agentDir);
		const reader = new EvaluationComparisonReader(fixture.agentDir, fixture.target);
		const result = await reader.compare(
			{ kind: "single", runId: fixture.runs[0]!.runId },
			new AbortController().signal,
		);
		const after = await fileBytes(fixture.agentDir);
		assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort());
		for (const [path, bytes] of before) assert.deepEqual(after.get(path), bytes);
		assert.equal(result.kind, "comparison");
		assert.equal(result.remoteCompletion, "not_asserted");
		assert.deepEqual(result.parents, [
			{ runId: fixture.runs[0]!.runId, experimentId: fixture.intents[0]!.experimentId, status: "completed" },
		]);
		assert.deepEqual(result.comparison.columns[0], {
			runId: fixture.runs[0]!.runId,
			experimentId: fixture.intents[0]!.experimentId,
			aggregate: { kind: "completed" },
			accuracy: 0.5,
			scoredCount: 2,
			errorCount: 1,
			cancelledCount: 0,
			interruptedCount: 0,
			pendingCount: 0,
			runningCount: 0,
		});
		assert.equal(result.comparison.rows[0]?.cells[0]?.state.kind, "scored");
		assert.equal(result.comparison.rows[0]?.cells[0]?.association, "matched");
		assert.equal(result.comparison.rows[1]?.cells[0]?.association, "missing");
		assert.equal(result.comparison.rows[1]?.cells[0]?.state.kind, "task_failed");
		assert.equal(Object.hasOwn(result, "experiment"), false);
		assert.equal(Object.hasOwn(result.parents[0] ?? {}, "private_wire_value"), false);
		assert.equal(
			result.comparison.rows.some((row) => Object.hasOwn(row, "private_wire_value")),
			false,
		);
		assert.deepEqual(
			fixture.requests.map((request) => request.method),
			["GET", "GET"],
		);
		assert.ok(fixture.requests.every((request) => request.workspace === workspace));
		assert.ok(fixture.requests.every((request) => request.authorization === undefined));
	} finally {
		await fixture.close();
	}
});

test("keeps pair order and fetches exactly the bounded consecutive pages", async () => {
	const fixture = await startFixture(200, 2);
	try {
		await fixture.setRunState(0, { kind: "completed" }, scoredStates(200));
		await fixture.setRunState(1, { kind: "completed" }, scoredStates(200));
		const reader = new EvaluationComparisonReader(fixture.agentDir, fixture.target);
		const result = await reader.compare(
			{ kind: "pair", leftRunId: fixture.runs[1]!.runId, rightRunId: fixture.runs[0]!.runId },
			new AbortController().signal,
		);
		assert.deepEqual(
			result.comparison.columns.map((column) => column.runId),
			[fixture.runs[1]!.runId, fixture.runs[0]!.runId],
		);
		assert.deepEqual(
			result.parents.map((parent) => parent.experimentId),
			[fixture.intents[1]!.experimentId, fixture.intents[0]!.experimentId],
		);
		assert.equal(fixture.requests.length, 10);
		assert.deepEqual(
			fixture.requests.map((request) => new URL(request.path, fixture.target.url).searchParams.get("page")),
			[null, null, "1", "2", "3", "4", "5", "6", "7", "8"],
		);
		assert.ok(fixture.requests.every((request) => request.method === "GET"));
		const pages = fixture.requests.slice(2).map((request) => new URL(request.path, fixture.target.url));
		for (const page of pages) {
			assert.equal(page.searchParams.get("size"), "25");
			assert.equal(
				page.searchParams.get("experiment_ids"),
				JSON.stringify([fixture.intents[1]!.experimentId, fixture.intents[0]!.experimentId]),
			);
			assert.equal(page.searchParams.has("dataset_versions"), false);
		}
		assert.equal(result.comparison.rows.length, 200);
	} finally {
		await fixture.close();
	}
});

test("fetches one full 25-row page and two pages at the 26-row boundary", async () => {
	for (const itemCount of [25, 26]) {
		const fixture = await startFixture(itemCount);
		try {
			await fixture.setRunState(0, { kind: "completed" }, scoredStates(itemCount));
			const result = await new EvaluationComparisonReader(fixture.agentDir, fixture.target).compare(
				{ kind: "single", runId: fixture.runs[0]!.runId },
				new AbortController().signal,
			);
			assert.equal(fixture.requests[0]?.path, `/api/v1/private/experiments/${fixture.intents[0]!.experimentId}`);
			const pages = fixture.requests.slice(1).map((request) => new URL(request.path, fixture.target.url));
			assert.ok(pages.every((page) => page.pathname.endsWith("/items/experiments/items")));
			assert.equal(pages.length, itemCount === 25 ? 1 : 2);
			assert.deepEqual(
				pages.map((page) => page.searchParams.get("page")),
				itemCount === 25 ? ["1"] : ["1", "2"],
			);
			assert.ok(pages.every((page) => page.searchParams.get("size") === "25"));
			assert.deepEqual(
				fixture.state.comparisonResponses,
				itemCount === 25
					? [{ page: 1, size: 25, total: 25, rowCount: 25 }]
					: [
							{ page: 1, size: 25, total: 26, rowCount: 25 },
							{ page: 2, size: 25, total: 26, rowCount: 1 },
						],
			);
			assert.equal(result.comparison.rows.length, itemCount);
		} finally {
			await fixture.close();
		}
	}
});

test("keeps unmatched local rows when the remote comparison total is zero", async () => {
	const fixture = await startFixture(2);
	try {
		await fixture.setRunState(0, { kind: "completed" }, scoredStates(2));
		for (const itemId of fixture.snapshot.itemIds)
			fixture.state.omitAssociations.add(`${fixture.runs[0]!.runId}:${itemId}`);
		const result = await new EvaluationComparisonReader(fixture.agentDir, fixture.target).compare(
			{ kind: "single", runId: fixture.runs[0]!.runId },
			new AbortController().signal,
		);
		assert.equal(fixture.requests.length, 2);
		assert.equal(result.comparison.rows.length, 2);
		assert.deepEqual(
			result.comparison.rows.map((row) => row.cells[0]?.association),
			["missing", "missing"],
		);
		assert.equal(result.comparison.columns[0]?.accuracy, 1);
	} finally {
		await fixture.close();
	}
});

test("rejects malformed selection, missing records, wrong target and active runs before HTTP", async () => {
	const fixture = await startFixture();
	try {
		const reader = new EvaluationComparisonReader(fixture.agentDir, fixture.target);
		await assert.rejects(
			reader.compare(
				{ kind: "pair", leftRunId: fixture.runs[0]!.runId, rightRunId: fixture.runs[0]!.runId },
				new AbortController().signal,
			),
		);
		await assert.rejects(reader.compare({ kind: "single", runId: "not-a-uuid" }, new AbortController().signal));
		await assert.rejects(reader.compare({ kind: "single", runId: uuidV4("missing") }, new AbortController().signal));
		const wrongTargetReader = new EvaluationComparisonReader(fixture.agentDir, {
			url: fixture.target.url,
			workspace: "other-workspace",
		});
		await assert.rejects(
			wrongTargetReader.compare({ kind: "single", runId: fixture.runs[0]!.runId }, new AbortController().signal),
		);
		const cancelled = new AbortController();
		cancelled.abort();
		await assert.rejects(reader.compare({ kind: "single", runId: fixture.runs[0]!.runId }, cancelled.signal));
		await assert.rejects(
			reader.compare({ kind: "single", runId: fixture.runs[0]!.runId }, new AbortController().signal),
			(error: unknown) => {
				assertReadError(error, "not_ready");
				return true;
			},
		);
		assert.equal(fixture.requests.length, 0);
	} finally {
		await fixture.close();
	}

	const pendingFixture = await startFixture(1, 1, true);
	try {
		await assert.rejects(
			new EvaluationComparisonReader(pendingFixture.agentDir, pendingFixture.target).compare(
				{ kind: "single", runId: pendingFixture.runs[0]!.runId },
				new AbortController().signal,
			),
			(error: unknown) => {
				assertReadError(error, "not_ready");
				return true;
			},
		);
		assert.equal(pendingFixture.requests.length, 0);
	} finally {
		await pendingFixture.close();
	}
});

test("preflights every selected run before reading either remote parent", async () => {
	const fixture = await startFixture(1, 2);
	try {
		await fixture.setRunState(0, { kind: "completed" }, scoredStates(1));
		await assert.rejects(
			new EvaluationComparisonReader(fixture.agentDir, fixture.target).compare(
				{ kind: "pair", leftRunId: fixture.runs[0]!.runId, rightRunId: fixture.runs[1]!.runId },
				new AbortController().signal,
			),
			(error: unknown) => {
				assertReadError(error, "not_ready");
				return true;
			},
		);
		assert.equal(fixture.requests.length, 0);
	} finally {
		await fixture.close();
	}
});

test("returns partial matrices for failed, cancelled and interrupted runs", async () => {
	for (const scenario of [
		{
			state: { kind: "failed", code: "provider_failed" } as const,
			item: { kind: "infrastructure_failed", code: "provider_failed" } as const,
			parentStatus: "failed",
		},
		{ state: { kind: "cancelled" } as const, item: { kind: "cancelled" } as const, parentStatus: "cancelled" },
		{
			state: { kind: "interrupted", reason: "process_restarted" } as const,
			item: { kind: "interrupted", reason: "process_restarted" } as const,
			parentStatus: "running",
		},
	]) {
		const fixture = await startFixture(1);
		try {
			await fixture.setRunState(0, scenario.state, [scenario.item]);
			fixture.state.parentStatuses.set(fixture.intents[0]!.experimentId, scenario.parentStatus);
			const result = await new EvaluationComparisonReader(fixture.agentDir, fixture.target).compare(
				{ kind: "single", runId: fixture.runs[0]!.runId },
				new AbortController().signal,
			);
			assert.deepEqual(result.comparison.columns[0]?.aggregate, scenario.state);
			assert.equal(result.comparison.rows[0]?.cells[0]?.state.kind, scenario.item.kind);
			assert.equal(result.parents[0]?.status, scenario.parentStatus);
			assert.equal(result.remoteCompletion, "not_asserted");
		} finally {
			await fixture.close();
		}
	}
});

test("uses the latest ready local record after remote reads finish", async () => {
	const fixture = await startFixture(1);
	try {
		await fixture.setRunState(0, { kind: "completed" }, [
			{ kind: "scored", output: "before read", score: 1, durationMs: 1 },
		]);
		fixture.state.beforeComparisonResponse = async () => {
			await fixture.setRunState(0, { kind: "failed", code: "provider_failed" }, [
				{ kind: "infrastructure_failed", code: "provider_failed", durationMs: 2 },
			]);
		};
		const result = await new EvaluationComparisonReader(fixture.agentDir, fixture.target).compare(
			{ kind: "single", runId: fixture.runs[0]!.runId },
			new AbortController().signal,
		);
		assert.deepEqual(result.comparison.columns[0]?.aggregate, { kind: "failed", code: "provider_failed" });
		assert.deepEqual(result.comparison.rows[0]?.cells[0]?.state, {
			kind: "infrastructure_failed",
			code: "provider_failed",
			durationMs: 2,
		});
	} finally {
		await fixture.close();
	}
});

test("rejects parent 404, wrong identity, unowned metadata and unknown status", async () => {
	for (const scenario of ["missing", "name", "dataset", "version", "project", "metadata", "status"] as const) {
		const fixture = await startFixture();
		try {
			await fixture.setRunState(0, { kind: "completed" }, scoredStates(fixture.snapshot.itemsTotal));
			const intent = fixture.intents[0]!;
			if (scenario === "missing") fixture.state.missingParents.add(intent.experimentId);
			if (scenario === "name") fixture.state.mutateExperiment = (value) => ({ ...value, name: "wrong experiment" });
			if (scenario === "dataset")
				fixture.state.mutateExperiment = (value) => ({ ...value, dataset_id: uuidV7("wrong-dataset") });
			if (scenario === "version")
				fixture.state.mutateExperiment = (value) => ({ ...value, dataset_version_id: uuidV7("wrong-version") });
			if (scenario === "project")
				fixture.state.mutateExperiment = (value) => ({ ...value, project_id: uuidV7("wrong-project") });
			if (scenario === "metadata")
				fixture.state.mutateExperiment = (value) => ({
					...value,
					metadata: { personal_agent: { run_id: "other" } },
				});
			if (scenario === "status") fixture.state.mutateExperiment = (value) => ({ ...value, status: "unknown" });
			await assert.rejects(
				new EvaluationComparisonReader(fixture.agentDir, fixture.target).compare(
					{ kind: "single", runId: fixture.runs[0]!.runId },
					new AbortController().signal,
				),
				(error: unknown) => {
					assertReadError(error, "not_ready");
					return true;
				},
			);
			assert.equal(fixture.requests.length, 1);
		} finally {
			await fixture.close();
		}
	}
});

test("rejects invalid page budgets before requesting later pages", async () => {
	for (const total of [-1, 201, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
		const fixture = await startFixture(200);
		try {
			await fixture.setRunState(0, { kind: "completed" }, scoredStates(200));
			fixture.state.mutatePage = (page) => ({ ...page, total });
			await assert.rejects(
				new EvaluationComparisonReader(fixture.agentDir, fixture.target).compare(
					{ kind: "single", runId: fixture.runs[0]!.runId },
					new AbortController().signal,
				),
				(error: unknown) => {
					assertReadError(error, "not_ready");
					return true;
				},
			);
			assert.equal(fixture.requests.length, 2);
		} finally {
			await fixture.close();
		}
	}
});

test("stops on a changing page total and rejects an unknown association", async () => {
	for (const scenario of ["changing_total", "unknown_association"] as const) {
		const fixture = await startFixture(scenario === "changing_total" ? 51 : 2);
		try {
			await fixture.setRunState(0, { kind: "completed" }, scoredStates(fixture.snapshot.itemsTotal));
			if (scenario === "changing_total") {
				fixture.state.mutatePage = (page) => (page.page === 2 ? { ...page, total: 50 } : page);
			} else {
				fixture.state.mutatePage = (page) => {
					const content = page.content;
					assert.ok(Array.isArray(content));
					const first = content[0];
					assert.ok(first !== null && typeof first === "object");
					const row = first as Record<string, unknown>;
					const experimentItems = row.experiment_items;
					assert.ok(Array.isArray(experimentItems));
					const association = experimentItems[0];
					assert.ok(association !== null && typeof association === "object");
					return {
						...page,
						content: [
							{
								...row,
								experiment_items: [
									{ ...(association as Record<string, unknown>), experiment_id: uuidV7("unknown-experiment") },
								],
							},
							...content.slice(1),
						],
					};
				};
			}
			await assert.rejects(
				new EvaluationComparisonReader(fixture.agentDir, fixture.target).compare(
					{ kind: "single", runId: fixture.runs[0]!.runId },
					new AbortController().signal,
				),
				(error: unknown) => {
					assertReadError(error, "not_ready");
					return true;
				},
			);
			assert.equal(fixture.requests.length, scenario === "changing_total" ? 3 : 2);
		} finally {
			await fixture.close();
		}
	}
});

test("checks for a newly acquired lease after remote reads and reports recovery without its path", async () => {
	const fixture = await startFixture(1);
	let lease: EvaluationRunLease | undefined;
	try {
		await fixture.setRunState(0, { kind: "completed" }, scoredStates(1));
		fixture.state.beforeComparisonResponse = async () => {
			lease = await fixture.runStore.acquireLease(fixture.runs[0]!.runId);
		};
		await assert.rejects(
			new EvaluationComparisonReader(fixture.agentDir, fixture.target).compare(
				{ kind: "single", runId: fixture.runs[0]!.runId },
				new AbortController().signal,
			),
			(error: unknown) => {
				assertReadError(error, "recovery_required");
				assert.equal(error.message.includes(fixture.agentDir), false);
				return true;
			},
		);
	} finally {
		await lease?.release();
		await fixture.close();
	}
});

test("cancellation and the overall deadline stop after the active request", async (t) => {
	const fixture = await startFixture(26);
	const requestArrived = Promise.withResolvers<void>();
	const releaseResponse = Promise.withResolvers<void>();
	const controller = new AbortController();
	try {
		await fixture.setRunState(0, { kind: "completed" }, scoredStates(26));
		fixture.state.beforeComparisonResponse = async () => {
			requestArrived.resolve();
			await releaseResponse.promise;
		};
		const operation = new EvaluationComparisonReader(fixture.agentDir, fixture.target).compare(
			{ kind: "single", runId: fixture.runs[0]!.runId },
			controller.signal,
		);
		await requestArrived.promise;
		controller.abort();
		releaseResponse.resolve();
		await assert.rejects(operation);
		assert.equal(fixture.requests.length, 2);
	} finally {
		releaseResponse.resolve();
		await fixture.close();
	}

	const deadlineFixture = await startFixture(26);
	try {
		await deadlineFixture.setRunState(0, { kind: "completed" }, scoredStates(26));
		const originalNow = Date.now;
		let now = originalNow();
		t.mock.method(Date, "now", () => now);
		deadlineFixture.state.beforeComparisonResponse = async () => {
			now = originalNow() + 60_001;
		};
		await assert.rejects(
			new EvaluationComparisonReader(deadlineFixture.agentDir, deadlineFixture.target).compare(
				{ kind: "single", runId: deadlineFixture.runs[0]!.runId },
				new AbortController().signal,
			),
			(error: unknown) => {
				assertReadError(error, "not_ready");
				return true;
			},
		);
		assert.equal(deadlineFixture.requests.length, 2);
	} finally {
		t.mock.restoreAll();
		await deadlineFixture.close();
	}
});

test("rejects a response larger than the shared Opik client limit", async () => {
	const fixture = await startFixture(1);
	try {
		await fixture.setRunState(0, { kind: "completed" }, scoredStates(1));
		fixture.state.comparisonBody = Buffer.alloc(4 * 1024 * 1024 + 1, 32);
		await assert.rejects(
			new EvaluationComparisonReader(fixture.agentDir, fixture.target).compare(
				{ kind: "single", runId: fixture.runs[0]!.runId },
				new AbortController().signal,
			),
			/size limit/i,
		);
		assert.equal(fixture.requests.length, 2);
	} finally {
		await fixture.close();
	}
});
