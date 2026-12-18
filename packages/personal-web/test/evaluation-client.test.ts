// Exercises the independent E1 evaluation browser controller and safe panel DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import type {
	EvaluationConfigurationStatus,
	EvaluationDatasetCatalogEntry,
	EvaluationDatasetVersion,
	EvaluationRunDetail,
	EvaluationRunSummary,
	EvaluationSnapshotView,
	EvaluationStartRequest,
	StoredEvaluationTaskSet,
} from "../src/evaluation/api-types.ts";
import type { EvaluationComparisonReadResult } from "../src/evaluation/comparison-service.ts";
import type { EvaluationTaskSetPublicationResult } from "../src/evaluation/publication.ts";
import type { EvaluationPublicationPreview } from "../src/evaluation/publication-service.ts";
import {
	EvaluationPanelController,
	type EvaluationStartStorage,
	mountEvaluationPanel,
} from "../src/evaluation-client.ts";

const datasetId = "11111111-1111-7111-8111-111111111111";
const versionId = "22222222-2222-7222-8222-222222222222";
const snapshotId = "a".repeat(64);
const taskSetId = "b".repeat(64);
const runId = "33333333-3333-4333-8333-333333333333";
const target = { url: "http://127.0.0.1:5173", workspace: "agent" };

const configured: EvaluationConfigurationStatus = {
	kind: "configured",
	target,
	publicationProjectName: "agent-evaluations",
};

const catalogEntry: EvaluationDatasetCatalogEntry = { id: datasetId, name: "manual-set", projectId: null };
const version: EvaluationDatasetVersion = {
	id: versionId,
	datasetId,
	versionHash: "12345678",
	versionName: "v1",
	itemsTotal: 1,
};

const snapshot: EvaluationSnapshotView = {
	schemaVersion: 1,
	snapshotId,
	contentHash: "c".repeat(64),
	target,
	datasetId,
	datasetName: "manual-set",
	projectId: "44444444-4444-7444-8444-444444444444",
	projectName: "agent-evaluations",
	versionId,
	versionHash: "12345678",
	itemsTotal: 1,
	items: [{ sampleId: "sample-1", validation: { kind: "valid", input: "prompt", expectedOutput: "gold" } }],
};

const summary: EvaluationRunSummary = {
	kind: "ready",
	runId,
	snapshotId,
	contentHash: snapshot.contentHash,
	target,
	datasetId,
	datasetName: snapshot.datasetName,
	projectId: snapshot.projectId,
	projectName: snapshot.projectName,
	versionId,
	versionHash: version.versionHash,
	runner: { kind: "pi-sdk-faux", version: 1 },
	evaluator: { kind: "exact_match", version: 1 },
	createdAt: "2026-12-07T00:00:00.000Z",
	deadlineAt: "2026-12-07T01:00:00.000Z",
	state: { kind: "completed" },
	counts: {
		pending: 0,
		running: 0,
		scored: 1,
		task_failed: 0,
		infrastructure_failed: 0,
		cancelled: 0,
		interrupted: 0,
	},
	accuracy: 0,
};

const detail: EvaluationRunDetail = {
	summary,
	items: [
		{
			sampleId: "sample-1",
			validation: { kind: "valid", input: "prompt", expectedOutput: "gold" },
			state: {
				kind: "scored",
				output: "different",
				score: 0,
				durationMs: 25.125,
				startedAt: "2026-12-07T00:00:01.000Z",
			},
		},
	],
};

const storedTaskSet: StoredEvaluationTaskSet = {
	schemaVersion: 1,
	name: "manual cases",
	samples: [{ sampleId: "case-1", input: "hello", expectedOutput: "" }],
	taskSetId,
	contentHash: taskSetId,
};

const publicationPreview: EvaluationPublicationPreview = {
	consentId: "d".repeat(64),
	target,
	projectName: configured.publicationProjectName,
	taskSet: storedTaskSet,
};

function response(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
}

type Reply = Response | Promise<Response> | Error;

