// Reads bound Opik experiments and projects their comparison associations over local run results.

import { join } from "node:path";
import { normalizeEvaluationTarget } from "../platforms/opik-evaluation.ts";
import { OpikEvaluationWriteClient } from "../platforms/opik-evaluation-write.ts";
import type {
	EvaluationComparison,
	EvaluationComparisonRunBinding,
	EvaluationComparisonSelection,
	EvaluationComparisonSelectionBindings,
} from "./comparison.ts";
import {
	assertEvaluationComparisonBindings,
	buildEvaluationComparison,
	parseEvaluationComparisonSelection,
} from "./comparison.ts";
import { assertExperimentMatches, type EvaluationExperimentStatus } from "./experiment-preparation.ts";
import { type EvaluationRemoteRunIntent, EvaluationRemoteRunStore } from "./remote-run-store.ts";
import { EvaluationRunStore } from "./run-store.ts";
import { EvaluationSnapshotStore } from "./snapshot-store.ts";
import type { EvaluationDatasetSnapshot, EvaluationRunRecord, EvaluationTarget } from "./types.ts";

const operationTimeoutMs = 60_000;
const comparisonPageSize = 25;
const maximumComparisonPages = 8;
const maximumSnapshotItems = 200;

/** Describes the current status observed for one selected remote experiment. */
export interface EvaluationComparisonParentObservation {
	runId: string;
	experimentId: string;
	status: EvaluationExperimentStatus;
}

/** Reports a local comparison projection and its bounded remote association observations. */
export interface EvaluationComparisonReadResult {
	kind: "comparison";
	comparison: EvaluationComparison;
	parents: EvaluationComparisonParentObservation[];
	remoteCompletion: "not_asserted";
}

/** Names the safe local readiness or recovery condition that stopped a comparison read. */
export type EvaluationComparisonReadErrorCode = "not_ready" | "recovery_required";

/** Reports a comparison read that cannot safely produce a complete local projection. */
export class EvaluationComparisonReadError extends Error {
	readonly code: EvaluationComparisonReadErrorCode;

	constructor(code: EvaluationComparisonReadErrorCode, message: string) {
		super(message);
		this.name = "EvaluationComparisonReadError";
		this.code = code;
	}
}

interface BoundRun {
	run: EvaluationRunRecord;
	remoteIntent: EvaluationRemoteRunIntent;
}

type EvaluationComparisonReadContext =
	| { kind: "single"; snapshot: EvaluationDatasetSnapshot; binding: BoundRun }
	| { kind: "pair"; snapshot: EvaluationDatasetSnapshot; left: BoundRun; right: BoundRun };

/** Reads a selected local run or pair and verifies its associated Opik comparison pages. */
export class EvaluationComparisonReader {
	private readonly runStore: EvaluationRunStore;
	private readonly snapshotStore: EvaluationSnapshotStore;
	private readonly remoteRunStore: EvaluationRemoteRunStore;
	private readonly target: EvaluationTarget;

	constructor(agentDir: string, target: EvaluationTarget) {
		this.runStore = new EvaluationRunStore(agentDir);
		this.snapshotStore = new EvaluationSnapshotStore(join(agentDir, "snapshots"));
		this.remoteRunStore = new EvaluationRemoteRunStore(agentDir);
		this.target = normalizeEvaluationTarget(target);
	}

