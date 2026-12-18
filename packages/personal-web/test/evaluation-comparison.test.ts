import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { buildEvaluationComparison, parseEvaluationComparisonSelection } from "../src/evaluation/comparison.ts";
import type { EvaluationRemoteRunIntent } from "../src/evaluation/remote-run-store.ts";
import type {
	EvaluationDatasetSnapshot,
	EvaluationRunItemState,
	EvaluationRunRecord,
	EvaluationRunState,
	EvaluationTarget,
} from "../src/evaluation/types.ts";

const target: EvaluationTarget = { url: "http://127.0.0.1:5173", workspace: "default" };
const contentHash = "a".repeat(64);
const snapshotId = "b".repeat(64);
const createdAt = "2026-12-06T00:00:00.000Z";
const deadlineAt = "2026-12-06T01:00:00.000Z";

interface ResolvedBinding {
	run: EvaluationRunRecord;
	remoteIntent: EvaluationRemoteRunIntent;
}

function uuidV4(label: string): string {
	const suffix = createHash("sha256").update(label).digest("hex").slice(0, 12);
	return `10000000-0000-4000-8000-${suffix}`;
}

function uuidV7(label: string): string {
	const suffix = createHash("sha256").update(label).digest("hex").slice(0, 12);
	return `20000000-0000-7000-8000-${suffix}`;
}

function makeSnapshot(itemCount: number, invalidIndexes: readonly number[] = []): EvaluationDatasetSnapshot {
	const items = Array.from({ length: itemCount }, (_, index) => {
		const id = uuidV7(`dataset-item-${index}`);
		if (invalidIndexes.includes(index)) {
			return {
				id,
				data: { input: "private wire input", expected_output: 7, secret: "must not escape" },
				validation: { kind: "invalid_input" as const, reason: "expected_output_not_string" as const },
			};
		}
		return {
			id,
			data: {
				input: `snapshot input ${index}`,
				expected_output: `snapshot expected ${index}`,
				secret: "private",
			},
			validation: {
				kind: "valid" as const,
				input: `snapshot input ${index}`,
				expectedOutput: `snapshot expected ${index}`,
			},
		};
	});
	return {
		schemaVersion: 1,
		snapshotId,
		contentHash,
		target,
		datasetId: uuidV7("dataset"),
		datasetName: "comparison dataset",
		projectId: uuidV7("project"),
		projectName: "comparison project",
		versionId: uuidV7("version"),
		versionHash: "fixed-version-hash",
		itemsTotal: itemCount,
		itemIds: items.map((item) => item.id),
		items,
	};
}

function defaultItemState(): EvaluationRunItemState {
	return { kind: "scored", output: "local prediction", score: 1, durationMs: 12 };
}

function makeBinding(
	runIndex: number,
	snapshot: EvaluationDatasetSnapshot,
	states: readonly EvaluationRunItemState[] = [],
	aggregate: EvaluationRunState = { kind: "completed" },
): ResolvedBinding {
	const runId = uuidV4(`run-${runIndex}`);
	const experimentId = uuidV7(`experiment-${runIndex}`);
	const run: EvaluationRunRecord = {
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
		deadlineAt,
		state: aggregate,
		items: snapshot.items.map((item, index) => ({
			sampleId: item.id,
			state: states[index] ?? defaultItemState(),
		})),
	};
	const remoteIntent: EvaluationRemoteRunIntent = {
		kind: "remote_run_intent",
		schemaVersion: 1,
		runId,
		runCreatedAt: createdAt,
		deadlineAt,
		snapshotId: snapshot.snapshotId,
		snapshotContentHash: snapshot.contentHash,
		target: snapshot.target,
		datasetId: snapshot.datasetId,
		datasetName: snapshot.datasetName,
		projectId: snapshot.projectId,
		projectName: snapshot.projectName,
		versionId: snapshot.versionId,
		versionHash: snapshot.versionHash,
		runner: run.runner,
		evaluator: run.evaluator,
		createdAt,
		experimentId,
		experimentName: `pa-eval-${runId}`,
		items: snapshot.items.map((item, index) => ({
			datasetItemId: item.id,
			traceId: uuidV7(`trace-${runIndex}-${index}`),
			experimentItemId: uuidV7(`experiment-item-${runIndex}-${index}`),
		})),
	};
	return { run, remoteIntent };
}