function memoryStorage(
	initial: string | null = null,
	events: string[] = [],
): EvaluationStartStorage & {
	values: Map<string, string>;
} {
	const values = new Map<string, string>();
	if (initial !== null) values.set("personal-agent:evaluation:pending-start:v1", initial);
	return {
		values,
		getItem(key) {
			return values.get(key) ?? null;
		},
		setItem(key, value) {
			events.push("storage:set");
			values.set(key, value);
		},
		removeItem(key) {
			events.push("storage:remove");
			values.delete(key);
		},
	};
}

function setup(replies: Reply[] = [], storage: EvaluationStartStorage = memoryStorage(), events: string[] = []) {
	const calls: { path: string; method: string; body: unknown; signal: AbortSignal | undefined }[] = [];
	const transport: typeof fetch = async (input, init) => {
		const rawBody = init?.body;
		const call = {
			path: String(input),
			method: init?.method ?? "GET",
			body: rawBody === undefined ? undefined : (JSON.parse(String(rawBody)) as unknown),
			signal: init?.signal ?? undefined,
		};
		calls.push(call);
		events.push(`fetch:${call.method}:${call.path}`);
		const reply = replies.shift();
		assert.ok(reply, `Unexpected HTTP request: ${call.method} ${call.path}`);
		if (reply instanceof Error) throw reply;
		return reply;
	};
	const controller = new EvaluationPanelController(() => {}, storage, transport);
	return { controller, calls, replies, storage, events };
}

async function chooseFixedSnapshot(controller: EvaluationPanelController, replies: Reply[]): Promise<void> {
	replies.push(response(configured), response([catalogEntry]), response([summary]));
	await controller.refresh();
	replies.push(response([version]));
	await controller.selectDataset(datasetId);
	await controller.selectVersion(versionId);
	replies.push(response(snapshot));
	await controller.preflight();
}

test("starts without an implicit dataset or snapshot", () => {
	const { controller } = setup();
	assert.equal(controller.canPreflight, false);
	assert.equal(controller.canStart, false);
	assert.equal(controller.state.selectedDatasetId, undefined);
	assert.equal(controller.state.selectedVersionId, undefined);
});

test("calls the injected fetch transport as an ordinary function", async () => {
	const calls: string[] = [];
	const transport: typeof fetch = function (this: unknown, input: RequestInfo | URL): Promise<Response> {
		const path = String(input);
		calls.push(path);
		if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
		if (path === "/api/evaluations/status") return Promise.resolve(response({ kind: "disabled" }));
		if (path === "/api/evaluations/catalog") return Promise.resolve(response([]));
		return Promise.resolve(response([]));
	};
	const controller = new EvaluationPanelController(() => {}, memoryStorage(), transport);
	await controller.refresh();
	assert.deepEqual(calls, ["/api/evaluations/status", "/api/evaluations/catalog", "/api/evaluations/runs"]);
});

test("refresh keeps local history when catalog fails, then requires explicit fixed-version preflight", async () => {
	const { controller, calls, replies } = setup([
		response(configured),
		response({ error: "catalog unavailable" }, 503),
		response([summary]),
	]);
	await controller.refresh();
	assert.equal(controller.state.configuration?.kind, "configured");
	assert.deepEqual(controller.state.summaries, [summary]);
	assert.equal(controller.state.catalogLoaded, false);
	assert.equal(controller.canStart, false);

	replies.push(response(configured), response([catalogEntry]), response([summary]));
	await controller.refresh();
	replies.push(response([version]));
	await controller.selectDataset(datasetId);
	assert.equal(controller.state.selectedVersionId, undefined);
	assert.equal(controller.canPreflight, false);
	assert.deepEqual(calls.at(-1), {
		path: `/api/evaluations/versions?datasetId=${datasetId}`,
		method: "GET",
		body: undefined,
		signal: calls.at(-1)?.signal,
	});
	await controller.selectVersion(versionId);
	assert.equal(controller.canStart, false);
	replies.push(response(snapshot));
	await controller.preflight();
	assert.equal(controller.state.snapshot?.versionId, versionId);
	assert.equal(controller.canStart, true);
	assert.equal(
		calls.some((call) => call.path.includes("latest")),
		false,
	);
});

