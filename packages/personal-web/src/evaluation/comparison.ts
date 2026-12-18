// Validates Opik experiment-item associations and projects local evaluation runs into a comparison matrix.

import type { EvaluationRemoteRunIntent } from "./remote-run-store.ts";
import type {
	EvaluationDatasetSnapshot,
	EvaluationRunItemState,
	EvaluationRunRecord,
	EvaluationRunState,
	EvaluationSampleValidation,
	EvaluationTarget,
} from "./types.ts";

const maximumSnapshotItems = 200;
const maximumPageSize = 25;
const maximumPages = 8;
const canonicalUuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Names the one local run or pair of local runs requested for comparison. */
export type EvaluationComparisonSelection =
	| { kind: "single"; runId: string }
	| { kind: "pair"; leftRunId: string; rightRunId: string };

/** Binds one resolved local run to its immutable expected Opik resource identities. */
export interface EvaluationComparisonRunBinding {
	run: EvaluationRunRecord;
	remoteIntent: EvaluationRemoteRunIntent;
}

/** Carries one or two already-resolved runs into the pure comparison projection. */
export type EvaluationComparisonSelectionBindings =
	| { kind: "single"; binding: EvaluationComparisonRunBinding }
	| { kind: "pair"; left: EvaluationComparisonRunBinding; right: EvaluationComparisonRunBinding };

/** Describes one projected local result and whether its expected remote association was present. */
export interface EvaluationComparisonCell {
	runId: string;
	association: "matched" | "missing";
	state: EvaluationRunItemState;
}

/** Describes one fixed snapshot item with one local result per selected run. */
export interface EvaluationComparisonRow {
	sampleId: string;
	validation: EvaluationSampleValidation;
	cells: EvaluationComparisonCell[];
}

/** Summarizes one local run without inferring its terminal status from remote associations. */
export interface EvaluationComparisonColumn {
	runId: string;
	experimentId: string;
	aggregate: EvaluationRunState;
	accuracy: number | null;
	scoredCount: number;
	errorCount: number;
	cancelledCount: number;
	interruptedCount: number;
	pendingCount: number;
	runningCount: number;
}

/** Reports a full-snapshot matrix backed by local outcomes and association-only remote evidence. */
export interface EvaluationComparison {
	resultsSource: "local_run_record";
	remoteVerification: "association_only";
	snapshotId: string;
	contentHash: string;
	columns: EvaluationComparisonColumn[];
	rows: EvaluationComparisonRow[];
}

interface ParsedExperimentItem {
	id: string;
	experimentId: string;
	datasetItemId: string;
	traceId: string;
}

/** Strictly decodes one or two canonical local run IDs from an unknown HTTP selection value. */
export function parseEvaluationComparisonSelection(value: unknown): EvaluationComparisonSelection {
	if (!isRecord(value)) throw new Error("Evaluation comparison selection is invalid");
	switch (value.kind) {
		case "single":
			if (!hasExactKeys(value, ["kind", "runId"]) || !isCanonicalUuid(value.runId))
				throw new Error("Evaluation comparison selection is invalid");
			return { kind: "single", runId: value.runId };
		case "pair":
			if (
				!hasExactKeys(value, ["kind", "leftRunId", "rightRunId"]) ||
				!isCanonicalUuid(value.leftRunId) ||
				!isCanonicalUuid(value.rightRunId) ||
				value.leftRunId === value.rightRunId
			)
				throw new Error("Evaluation comparison selection is invalid");
			return { kind: "pair", leftRunId: value.leftRunId, rightRunId: value.rightRunId };
		default:
			throw new Error("Evaluation comparison selection is invalid");
	}
}

/** Builds an ordered snapshot matrix after validating every selected run and remote association. */
export function buildEvaluationComparison(
	snapshot: EvaluationDatasetSnapshot,
	selectionBindings: EvaluationComparisonSelectionBindings,
	pages: readonly unknown[],
): EvaluationComparison {
	assertEvaluationComparisonBindings(snapshot, selectionBindings);
	const bindings = selectedBindings(selectionBindings);
	const associations = validateComparisonPages(snapshot, bindings, pages);
	const columns = bindings.map((binding) => buildColumn(binding));
	const rows = snapshot.items.map((item, index) => ({
		sampleId: snapshot.itemIds[index]!,
		validation: copyValidation(item.validation),
		cells: bindings.map((binding, bindingIndex) => ({
			runId: binding.run.runId,
			association: associations[bindingIndex]!.has(item.id) ? ("matched" as const) : ("missing" as const),
			state: copyItemState(binding.run.items[index]!.state),
		})),
	}));
	return {
		resultsSource: "local_run_record",
		remoteVerification: "association_only",
		snapshotId: snapshot.snapshotId,
		contentHash: snapshot.contentHash,
		columns,
		rows,
	};
}