function makeBindings(
	snapshot: EvaluationDatasetSnapshot,
	count = 1,
	statesByRun: readonly (readonly EvaluationRunItemState[])[] = [],
	aggregates: readonly EvaluationRunState[] = [],
): ResolvedBinding[] {
	return Array.from({ length: count }, (_, index) =>
		makeBinding(index, snapshot, statesByRun[index], aggregates[index]),
	);
}

function selectBindings(bindings: readonly ResolvedBinding[]) {
	assert.ok(bindings.length === 1 || bindings.length === 2);
	if (bindings.length === 1) return { kind: "single" as const, binding: bindings[0]! };
	return { kind: "pair" as const, left: bindings[0]!, right: bindings[1]! };
}

function makePages(
	snapshot: EvaluationDatasetSnapshot,
	bindings: readonly ResolvedBinding[],
	includeAssociation: (runIndex: number, itemIndex: number) => boolean = () => true,
): Record<string, unknown>[] {
	const rows: Record<string, unknown>[] = [];
	for (let itemIndex = 0; itemIndex < snapshot.items.length; itemIndex++) {
		const snapshotItem = snapshot.items[itemIndex];
		assert.ok(snapshotItem);
		const experimentItems: Record<string, unknown>[] = [];
		for (let runIndex = 0; runIndex < bindings.length; runIndex++) {
			if (!includeAssociation(runIndex, itemIndex)) continue;
			const binding = bindings[runIndex];
			const intentItem = binding?.remoteIntent.items[itemIndex];
			assert.ok(binding && intentItem);
			experimentItems.push({
				id: intentItem.experimentItemId,
				experiment_id: binding.remoteIntent.experimentId,
				dataset_item_id: intentItem.datasetItemId,
				trace_id: intentItem.traceId,
				feedback_scores: [{ name: "exact_match", value: 1, value_by_author: { author: { value: 1 } } }],
				metadata: { private: "must not escape" },
			});
		}
		if (experimentItems.length > 0) {
			rows.push({
				id: snapshotItem.id,
				data: { input: "remote must not replace the snapshot", secret: "must not escape" },
				experiment_items: experimentItems,
				feedback_scores: [{ name: "aggregate", value: 1 }],
				metadata: { private: "must not escape" },
				comments: ["must not escape"],
				cost: { total: 99 },
			});
		}
	}
	const total = rows.length;
	const pageCount = Math.max(1, Math.ceil(total / 25));
	return Array.from({ length: pageCount }, (_, index) => ({
		content: rows.slice(index * 25, (index + 1) * 25),
		page: index + 1,
		size: 25,
		total,
	}));
}

function compare(
	snapshot: EvaluationDatasetSnapshot,
	bindings: readonly ResolvedBinding[],
	pages = makePages(snapshot, bindings),
) {
	return buildEvaluationComparison(snapshot, selectBindings(bindings), pages);
}

function record(value: unknown): Record<string, unknown> {
	assert.ok(isRecord(value));
	return value;
}

function firstPageRow(pages: readonly Record<string, unknown>[]): Record<string, unknown> {
	const page = pages[0];
	assert.ok(page);
	const rows = page.content;
	assert.ok(Array.isArray(rows) && rows.length > 0);
	return record(rows[0]);
}