test("manual task sets distinguish a missing expected value from an explicitly empty answer", async () => {
	const { controller, calls, replies } = setup();
	controller.setDraftName("manual cases");
	controller.setDraftSample(0, "sampleId", "case-1");
	controller.setDraftSample(0, "input", "hello");
	assert.equal(controller.canSaveTaskSet, false);
	controller.markDraftExpectedOutputEmpty(0);
	assert.equal(controller.canSaveTaskSet, true);
	replies.push(response(storedTaskSet));
	await controller.saveTaskSet();
	assert.deepEqual(calls.at(-1), {
		path: "/api/evaluations/task-sets",
		method: "POST",
		body: {
			schemaVersion: 1,
			name: "manual cases",
			samples: [{ sampleId: "case-1", input: "hello", expectedOutput: "" }],
		},
		signal: undefined,
	});
	assert.equal(controller.state.taskSet?.samples[0]?.expectedOutput, "");
});

test("clearing a written expected value leaves it unset until the user explicitly marks empty", async () => {
	const { controller, calls, replies } = setup();
	controller.setDraftName("manual cases");
	controller.setDraftSample(0, "sampleId", "case-1");
	controller.setDraftSample(0, "input", "hello");
	controller.setDraftSample(0, "expectedOutput", "gold");
	assert.equal(controller.canSaveTaskSet, true);

	controller.setDraftSample(0, "expectedOutput", "");
	assert.equal(controller.canSaveTaskSet, false);
	assert.equal(controller.state.draftSamples[0]?.expectedOutput, undefined);

	controller.markDraftExpectedOutputEmpty(0);
	assert.equal(controller.canSaveTaskSet, true);
	assert.equal(controller.state.draftSamples[0]?.expectedOutput, "");
	replies.push(response(storedTaskSet));
	await controller.saveTaskSet();
	assert.deepEqual(calls.at(-1)?.body, {
		schemaVersion: 1,
		name: "manual cases",
		samples: [{ sampleId: "case-1", input: "hello", expectedOutput: "" }],
	});
});

test("publication preview is invalidated by edits and publish sends only task-set and consent IDs", async () => {
	const { controller, calls, replies } = setup();
	controller.state.configuration = configured;
	controller.state.taskSet = storedTaskSet;
	replies.push(response(publicationPreview));
	await controller.previewPublication();
	assert.equal(controller.canPublish, true);
	assert.deepEqual(calls.at(-1)?.body, { taskSetId });
	controller.setDraftName("changed draft");
	assert.equal(controller.state.publicationPreview, undefined);
	assert.equal(controller.canPublish, false);

	controller.state.taskSet = storedTaskSet;
	replies.push(response(publicationPreview));
	await controller.previewPublication();
	const pending: EvaluationTaskSetPublicationResult = { kind: "awaiting_explicit_publish", stage: "items" };
	replies.push(response(pending));
	await controller.publish();
	assert.deepEqual(calls.at(-1), {
		path: "/api/evaluations/task-sets/publish",
		method: "POST",
		body: { taskSetId, consentId: publicationPreview.consentId },
		signal: undefined,
	});
	assert.deepEqual(controller.state.publicationResult, pending);
	replies.push(response({ kind: "outcome_unknown", stage: "dataset" }));
	await controller.reconcilePublication();
	assert.deepEqual(calls.at(-1), {
		path: "/api/evaluations/task-sets/reconcile",
		method: "POST",
		body: { taskSetId },
		signal: undefined,
	});
	assert.deepEqual(controller.state.publicationResult, { kind: "outcome_unknown", stage: "dataset" });
	assert.equal(calls.filter((call) => call.path === "/api/evaluations/task-sets/publish").length, 1);
});