	/** Reads only fresh parent and page GETs, returning a matrix based on the latest local runs. */
	async compare(selectionValue: unknown, callerSignal: AbortSignal): Promise<EvaluationComparisonReadResult> {
		const deadline = Date.now() + operationTimeoutMs;
		const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(operationTimeoutMs)]);
		assertActive(signal, deadline);
		let selection: EvaluationComparisonSelection;
		try {
			selection = parseEvaluationComparisonSelection(selectionValue);
		} catch {
			throw notReady("Evaluation comparison selection is invalid");
		}

		const context = await this.readContext(selection, signal, deadline);
		assertActive(signal, deadline);
		const client = new OpikEvaluationWriteClient(this.target, signal);
		const parents: EvaluationComparisonParentObservation[] = [];
		const bindings = contextBindings(context);
		for (const binding of bindings) {
			const experiment = await client.getExperiment(binding.remoteIntent.experimentId);
			assertActive(signal, deadline);
			if (experiment === null) throw notReady("A selected Opik experiment is unavailable");
			let status: EvaluationExperimentStatus;
			try {
				status = assertExperimentMatches(experiment, binding.remoteIntent);
			} catch {
				throw notReady("A selected Opik experiment does not match its local identity");
			}
			parents.push({
				runId: binding.run.runId,
				experimentId: binding.remoteIntent.experimentId,
				status,
			});
		}

		const experimentIds = bindings.map((binding) => binding.remoteIntent.experimentId);
		const firstPage = await client.getComparison(context.snapshot.datasetId, experimentIds, 1, comparisonPageSize);
		assertActive(signal, deadline);
		const total = assertComparisonPageEnvelope(firstPage, 1, context.snapshot.itemsTotal);
		const pageCount = Math.max(1, Math.ceil(total / comparisonPageSize));
		if (pageCount > maximumComparisonPages) throw notReady("Opik returned too many comparison pages");
		const pages: unknown[] = [firstPage];
		for (let pageNumber = 2; pageNumber <= pageCount; pageNumber++) {
			const page = await client.getComparison(
				context.snapshot.datasetId,
				experimentIds,
				pageNumber,
				comparisonPageSize,
			);
			assertActive(signal, deadline);
			assertComparisonPageEnvelope(page, pageNumber, context.snapshot.itemsTotal, total);
			pages.push(page);
		}

		const latestContext = await this.readLatestContext(context, signal, deadline);
		assertActive(signal, deadline);
		let comparison: EvaluationComparison;
		try {
			comparison = buildEvaluationComparison(
				latestContext.snapshot,
				contextBindingsForProjection(latestContext),
				pages,
			);
		} catch {
			throw notReady("Opik comparison associations do not match the selected local runs");
		}
		assertActive(signal, deadline);
		return { kind: "comparison", comparison, parents, remoteCompletion: "not_asserted" };
	}

	private async readContext(
		selection: EvaluationComparisonSelection,
		signal: AbortSignal,
		deadline: number,
	): Promise<EvaluationComparisonReadContext> {
		if (selection.kind === "single") {
			const run = await this.readReadyRun(selection.runId, signal, deadline);
			const snapshot = await this.readSnapshot(run, signal, deadline);
			const binding = await this.readBinding(run, snapshot, signal, deadline);
			const context: EvaluationComparisonReadContext = { kind: "single", snapshot, binding };
			assertContextBindings(context);
			return context;
		}

		const leftRun = await this.readReadyRun(selection.leftRunId, signal, deadline);
		const rightRun = await this.readReadyRun(selection.rightRunId, signal, deadline);
		if (leftRun.snapshotId !== rightRun.snapshotId) throw notReady("Selected runs do not share one fixed snapshot");
		const snapshot = await this.readSnapshot(leftRun, signal, deadline);
		const left = await this.readBinding(leftRun, snapshot, signal, deadline);
		const right = await this.readBinding(rightRun, snapshot, signal, deadline);
		const context: EvaluationComparisonReadContext = { kind: "pair", snapshot, left, right };
		assertContextBindings(context);
		return context;
	}

	private async readLatestContext(
		context: EvaluationComparisonReadContext,
		signal: AbortSignal,
		deadline: number,
	): Promise<EvaluationComparisonReadContext> {
		if (context.kind === "single") {
			const run = await this.readReadyRun(context.binding.run.runId, signal, deadline);
			const latest: EvaluationComparisonReadContext = {
				kind: "single",
				snapshot: context.snapshot,
				binding: { run, remoteIntent: context.binding.remoteIntent },
			};
			assertContextBindings(latest);
			return latest;
		}

		const leftRun = await this.readReadyRun(context.left.run.runId, signal, deadline);
		const rightRun = await this.readReadyRun(context.right.run.runId, signal, deadline);
		const latest: EvaluationComparisonReadContext = {
			kind: "pair",
			snapshot: context.snapshot,
			left: { run: leftRun, remoteIntent: context.left.remoteIntent },
			right: { run: rightRun, remoteIntent: context.right.remoteIntent },
		};
		assertContextBindings(latest);
		return latest;
	}

	private async readReadyRun(runId: string, signal: AbortSignal, deadline: number): Promise<EvaluationRunRecord> {
		assertActive(signal, deadline);
		const result = await this.runStore.read(runId);
		assertActive(signal, deadline);
		if (result.kind === "missing") throw notReady("Selected evaluation run is unavailable");
		if (result.kind === "recovery_required")
			throw new EvaluationComparisonReadError("recovery_required", "Selected evaluation run requires recovery");
		if (result.record.state.kind === "pending" || result.record.state.kind === "running")
			throw notReady("Selected evaluation run is still active");
		return result.record;
	}

	private async readSnapshot(
		run: EvaluationRunRecord,
		signal: AbortSignal,
		deadline: number,
	): Promise<EvaluationDatasetSnapshot> {
		assertActive(signal, deadline);
		const snapshot = await this.snapshotStore.read(run.snapshotId);
		assertActive(signal, deadline);
		if (!snapshot) throw notReady("Selected evaluation snapshot is unavailable");
		if (!sameTarget(snapshot.target, this.target) || !sameTarget(run.target, this.target))
			throw notReady("Selected evaluation target does not match the server target");
		return snapshot;
	}

	private async readBinding(
		run: EvaluationRunRecord,
		snapshot: EvaluationDatasetSnapshot,
		signal: AbortSignal,
		deadline: number,
	): Promise<BoundRun> {
		assertActive(signal, deadline);
		let remoteIntent: EvaluationRemoteRunIntent | null;
		try {
			remoteIntent = await this.remoteRunStore.readIntent(run, snapshot, this.target);
		} catch {
			assertActive(signal, deadline);
			throw notReady("Selected evaluation run has no valid remote intent");
		}
		assertActive(signal, deadline);
		if (!remoteIntent) throw notReady("Selected evaluation run has no remote intent");
		return { run, remoteIntent };
	}
}