function firstAssociation(row: Record<string, unknown>): Record<string, unknown> {
	const associations = row.experiment_items;
	assert.ok(Array.isArray(associations) && associations.length > 0);
	return record(associations[0]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

test("parses only canonical single and pair run selections", () => {
	const leftRunId = uuidV4("selection-left");
	const rightRunId = uuidV4("selection-right");
	assert.deepEqual(parseEvaluationComparisonSelection({ kind: "single", runId: leftRunId }), {
		kind: "single",
		runId: leftRunId,
	});
	assert.deepEqual(parseEvaluationComparisonSelection({ kind: "pair", leftRunId, rightRunId }), {
		kind: "pair",
		leftRunId,
		rightRunId,
	});
});

test("rejects malformed, extra-key, three-run, and duplicate selections", () => {
	const runId = uuidV4("selection-invalid");
	for (const value of [
		null,
		{ kind: "single", runId: "not-a-uuid" },
		{ kind: "single", runId, extra: true },
		{ kind: "pair", leftRunId: runId, rightRunId: runId },
		{ kind: "pair", leftRunId: runId, rightRunId: uuidV4("selection-right"), thirdRunId: uuidV4("third") },
	]) {
		assert.throws(() => parseEvaluationComparisonSelection(value), /selection/i);
	}
});

test("projects full snapshot order and uses only validated snapshot fields and local results", () => {
	const snapshot = makeSnapshot(3, [1]);
	const states: EvaluationRunItemState[] = [
		{ kind: "scored", output: "local zero", score: 0, durationMs: 7 },
		{ kind: "task_failed", code: "invalid_input", durationMs: 2 },
		{ kind: "cancelled", durationMs: 3 },
	];
	const binding = makeBindings(snapshot, 1, [states], [{ kind: "cancelled" }])[0];
	assert.ok(binding);
	const pages = makePages(snapshot, [binding], (_runIndex, itemIndex) => itemIndex !== 0);
	const comparison = compare(snapshot, [binding], pages);

	assert.equal(comparison.resultsSource, "local_run_record");
	assert.equal(comparison.remoteVerification, "association_only");
	assert.deepEqual(
		comparison.rows.map((row) => row.sampleId),
		snapshot.itemIds,
	);
	assert.deepEqual(comparison.rows[0]?.validation, {
		kind: "valid",
		input: "snapshot input 0",
		expectedOutput: "snapshot expected 0",
	});
	assert.deepEqual(comparison.rows[1]?.validation, {
		kind: "invalid_input",
		reason: "expected_output_not_string",
	});
	assert.deepEqual(comparison.rows[0]?.cells[0], {
		runId: binding.run.runId,
		association: "missing",
		state: states[0],
	});
	assert.deepEqual(comparison.rows[1]?.cells[0], {
		runId: binding.run.runId,
		association: "matched",
		state: states[1],
	});
	assert.equal(comparison.columns[0]?.accuracy, 0);
	assert.equal(comparison.columns[0]?.scoredCount, 1);
	assert.equal(comparison.columns[0]?.errorCount, 1);
	assert.equal(comparison.columns[0]?.cancelledCount, 1);
	assert.deepEqual(Object.keys(comparison.rows[0] ?? {}).sort(), ["cells", "sampleId", "validation"]);
	assert.equal(Object.hasOwn(comparison.rows[0] ?? {}, "data"), false);
	assert.equal(Object.hasOwn(comparison.rows[0] ?? {}, "metadata"), false);
	assert.equal(Object.hasOwn(comparison.rows[0]?.cells[0] ?? {}, "feedback_scores"), false);
	assert.equal(Object.hasOwn(comparison.rows[0]?.cells[0]?.state ?? {}, "feedback_scores"), false);
	assert.equal(Object.hasOwn(comparison.columns[0] ?? {}, "feedback_scores"), false);
});

test("keeps paired columns separate when each experiment has a different subset", () => {
	const snapshot = makeSnapshot(3);
	const bindings = makeBindings(snapshot, 2, [
		[
			{ kind: "scored", output: "left", score: 1, durationMs: 2 },
			{ kind: "pending" },
			{ kind: "interrupted", reason: "process_restarted" },
		],
		[
			{ kind: "scored", output: "right", score: 0, durationMs: 5 },
			{ kind: "running", startedAt: createdAt },
			{ kind: "infrastructure_failed", code: "provider_failed", durationMs: 4 },
		],
	]);
	const comparison = compare(
		snapshot,
		bindings,
		makePages(snapshot, bindings, (runIndex, itemIndex) => (runIndex === 0 ? itemIndex !== 1 : itemIndex !== 0)),
	);

	assert.deepEqual(
		comparison.columns.map((column) => column.runId),
		bindings.map((binding) => binding.run.runId),
	);
	assert.deepEqual(
		comparison.rows.map((row) => row.cells.map((cell) => cell.association)),
		[
			["matched", "missing"],
			["missing", "matched"],
			["matched", "matched"],
		],
	);
	assert.deepEqual(
		comparison.rows[0]?.cells.map((cell) => cell.state.kind),
		["scored", "scored"],
	);
	assert.equal(comparison.columns[0]?.accuracy, 1);
	assert.equal(comparison.columns[1]?.accuracy, 0);
	assert.equal(comparison.columns[0]?.pendingCount, 1);
	assert.equal(comparison.columns[0]?.interruptedCount, 1);
	assert.equal(comparison.columns[1]?.runningCount, 1);
	assert.equal(comparison.columns[1]?.errorCount, 1);
});

test("accepts zero, sub-snapshot, 25, 26, and 200 remote rows with continuous pages", () => {
	for (const itemCount of [0, 1, 25, 26, 200]) {
		const snapshot = makeSnapshot(Math.max(itemCount, 2));
		const bindings = makeBindings(snapshot);
		const pages =
			itemCount === 0
				? makePages(snapshot, bindings, () => false)
				: makePages(snapshot, bindings, (_runIndex, index) => index < itemCount);
		const comparison = compare(snapshot, bindings, pages);
		assert.equal(comparison.rows.length, snapshot.itemsTotal);
		assert.equal(comparison.columns[0]?.scoredCount, snapshot.itemsTotal);
		assert.equal(
			comparison.rows.filter((row) => row.cells[0]?.association === "missing").length,
			snapshot.itemsTotal - itemCount,
		);
	}
});

test("rejects more than 200 snapshot items before processing remote pages", () => {
	const snapshot = makeSnapshot(201);
	const bindings = makeBindings(snapshot);
	assert.throws(() => compare(snapshot, bindings, [{ malformed: true }]), /200-item/i);
});

test("rejects run, target, dataset, version, hash, order, and intent binding conflicts first", () => {
	const snapshot = makeSnapshot(2);
	const base = makeBindings(snapshot)[0];
	assert.ok(base);
	const badBindings: ResolvedBinding[] = [
		{ ...base, run: { ...base.run, runId: uuidV4("different-run") } },
		{ ...base, run: { ...base.run, target: { ...base.run.target, workspace: "other" } } },
		{
			...base,
			remoteIntent: { ...base.remoteIntent, target: { ...base.remoteIntent.target, url: "http://127.0.0.1:5174" } },
		},
		{ ...base, remoteIntent: { ...base.remoteIntent, datasetId: uuidV7("different-dataset") } },
		{ ...base, remoteIntent: { ...base.remoteIntent, projectId: uuidV7("different-project") } },
		{ ...base, remoteIntent: { ...base.remoteIntent, versionId: uuidV7("different-version") } },
		{ ...base, remoteIntent: { ...base.remoteIntent, versionHash: "different-hash" } },
		{ ...base, run: { ...base.run, contentHash: "c".repeat(64) } },
		{ ...base, run: { ...base.run, items: [...base.run.items].reverse() } },
		{ ...base, remoteIntent: { ...base.remoteIntent, items: [...base.remoteIntent.items].reverse() } },
	];
	for (const binding of badBindings) {
		assert.throws(() => compare(snapshot, [binding], [{ malformed: true }]), /binding|snapshot|intent/i);
	}
});

test("rejects duplicate run or experiment bindings in a pair", () => {
	const snapshot = makeSnapshot(1);
	const bindings = makeBindings(snapshot, 2);
	const left = bindings[0];
	const right = bindings[1];
	assert.ok(left && right);
	assert.throws(() => compare(snapshot, [left, { ...right, run: left.run }]), /duplicate|distinct/i);
	assert.throws(
		() =>
			compare(snapshot, [
				left,
				{ ...right, remoteIntent: { ...right.remoteIntent, experimentId: left.remoteIntent.experimentId } },
			]),
		/duplicate|distinct/i,
	);
});

test("rejects shuffled page numbers, changing totals, wrong size, and wrong row count", () => {
	const snapshot = makeSnapshot(26);
	const bindings = makeBindings(snapshot);
	const pages = makePages(snapshot, bindings);
	assert.equal(pages.length, 2);
	assert.throws(() => compare(snapshot, bindings, [pages[1]!, pages[0]!]), /page/i);
	assert.throws(() => compare(snapshot, bindings, [pages[0]!, { ...pages[1]!, total: 25 }]), /total/i);
	assert.throws(() => compare(snapshot, bindings, [{ ...pages[0]!, size: 24 }, pages[1]!]), /page|size/i);
	assert.throws(() => compare(snapshot, bindings, [{ ...pages[0]!, content: [] }, pages[1]!]), /row|content|count/i);
});

test("rejects duplicate or unknown dataset items and unassociated page rows", () => {
	const snapshot = makeSnapshot(2);
	const bindings = makeBindings(snapshot);
	const pages = makePages(snapshot, bindings);
	const first = firstPageRow(pages);
	assert.throws(() => compare(snapshot, bindings, [{ ...pages[0]!, content: [first, first] }]), /duplicate/i);
	assert.throws(
		() =>
			compare(snapshot, bindings, [{ ...pages[0]!, total: 1, content: [{ ...first, id: uuidV7("unknown-item") }] }]),
		/unknown|snapshot/i,
	);
	assert.throws(
		() =>
			compare(snapshot, bindings, [
				{ ...pages[0]!, total: 1, content: [{ id: snapshot.itemIds[0], experiment_items: [] }] },
			]),
		/association|experiment.item/i,
	);
});

test("rejects unknown, duplicate, or incorrectly bound experiment items", () => {
	const snapshot = makeSnapshot(1);
	const bindings = makeBindings(snapshot);
	const pages = makePages(snapshot, bindings);
	const row = firstPageRow(pages);
	const association = firstAssociation(row);
	assert.throws(
		() =>
			compare(snapshot, bindings, [
				{
					...pages[0]!,
					content: [
						{ ...row, experiment_items: [{ ...association, experiment_id: uuidV7("foreign-experiment") }] },
					],
				},
			]),
		/experiment/i,
	);
	assert.throws(
		() =>
			compare(snapshot, bindings, [
				{
					...pages[0]!,
					content: [{ ...row, experiment_items: [{ ...association, id: uuidV7("foreign-experiment-item") }] }],
				},
			]),
		/experiment.item|intent|binding/i,
	);
	assert.throws(
		() =>
			compare(snapshot, bindings, [
				{
					...pages[0]!,
					content: [{ ...row, experiment_items: [{ ...association, trace_id: uuidV7("foreign-trace") }] }],
				},
			]),
		/trace|intent|binding/i,
	);
	assert.throws(
		() =>
			compare(snapshot, bindings, [
				{
					...pages[0]!,
					content: [
						{
							...row,
							experiment_items: [association, association],
						},
					],
				},
			]),
		/duplicate/i,
	);
	assert.throws(
		() =>
			compare(snapshot, bindings, [
				{
					...pages[0]!,
					content: [
						{
							...row,
							experiment_items: [{ ...association, dataset_item_id: uuidV7("other-dataset-item") }],
						},
					],
				},
			]),
		/dataset.item|association|binding/i,
	);
});

test("uses only local zero scores and returns null accuracy when nothing is scored", () => {
	const snapshot = makeSnapshot(2);
	const states: EvaluationRunItemState[] = [
		{ kind: "scored", output: "local zero", score: 0, durationMs: 11 },
		{ kind: "task_failed", code: "output_too_large", durationMs: 4 },
	];
	const binding = makeBindings(snapshot, 1, [states])[0];
	assert.ok(binding);
	const comparison = compare(snapshot, [binding]);
	assert.equal(comparison.columns[0]?.accuracy, 0);
	assert.deepEqual(comparison.rows[0]?.cells[0]?.state, states[0]);
	assert.deepEqual(comparison.rows[1]?.cells[0]?.state, states[1]);

	const onlyUnscored = makeBindings(snapshot, 1, [
		[{ kind: "cancelled" }, { kind: "interrupted", reason: "deadline_exceeded" }],
	]);
	assert.equal(compare(snapshot, onlyUnscored).columns[0]?.accuracy, null);
	assert.equal(compare(snapshot, onlyUnscored).columns[0]?.scoredCount, 0);
});

test("retains aggregate failure and item-level error, cancellation, interruption, and pending facts", () => {
	const snapshot = makeSnapshot(5);
	const states: EvaluationRunItemState[] = [
		{ kind: "scored", output: "partial", score: 1, durationMs: 1 },
		{ kind: "task_failed", code: "invalid_input" },
		{ kind: "infrastructure_failed", code: "provider_failed" },
		{ kind: "cancelled" },
		{ kind: "pending" },
	];
	const aggregate: EvaluationRunState = { kind: "failed", code: "provider_failed" };
	const binding = makeBindings(snapshot, 1, [states], [aggregate])[0];
	assert.ok(binding);
	const comparison = compare(snapshot, [binding]);
	assert.deepEqual(comparison.columns[0]?.aggregate, aggregate);
	assert.equal(comparison.columns[0]?.accuracy, 1);
	assert.equal(comparison.columns[0]?.errorCount, 2);
	assert.equal(comparison.columns[0]?.cancelledCount, 1);
	assert.equal(comparison.columns[0]?.interruptedCount, 0);
	assert.equal(comparison.columns[0]?.pendingCount, 1);
	assert.equal(comparison.rows[1]?.cells[0]?.state.kind, "task_failed");
	assert.equal(comparison.rows[2]?.cells[0]?.state.kind, "infrastructure_failed");
	assert.equal(comparison.rows[3]?.cells[0]?.state.kind, "cancelled");
	assert.equal(comparison.rows[4]?.cells[0]?.state.kind, "pending");
});