/** Validates a fixed snapshot and every selected local run and remote intent binding. */
export function assertEvaluationComparisonBindings(
	snapshot: EvaluationDatasetSnapshot,
	selectionBindings: EvaluationComparisonSelectionBindings,
): void {
	const bindings = selectedBindings(selectionBindings);
	assertSnapshotBinding(snapshot);
	assertDistinctBindings(bindings);
	for (const binding of bindings) assertRunSnapshotIntentBinding(snapshot, binding);
}

function selectedBindings(selection: EvaluationComparisonSelectionBindings): EvaluationComparisonRunBinding[] {
	switch (selection.kind) {
		case "single":
			return [selection.binding];
		case "pair":
			return [selection.left, selection.right];
	}
}

function assertSnapshotBinding(snapshot: EvaluationDatasetSnapshot): void {
	if (snapshot.itemsTotal > maximumSnapshotItems)
		throw new Error("Evaluation comparison exceeds the 200-item snapshot limit");
	if (
		snapshot.itemsTotal !== snapshot.items.length ||
		snapshot.itemsTotal !== snapshot.itemIds.length ||
		snapshot.items.some((item, index) => item.id !== snapshot.itemIds[index]) ||
		new Set(snapshot.itemIds).size !== snapshot.itemIds.length
	)
		throw new Error("Evaluation comparison snapshot item order is inconsistent");
}

function assertDistinctBindings(bindings: readonly EvaluationComparisonRunBinding[]): void {
	const runIds = new Set<string>();
	const experimentIds = new Set<string>();
	for (const binding of bindings) {
		if (runIds.has(binding.run.runId) || experimentIds.has(binding.remoteIntent.experimentId))
			throw new Error("Evaluation comparison run and experiment bindings must be distinct");
		runIds.add(binding.run.runId);
		experimentIds.add(binding.remoteIntent.experimentId);
	}
}

function assertRunSnapshotIntentBinding(
	snapshot: EvaluationDatasetSnapshot,
	binding: EvaluationComparisonRunBinding,
): void {
	const { run, remoteIntent } = binding;
	if (
		run.runId !== remoteIntent.runId ||
		run.createdAt !== remoteIntent.runCreatedAt ||
		run.deadlineAt !== remoteIntent.deadlineAt ||
		run.snapshotId !== snapshot.snapshotId ||
		remoteIntent.snapshotId !== snapshot.snapshotId ||
		run.contentHash !== snapshot.contentHash ||
		remoteIntent.snapshotContentHash !== snapshot.contentHash ||
		!sameTarget(run.target, snapshot.target) ||
		!sameTarget(remoteIntent.target, snapshot.target) ||
		run.datasetId !== snapshot.datasetId ||
		remoteIntent.datasetId !== snapshot.datasetId ||
		run.datasetName !== snapshot.datasetName ||
		remoteIntent.datasetName !== snapshot.datasetName ||
		run.projectId !== snapshot.projectId ||
		remoteIntent.projectId !== snapshot.projectId ||
		run.projectName !== snapshot.projectName ||
		remoteIntent.projectName !== snapshot.projectName ||
		run.versionId !== snapshot.versionId ||
		remoteIntent.versionId !== snapshot.versionId ||
		run.versionHash !== snapshot.versionHash ||
		remoteIntent.versionHash !== snapshot.versionHash ||
		run.runner.kind !== remoteIntent.runner.kind ||
		run.runner.version !== remoteIntent.runner.version ||
		run.evaluator.kind !== remoteIntent.evaluator.kind ||
		run.evaluator.version !== remoteIntent.evaluator.version ||
		run.items.length !== snapshot.itemIds.length ||
		remoteIntent.items.length !== snapshot.itemIds.length ||
		run.items.some((item, index) => item.sampleId !== snapshot.itemIds[index]) ||
		remoteIntent.items.some((item, index) => item.datasetItemId !== snapshot.itemIds[index])
	)
		throw new Error("Evaluation comparison run, snapshot, and remote intent bindings conflict");
}