test("saving pending-start identity precedes POST and lost responses keep a same-ID explicit retry", async () => {
	const events: string[] = [];
	const storage = memoryStorage(null, events);
	const replies: Reply[] = [];
	const { controller, calls } = setup(replies, storage, events);
	await chooseFixedSnapshot(controller, replies);
	replies.push(new Error("network lost after server acceptance"));
	await controller.start();
	const first = calls.find((call) => call.path === "/api/evaluations/runs" && call.method === "POST");
	assert.ok(first);
	const request = first.body as EvaluationStartRequest;
	assert.deepEqual(request, { snapshotId, clientRequestId: request.clientRequestId });
	assert.match(request.clientRequestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
	assert.ok(events.indexOf("storage:set") < events.indexOf("fetch:POST:/api/evaluations/runs"));
	assert.equal(controller.state.pendingStart?.clientRequestId, request.clientRequestId);
	await controller.retryPendingStart();
	assert.equal(calls.filter((call) => call.path === "/api/evaluations/runs" && call.method === "POST").length, 1);

	replies.push(response({ error: "run not found" }, 404));
	await controller.restorePendingStart();
	assert.equal(controller.state.pendingStart?.clientRequestId, request.clientRequestId);
	replies.push(response({ ...detail, summary: { ...summary, runId: request.clientRequestId } }));
	await controller.retryPendingStart();
	const posts = calls.filter((call) => call.path === "/api/evaluations/runs" && call.method === "POST");
	assert.equal(posts.length, 2);
	assert.deepEqual(posts[1]?.body, posts[0]?.body);
	assert.equal(controller.state.pendingStart, undefined);
	assert.equal(storage.values.size, 0);
});

test("a second controller only GETs a valid stored start identity and storage failure blocks POST", async () => {
	const pending = {
		schemaVersion: 1,
		snapshotId,
		clientRequestId: runId,
	};
	const stored = JSON.stringify(pending);
	const recovered = setup([response(detail)], memoryStorage(stored));
	assert.deepEqual(recovered.controller.state.pendingStart, pending);
	await recovered.controller.restorePendingStart();
	assert.deepEqual(
		recovered.calls.map((call) => call.method),
		["GET"],
	);
	assert.equal(recovered.calls[0]?.path, `/api/evaluations/runs/${runId}`);
	assert.equal(recovered.controller.state.pendingStart, undefined);

	const failingStorage: EvaluationStartStorage = {
		getItem: () => null,
		setItem: () => {
			throw new Error("storage unavailable");
		},
		removeItem: () => {},
	};
	const blocked = setup([], failingStorage);
	await chooseFixedSnapshot(blocked.controller, blocked.replies);
	await blocked.controller.start();
	assert.equal(
		blocked.calls.some((call) => call.path === "/api/evaluations/runs" && call.method === "POST"),
		false,
	);
	assert.match(blocked.controller.state.error, /存储/);
});

test("corrupt or future storage records are rejected without constructing a request", () => {
	for (const raw of ["{", JSON.stringify({ schemaVersion: 2, snapshotId, clientRequestId: runId })]) {
		const { controller, calls } = setup([], memoryStorage(raw));
		assert.equal(controller.state.pendingStart, undefined);
		assert.notEqual(controller.state.pendingStartProblem, undefined);
		assert.equal(controller.canStart, false);
		assert.equal(calls.length, 0);
	}
});

test("changing the configured target invalidates the publication preview and consent", async () => {
	const { controller } = setup([
		response({ ...configured, target: { url: "http://127.0.0.1:5174", workspace: "agent" } }),
		response([catalogEntry]),
		response([summary]),
	]);
	controller.state.configuration = configured;
	controller.state.taskSet = storedTaskSet;
	controller.state.publicationPreview = publicationPreview;
	await controller.refresh();
	assert.equal(controller.state.publicationPreview, undefined);
	assert.equal(controller.canPublish, false);
});

test("a lost publish response blocks reuse until an explicit reconcile restores the server stage", async () => {
	const { controller, calls, replies } = setup();
	controller.state.configuration = configured;
	controller.state.taskSet = storedTaskSet;
	controller.state.publicationPreview = publicationPreview;
	replies.push(new Error("response lost"));
	await controller.publish();
	assert.equal(controller.state.publicationResponseUnknown, true);
	assert.equal(controller.canPreviewPublication, false);
	assert.equal(controller.canPublish, false);
	replies.push(response({ kind: "outcome_unknown", stage: "items" }));
	await controller.reconcilePublication();
	assert.deepEqual(controller.state.publicationResult, { kind: "outcome_unknown", stage: "items" });
	assert.equal(controller.state.publicationResponseUnknown, false);
	assert.equal(controller.canPreviewPublication, false);
	assert.deepEqual(
		calls.map((call) => call.path),
		["/api/evaluations/task-sets/publish", "/api/evaluations/task-sets/reconcile"],
	);
});

test("a successful publish response with invalid JSON is unknown until explicit reconciliation", async () => {
	const { controller, calls, replies } = setup();
	controller.state.configuration = configured;
	controller.state.taskSet = storedTaskSet;
	controller.state.publicationPreview = publicationPreview;
	replies.push(new Response("not json", { status: 200 }));
	await controller.publish();
	assert.equal(controller.state.publicationResponseUnknown, true);
	assert.equal(controller.state.publicationPreview, undefined);
	assert.equal(controller.canPublish, false);
	await controller.publish();
	assert.equal(calls.filter((call) => call.path === "/api/evaluations/task-sets/publish").length, 1);

	replies.push(response({ kind: "awaiting_explicit_publish", stage: "dataset" }));
	await controller.reconcilePublication();
	assert.equal(controller.state.publicationResponseUnknown, false);
	assert.equal(controller.canPublish, false);
	assert.equal(calls.filter((call) => call.path === "/api/evaluations/task-sets/reconcile").length, 1);
});

test("publish keeps known client rejection retryable and server failure unknown", async () => {
	const rejected = setup();
	rejected.controller.state.configuration = configured;
	rejected.controller.state.taskSet = storedTaskSet;
	rejected.controller.state.publicationPreview = publicationPreview;
	rejected.replies.push(response({ error: "consent expired" }, 400));
	await rejected.controller.publish();
	assert.equal(rejected.controller.state.publicationResponseUnknown, false);
	assert.equal(rejected.controller.state.publicationPreview, publicationPreview);
	assert.equal(rejected.controller.canPublish, true);

	const failed = setup();
	failed.controller.state.configuration = configured;
	failed.controller.state.taskSet = storedTaskSet;
	failed.controller.state.publicationPreview = publicationPreview;
	failed.replies.push(response({ error: "platform unavailable" }, 503));
	await failed.controller.publish();
	assert.equal(failed.controller.state.publicationResponseUnknown, true);
	assert.equal(failed.controller.state.publicationPreview, undefined);
});

test("unknown response fields are projected away before they enter browser state", async () => {
	const untrusted = { ...summary, rawData: "<script>secret</script>", leasePath: "C:\\private\\lease" };
	const { controller } = setup([response(configured), response([catalogEntry]), response([untrusted])]);
	await controller.refresh();
	const decoded = controller.state.summaries[0];
	assert.ok(decoded);
	assert.equal(Object.hasOwn(decoded, "rawData"), false);
	assert.equal(Object.hasOwn(decoded, "leasePath"), false);
});

test("run details preserve score zero, duration, missing usage, and recovery state blocks takeover", async () => {
	const zeroScore = { ...detail, summary: { ...summary, accuracy: 0 } };
	const { controller, calls, replies } = setup([response(configured), response([catalogEntry]), response([summary])]);
	await controller.refresh();
	replies.push(response(zeroScore));
	await controller.selectRun(runId);
	assert.equal(controller.state.detail?.items[0]?.state.kind, "scored");
	if (controller.state.detail?.items[0]?.state.kind === "scored") {
		assert.equal(controller.state.detail.items[0].state.score, 0);
		assert.equal(controller.state.detail.items[0].state.durationMs, 25.125);
	}
	assert.equal(controller.state.detail?.summary.accuracy, 0);
	assert.equal(calls.at(-1)?.path, `/api/evaluations/runs/${runId}`);

	controller.state.detail = {
		...zeroScore,
		summary: { ...summary, kind: "recovery_required", state: { kind: "interrupted", reason: "process_restarted" } },
	};
	assert.equal(controller.canResume, false);
	assert.equal(controller.canFinalize, false);
});

test("run details reject malformed or missing scored durations and fractional counts", async () => {
	const item = detail.items[0]!;
	for (const durationMs of [undefined, -0.1, "25", null]) {
		const state = { ...item.state, durationMs };
		const { controller } = setup([response({ summary, items: [{ ...item, state }] })]);
		controller.state.summaries = [summary];
		await controller.selectRun(runId);
		assert.match(controller.state.error, /无效数据/);
		assert.equal(controller.state.detail, undefined);
	}
	const counts = { ...summary.counts, scored: 0.5, pending: 0.5 };
	const { controller } = setup([response({ ...detail, summary: { ...summary, counts } })]);
	controller.state.summaries = [summary];
	await controller.selectRun(runId);
	assert.match(controller.state.error, /无效数据/);
	assert.equal(controller.state.detail, undefined);
});

test("cancel, resume, finalize, and compare use separate explicit routes and same-snapshot selections", async () => {
	const { controller, calls, replies } = setup();
	controller.state.configuration = configured;
	controller.state.detail = {
		...detail,
		summary: { ...summary, state: { kind: "running" } },
	};
	replies.push(response({ ...detail, summary: { ...summary, state: { kind: "cancelled" } } }));
	await controller.cancelRun(runId);
	assert.deepEqual(calls.at(-1)?.body, {});
	assert.equal(calls.at(-1)?.path, `/api/evaluations/runs/${runId}/cancel`);

	replies.push(response(detail));
	await controller.resumeRun(runId);
	assert.equal(calls.at(-1)?.path, `/api/evaluations/runs/${runId}/resume`);

	controller.state.detail = {
		...detail,
		summary: { ...summary, state: { kind: "failed", code: "provider_failed" } },
		items: [{ ...detail.items[0]!, state: { kind: "scored", output: "different", score: 0, durationMs: 25 } }],
	};
	replies.push(response(detail));
	await controller.finalizeRun(runId);
	assert.equal(calls.at(-1)?.path, `/api/evaluations/runs/${runId}/finalize`);

	controller.state.summaries = [summary, { ...summary, runId: "55555555-5555-4555-8555-555555555555" }];
	controller.selectComparisonPair(runId, "55555555-5555-4555-8555-555555555555");
	const comparison: EvaluationComparisonReadResult = {
		kind: "comparison",
		comparison: {
			resultsSource: "local_run_record",
			remoteVerification: "association_only",
			snapshotId,
			contentHash: snapshot.contentHash,
			columns: [
				{
					runId,
					experimentId: "77777777-7777-7777-8777-777777777777",
					aggregate: { kind: "completed" },
					accuracy: 0,
					scoredCount: 1,
					errorCount: 0,
					cancelledCount: 0,
					interruptedCount: 0,
					pendingCount: 0,
					runningCount: 0,
				},
				{
					runId: "55555555-5555-4555-8555-555555555555",
					experimentId: "88888888-8888-7888-8888-888888888888",
					aggregate: { kind: "completed" },
					accuracy: 0,
					scoredCount: 1,
					errorCount: 0,
					cancelledCount: 0,
					interruptedCount: 0,
					pendingCount: 0,
					runningCount: 0,
				},
			],
			rows: [],
		},
		parents: [
			{ runId, experimentId: "77777777-7777-7777-8777-777777777777", status: "completed" },
			{
				runId: "55555555-5555-4555-8555-555555555555",
				experimentId: "88888888-8888-7888-8888-888888888888",
				status: "completed",
			},
		],
		remoteCompletion: "not_asserted",
	};
	replies.push(response(comparison));
	await controller.compare();
	assert.equal(
		calls.at(-1)?.path,
		`/api/evaluations/compare?kind=pair&leftRunId=${runId}&rightRunId=55555555-5555-4555-8555-555555555555`,
	);
	assert.equal(controller.state.comparisonResult?.remoteCompletion, "not_asserted");
});

test("late reads cannot replace a newer selection and closing aborts reads without cancelling runs", async () => {
	const replies: Reply[] = [];
	const { controller, calls } = setup(replies);
	controller.state.catalog = [catalogEntry, { ...catalogEntry, id: "66666666-6666-7666-8666-666666666666" }];
	controller.state.catalogLoaded = true;
	let finishFirst!: (value: Response) => void;
	replies.push(
		new Promise<Response>((resolve) => {
			finishFirst = resolve;
		}),
		response([version]),
	);
	const first = controller.selectDataset(datasetId);
	const otherId = "66666666-6666-7666-8666-666666666666";
	const second = controller.selectDataset(otherId);
	finishFirst(response([version]));
	await Promise.all([first, second]);
	assert.equal(controller.state.selectedDatasetId, otherId);

	let finishRefresh!: (value: Response) => void;
	replies.push(
		new Promise<Response>((resolve) => {
			finishRefresh = resolve;
		}),
		response([]),
		response([summary]),
	);
	const refresh = controller.refresh();
	const readSignal = calls.at(-3)?.signal;
	controller.close();
	assert.equal(readSignal?.aborted, true);
	finishRefresh(response(configured));
	await refresh;
	assert.equal(
		calls.some((call) => call.path.endsWith("/cancel")),
		false,
	);
});

test("active-run polling waits for each response before scheduling another read", async () => {
	const runningSummary: EvaluationRunSummary = {
		...summary,
		state: { kind: "running" },
		counts: { ...summary.counts, scored: 0, running: 1 },
		accuracy: null,
	};
	const runningDetail: EvaluationRunDetail = {
		summary: runningSummary,
		items: [
			{
				sampleId: "sample-1",
				validation: { kind: "valid", input: "prompt", expectedOutput: "gold" },
				state: { kind: "running", startedAt: "2026-12-07T00:00:01.000Z" },
			},
		],
	};
	const { controller, calls, replies } = setup([
		response(configured),
		response([catalogEntry]),
		response([runningSummary]),
	]);
	controller.open();
	await new Promise<void>((resolve) => setTimeout(resolve, 0));
	replies.push(response(runningDetail));
	await controller.selectRun(runId);
	let finishPoll!: (value: Response) => void;
	replies.push(
		new Promise<Response>((resolve) => {
			finishPoll = resolve;
		}),
	);
	await new Promise<void>((resolve) => setTimeout(resolve, 2_100));
	const runReads = calls.filter((call) => call.path === `/api/evaluations/runs/${runId}`);
	assert.equal(runReads.length, 2);
	await new Promise<void>((resolve) => setTimeout(resolve, 2_100));
	assert.equal(calls.filter((call) => call.path === `/api/evaluations/runs/${runId}`).length, 2);
	controller.close();
	assert.equal(runReads[1]?.signal?.aborted, true);
	finishPoll(response(runningDetail));
	await new Promise<void>((resolve) => setTimeout(resolve, 0));
	assert.equal(
		calls.some((call) => call.path.endsWith("/cancel")),
		false,
	);
});

class FakeNode {
	readonly children: FakeNode[] = [];
	readonly listeners = new Map<string, (event: Event) => void>();
	readonly dataset: Record<string, string> = {};
	readonly attributes = new Map<string, string>();
	className = "";
	textContent = "";
	value = "";
	id: string;
	localName: string;
	type = "";
	hidden = false;
	disabled = false;
	href = "";
	target = "";
	rel = "";
	innerHtmlAssigned = false;
	set innerHTML(_value: string) {
		this.innerHtmlAssigned = true;
	}

	constructor(localName: string, id = "") {
		this.localName = localName;
		this.id = id;
	}

	append(...nodes: FakeNode[]): void {
		this.children.push(...nodes);
	}

	setAttribute(name: string, value: string): void {
		this.attributes.set(name, value);
	}

	removeAttribute(name: string): void {
		this.attributes.delete(name);
	}

	replaceChildren(...nodes: FakeNode[]): void {
		this.children.splice(0, this.children.length, ...nodes);
	}

	addEventListener(type: string, listener: (event: Event) => void): void {
		this.listeners.set(type, listener);
	}

	removeEventListener(type: string): void {
		this.listeners.delete(type);
	}

	querySelector<E extends FakeNode = FakeNode>(_selector: string): E | null {
		return null;
	}

	dispatch(type: string, target: FakeNode = this): void {
		const event = new Event(type);
		Object.defineProperty(event, "target", { value: target });
		this.listeners.get(type)?.(event);
	}

	find(predicate: (node: FakeNode) => boolean): FakeNode | undefined {
		if (predicate(this)) return this;
		for (const child of this.children) {
			const found = child.find(predicate);
			if (found) return found;
		}
		return undefined;
	}
}

class FakeDocument {
	readonly elements = new Map<string, FakeNode>([["evaluation-panel", new FakeNode("div", "evaluation-panel")]]);

	getElementById(id: string): FakeNode | null {
		return this.elements.get(id) ?? null;
	}

	createElement(tag: string): FakeNode {
		return new FakeNode(tag);
	}
}

test("page lifecycle activates evaluation reads without a dialog and disposes the mounted panel", async () => {
	const oldDocument = globalThis.document;
	const oldFetch = globalThis.fetch;
	const oldSessionStorage = globalThis.sessionStorage;
	const oldHTMLElement = globalThis.HTMLElement;
	const oldInput = globalThis.HTMLInputElement;
	const oldTextArea = globalThis.HTMLTextAreaElement;
	const fakeDocument = new FakeDocument();
	const storage = memoryStorage();
	const calls: string[] = [];
	const fakeFetch: typeof fetch = async (input) => {
		const path = String(input);
		calls.push(path);
		if (path === "/api/evaluations/status") return response(configured);
		if (path === "/api/evaluations/catalog") return response([{ ...catalogEntry, name: "<img onerror=alert(1)>" }]);
		if (path === "/api/evaluations/runs") return response([summary]);
		return response({ error: "not found" }, 404);
	};
	globalThis.document = fakeDocument as unknown as Document;
	globalThis.fetch = fakeFetch;
	Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: storage });
	Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: FakeNode });
	Object.defineProperty(globalThis, "HTMLInputElement", { configurable: true, value: FakeNode });
	Object.defineProperty(globalThis, "HTMLTextAreaElement", { configurable: true, value: FakeNode });
	try {
		const panel = mountEvaluationPanel();
		assert.deepEqual(calls, []);
		panel.activate();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		assert.deepEqual(calls, ["/api/evaluations/status", "/api/evaluations/catalog", "/api/evaluations/runs"]);
		const root = fakeDocument.elements.get("evaluation-panel");
		assert.ok(root);
		assert.equal(
			root.find((node) => node.textContent.includes("faux") || node.textContent.includes("评测")) !== undefined,
			true,
		);
		assert.equal(root.find((node) => node.className === "evaluation-run-list") !== undefined, true);
		assert.equal(root.find((node) => node.className === "evaluation-run-group") !== undefined, true);
		assert.equal(root.find((node) => node.textContent.includes("<img onerror=alert(1)>")) !== undefined, true);
		assert.equal(root.find((node) => node.className === "evaluation-link")?.href, `${target.url}/`);
		assert.equal(
			root.find((node) => node.innerHtmlAssigned),
			undefined,
		);
		const draftName = root.find((node) => node.className === "evaluation-draft-name");
		assert.ok(draftName);
		draftName.value = "manual cases";
		draftName.dispatch("input");
		const samples = root.find((node) => node.className === "evaluation-samples");
		assert.ok(samples);
		const setSampleField = (className: string, value: string): void => {
			const field = root.find((node) => node.className === className);
			assert.ok(field);
			field.value = value;
			samples.dispatch("input", field);
		};
		setSampleField("evaluation-sample-id", "case-1");
		setSampleField("evaluation-sample-input", "hello");
		setSampleField("evaluation-sample-expected", "gold");
		setSampleField("evaluation-sample-expected", "");
		assert.equal(root.find((node) => node.className === "evaluation-expected-status")?.textContent, "未填写期望输出");
		assert.equal(root.find((node) => node.className === "evaluation-save-task-set")?.disabled, true);
		const emptyExpected = root.find((node) => node.className === "evaluation-empty-answer");
		assert.ok(emptyExpected);
		samples.dispatch("click", emptyExpected);
		assert.equal(
			root.find((node) => node.className === "evaluation-expected-status")?.textContent,
			"期望输出已由用户填写",
		);
		assert.equal(root.find((node) => node.className === "evaluation-save-task-set")?.disabled, false);
		panel.deactivate();
		panel.dispose();
		assert.equal(root.children.length, 0);
	} finally {
		globalThis.document = oldDocument;
		globalThis.fetch = oldFetch;
		Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: oldSessionStorage });
		Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: oldHTMLElement });
		Object.defineProperty(globalThis, "HTMLInputElement", { configurable: true, value: oldInput });
		Object.defineProperty(globalThis, "HTMLTextAreaElement", { configurable: true, value: oldTextArea });
	}
});