function assertContextBindings(context: EvaluationComparisonReadContext): void {
	try {
		assertEvaluationComparisonBindings(context.snapshot, contextBindingsForProjection(context));
	} catch {
		throw notReady("Selected evaluation bindings are inconsistent");
	}
}

function contextBindings(context: EvaluationComparisonReadContext): EvaluationComparisonRunBinding[] {
	switch (context.kind) {
		case "single":
			return [context.binding];
		case "pair":
			return [context.left, context.right];
	}
}

function contextBindingsForProjection(context: EvaluationComparisonReadContext): EvaluationComparisonSelectionBindings {
	switch (context.kind) {
		case "single":
			return { kind: "single", binding: context.binding };
		case "pair":
			return { kind: "pair", left: context.left, right: context.right };
	}
}

function assertComparisonPageEnvelope(
	value: unknown,
	pageNumber: number,
	snapshotCount: number,
	expectedTotal?: number,
): number {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		throw notReady("Opik returned an invalid comparison page");
	if (
		!("content" in value) ||
		!("page" in value) ||
		!("size" in value) ||
		!("total" in value) ||
		!Array.isArray(value.content) ||
		value.page !== pageNumber ||
		value.size !== comparisonPageSize
	)
		throw notReady("Opik returned an invalid comparison page");
	if (typeof value.total !== "number" || !Number.isSafeInteger(value.total) || value.total < 0)
		throw notReady("Opik returned an invalid comparison total");
	if (value.total > maximumSnapshotItems || value.total > snapshotCount)
		throw notReady("Opik comparison total exceeds the fixed snapshot");
	if (expectedTotal !== undefined && value.total !== expectedTotal)
		throw notReady("Opik comparison total changed between pages");
	const expectedRows = Math.max(0, Math.min(comparisonPageSize, value.total - (pageNumber - 1) * comparisonPageSize));
	if (value.content.length !== expectedRows) throw notReady("Opik comparison page row count is inconsistent");
	return value.total;
}

function assertActive(signal: AbortSignal, deadline: number): void {
	if (signal.aborted || Date.now() >= deadline)
		throw notReady("Evaluation comparison read was cancelled or exceeded its deadline");
}

function notReady(message: string): EvaluationComparisonReadError {
	return new EvaluationComparisonReadError("not_ready", message);
}

function sameTarget(left: EvaluationTarget, right: EvaluationTarget): boolean {
	return left.url === right.url && left.workspace === right.workspace;
}