function validateComparisonPages(
	snapshot: EvaluationDatasetSnapshot,
	bindings: readonly EvaluationComparisonRunBinding[],
	pages: readonly unknown[],
): Set<string>[] {
	if (pages.length === 0 || pages.length > maximumPages)
		throw new Error("Evaluation comparison page count is invalid");
	const experimentIndexes = new Map<string, number>();
	for (const [index, binding] of bindings.entries()) experimentIndexes.set(binding.remoteIntent.experimentId, index);
	const snapshotIndexes = new Map<string, number>();
	for (const [index, itemId] of snapshot.itemIds.entries()) snapshotIndexes.set(itemId, index);
	const matchedByRun = bindings.map(() => new Set<string>());
	const seenExperimentItemIds = bindings.map(() => new Set<string>());
	const seenDatasetItemIds = new Set<string>();
	let stableTotal: number | null = null;

	for (const [pageIndex, value] of pages.entries()) {
		if (!isRecord(value) || !Array.isArray(value.content)) throw new Error("Evaluation comparison page is invalid");
		if (value.page !== pageIndex + 1 || value.size !== maximumPageSize)
			throw new Error("Evaluation comparison page number or size is invalid");
		if (typeof value.total !== "number" || !Number.isSafeInteger(value.total) || value.total < 0)
			throw new Error("Evaluation comparison page total is invalid");
		if (stableTotal === null) {
			stableTotal = value.total;
			if (stableTotal > maximumSnapshotItems || stableTotal > snapshot.itemsTotal)
				throw new Error("Evaluation comparison page total exceeds the fixed snapshot");
			const expectedPageCount = Math.max(1, Math.ceil(stableTotal / maximumPageSize));
			if (pages.length !== expectedPageCount)
				throw new Error("Evaluation comparison page count conflicts with total");
		} else if (value.total !== stableTotal) {
			throw new Error("Evaluation comparison page total changed between pages");
		}

		const expectedRows = Math.max(0, Math.min(maximumPageSize, stableTotal - pageIndex * maximumPageSize));
		if (value.content.length !== expectedRows)
			throw new Error("Evaluation comparison page row count conflicts with total");
		for (const itemValue of value.content) {
			if (!isRecord(itemValue) || typeof itemValue.id !== "string" || !Array.isArray(itemValue.experiment_items))
				throw new Error("Evaluation comparison dataset item is invalid");
			const itemId = itemValue.id;
			const snapshotIndex = snapshotIndexes.get(itemId);
			if (snapshotIndex === undefined)
				throw new Error("Evaluation comparison page contains an unknown snapshot item");
			if (seenDatasetItemIds.has(itemId))
				throw new Error("Evaluation comparison page contains a duplicate dataset item");
			seenDatasetItemIds.add(itemId);
			if (itemValue.experiment_items.length === 0)
				throw new Error("Evaluation comparison page contains a row without a selected experiment association");

			const seenRunIndexes = new Set<number>();
			for (const associationValue of itemValue.experiment_items) {
				const association = parseExperimentItem(associationValue);
				const runIndex = experimentIndexes.get(association.experimentId);
				if (runIndex === undefined) throw new Error("Evaluation comparison page contains an unselected experiment");
				if (association.datasetItemId !== itemId)
					throw new Error("Evaluation comparison experiment item references another dataset item");
				const expected = bindings[runIndex]!.remoteIntent.items[snapshotIndex]!;
				if (association.id !== expected.experimentItemId || association.traceId !== expected.traceId)
					throw new Error("Evaluation comparison experiment item conflicts with its remote intent binding");
				if (seenRunIndexes.has(runIndex) || seenExperimentItemIds[runIndex]!.has(association.id))
					throw new Error("Evaluation comparison page contains a duplicate experiment item association");
				seenRunIndexes.add(runIndex);
				seenExperimentItemIds[runIndex]!.add(association.id);
				matchedByRun[runIndex]!.add(itemId);
			}
		}
	}

	if (stableTotal === null || seenDatasetItemIds.size !== stableTotal)
		throw new Error("Evaluation comparison page rows do not match the reported total");
	return matchedByRun;
}

function parseExperimentItem(value: unknown): ParsedExperimentItem {
	if (
		!isRecord(value) ||
		typeof value.id !== "string" ||
		typeof value.experiment_id !== "string" ||
		typeof value.dataset_item_id !== "string" ||
		typeof value.trace_id !== "string"
	)
		throw new Error("Evaluation comparison experiment item is invalid");
	return {
		id: value.id,
		experimentId: value.experiment_id,
		datasetItemId: value.dataset_item_id,
		traceId: value.trace_id,
	};
}

function buildColumn(binding: EvaluationComparisonRunBinding): EvaluationComparisonColumn {
	let scoredCount = 0;
	let correctCount = 0;
	let errorCount = 0;
	let cancelledCount = 0;
	let interruptedCount = 0;
	let pendingCount = 0;
	let runningCount = 0;
	for (const item of binding.run.items) {
		switch (item.state.kind) {
			case "scored":
				scoredCount++;
				correctCount += item.state.score;
				break;
			case "task_failed":
			case "infrastructure_failed":
				errorCount++;
				break;
			case "cancelled":
				cancelledCount++;
				break;
			case "interrupted":
				interruptedCount++;
				break;
			case "pending":
				pendingCount++;
				break;
			case "running":
				runningCount++;
				break;
		}
	}
	return {
		runId: binding.run.runId,
		experimentId: binding.remoteIntent.experimentId,
		aggregate: copyRunState(binding.run.state),
		accuracy: scoredCount === 0 ? null : correctCount / scoredCount,
		scoredCount,
		errorCount,
		cancelledCount,
		interruptedCount,
		pendingCount,
		runningCount,
	};
}

function copyValidation(validation: EvaluationSampleValidation): EvaluationSampleValidation {
	switch (validation.kind) {
		case "valid":
			return { kind: "valid", input: validation.input, expectedOutput: validation.expectedOutput };
		case "invalid_input":
			if (validation.reason === "field_too_large")
				return { kind: "invalid_input", reason: validation.reason, field: validation.field };
			return { kind: "invalid_input", reason: validation.reason };
	}
}

function copyRunState(state: EvaluationRunState): EvaluationRunState {
	switch (state.kind) {
		case "pending":
		case "completed":
		case "cancelled":
			return { kind: state.kind };
		case "running":
			return { kind: "running" };
		case "failed":
			return { kind: "failed", code: state.code };
		case "interrupted":
			return { kind: "interrupted", reason: state.reason };
	}
}

function copyItemState(state: EvaluationRunItemState): EvaluationRunItemState {
	switch (state.kind) {
		case "pending":
			return { kind: "pending" };
		case "running":
			return { kind: "running", startedAt: state.startedAt };
		case "scored":
			return {
				kind: "scored",
				output: state.output,
				score: state.score,
				durationMs: state.durationMs,
				...(state.startedAt === undefined ? {} : { startedAt: state.startedAt }),
			};
		case "task_failed":
			return {
				kind: "task_failed",
				code: state.code,
				...(state.durationMs === undefined ? {} : { durationMs: state.durationMs }),
				...(state.startedAt === undefined ? {} : { startedAt: state.startedAt }),
			};
		case "infrastructure_failed":
			return {
				kind: "infrastructure_failed",
				code: state.code,
				...(state.durationMs === undefined ? {} : { durationMs: state.durationMs }),
				...(state.startedAt === undefined ? {} : { startedAt: state.startedAt }),
			};
		case "cancelled":
			return {
				kind: "cancelled",
				...(state.durationMs === undefined ? {} : { durationMs: state.durationMs }),
				...(state.startedAt === undefined ? {} : { startedAt: state.startedAt }),
			};
		case "interrupted":
			return {
				kind: "interrupted",
				reason: state.reason,
				...(state.durationMs === undefined ? {} : { durationMs: state.durationMs }),
				...(state.startedAt === undefined ? {} : { startedAt: state.startedAt }),
			};
	}
}

function isCanonicalUuid(value: unknown): value is string {
	return typeof value === "string" && canonicalUuidPattern.test(value);
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
	const keys = Object.keys(value);
	return keys.length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sameTarget(left: EvaluationTarget, right: EvaluationTarget): boolean {
	return left.url === right.url && left.workspace === right.workspace;
}
