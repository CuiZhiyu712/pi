// Schedules one durable evaluation run at a time and recovers only known-pending items.

import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { EvaluationExperimentFinalizationResult, ExperimentFinalizationInput } from "./experiment-finalization.ts";
import type {
	EvaluationExperimentPreparationResult,
	EvaluationExperimentReconciliationResult,
} from "./experiment-preparation.ts";
import type { EvaluationRunItemResult } from "./run-item-results.ts";
import type { EvaluationRunLifecycle } from "./run-lifecycle.ts";
import type { EvaluationRunLease, EvaluationRunRead, EvaluationRunStore } from "./run-store.ts";
import type { EvaluationRunner, EvaluationRunnerOutcome } from "./runner.ts";
import { evaluateExactMatch } from "./runner.ts";
import type { EvaluationSnapshotStore } from "./snapshot-store.ts";
import type {
	EvaluationDatasetSnapshot,
	EvaluationRunItemState,
	EvaluationRunRecord,
	EvaluationRunState,
	EvaluationSampleValidation,
} from "./types.ts";

const runBudgetMs = 10 * 60 * 1000;
const clientRequestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface EvaluationRunHandle {
	run: EvaluationRunRecord;
	completion: Promise<EvaluationRunRecord>;
}

type LaunchMode = "start" | "resume" | "finalize";
type CancelReason = "cancelled" | "deadline_exceeded";
type FinalizationStatus = Extract<EvaluationExperimentFinalizationResult, { kind: "confirmed" }>["status"];

type FinalizationProbe = { kind: "awaiting" } | { kind: "finished"; record: EvaluationRunRecord };

interface ActiveProcessRun {
	runId: string;
	owner: LocalRunController;
	mode: LaunchMode;
	started: Promise<EvaluationRunHandle>;
	abortController: AbortController;
	lease?: EvaluationRunLease;
	completion?: Promise<EvaluationRunRecord>;
	cancelReason?: CancelReason;
}

let activeProcessRun: ActiveProcessRun | undefined;

/** Owns run creation, serial item scheduling, cancellation, and explicit recovery. */
export class LocalRunController {
	private readonly runStore: EvaluationRunStore;
	private readonly snapshotStore: EvaluationSnapshotStore;
	private readonly runner: EvaluationRunner;
	private readonly lifecycle: EvaluationRunLifecycle;
	private closing = false;

	constructor(
		runStore: EvaluationRunStore,
		snapshotStore: EvaluationSnapshotStore,
		runner: EvaluationRunner,
		lifecycle: EvaluationRunLifecycle,
	) {
		this.runStore = runStore;
		this.snapshotStore = snapshotStore;
		this.runner = runner;
		this.lifecycle = lifecycle;
	}

	/** Creates a run pinned to one already validated immutable snapshot. */
	async create(snapshotId: string): Promise<EvaluationRunRecord> {
		this.assertOpen();
		const snapshot = await this.snapshotStore.read(snapshotId);
		if (!snapshot) throw new Error("Evaluation snapshot does not exist");
		const record = createPendingRecord(snapshot, randomUUID());
		await this.runStore.create(record);
		return record;
	}

	/** Creates or recovers the run pinned to one canonical client request ID without starting it. */
	async createForRequest(snapshotId: string, clientRequestId: string): Promise<EvaluationRunRead> {
		this.assertOpen();
		if (!clientRequestIdPattern.test(clientRequestId))
			throw new Error("Evaluation client request ID must be a canonical lowercase UUIDv4");
		const snapshot = await this.snapshotStore.read(snapshotId);
		if (!snapshot) throw new Error("Evaluation snapshot does not exist");
		const candidate = createPendingRecord(snapshot, clientRequestId);
		const creation = await this.runStore.createOrRead(candidate);
		if (creation.kind === "existing") assertSnapshotBinding(creation.inspection.record, snapshot);
		const inspection = await this.get(clientRequestId);
		if (inspection.kind === "missing") throw new Error("Evaluation run disappeared during request creation");
		assertSnapshotBinding(inspection.record, snapshot);
		return inspection;
	}

	/** Starts a pending run once and returns its durable state plus completion promise. */
	start(runId: string): Promise<EvaluationRunHandle> {
		return this.launch(runId, "start");
	}

	/** Resumes only pending items after explicit user action and a clear lease. */
	resume(runId: string): Promise<EvaluationRunHandle> {
		return this.launch(runId, "resume");
	}

	/** Reconciles or explicitly finalizes an Opik run without rerunning its samples. */
	finalize(runId: string): Promise<EvaluationRunHandle> {
		if (this.lifecycle.kind === "local")
			return Promise.reject(new Error("Local evaluation runs do not support experiment finalization"));
		return this.launch(runId, "finalize");
	}

	/** Cancels the active run and waits for runner cleanup and its final durable write. */
	async cancel(runId: string): Promise<EvaluationRunRecord> {
		const active = activeProcessRun;
		if (!active || active.owner !== this || active.runId !== runId) {
			const inspection = await this.get(runId);
			if (inspection.kind === "recovery_required") throw new EvaluationRecoveryRequiredError(inspection.leasePath);
			throw new EvaluationRunNotActiveError();
		}
		active.cancelReason ??= "cancelled";
		active.abortController.abort();
		const handle = await active.started;
		return handle.completion;
	}

	/** Reads a run without modifying unknown or stale leased records. */
	async get(runId: string): Promise<EvaluationRunRead> {
		const active = activeProcessRun;
		if (active?.owner === this && active.runId === runId && active.lease) {
			const record = await active.owner.runStore.readOwned(runId, active.lease);
			return record ? { kind: "ready", record } : { kind: "missing" };
		}
		return this.runStore.read(runId);
	}

	/** Lists runs and reports exact lease paths whenever their owner is unknown. */
	async list(): Promise<EvaluationRunRead[]> {
		const entries = await this.runStore.list();
		const active = activeProcessRun;
		if (active?.owner !== this || !active.lease) return entries;
		const lease = active.lease;
		return Promise.all(
			entries.map(async (entry) => {
				if (entry.kind === "missing" || entry.record.runId !== active.runId) return entry;
				const record = await active.owner.runStore.readOwned(active.runId, lease);
				return record ? { kind: "ready" as const, record } : { kind: "missing" as const };
			}),
		);
	}

	/** Rejects new work, cancels any process-active run, and waits for it to settle. */
	async settle(): Promise<void> {
		this.closing = true;
		const active = activeProcessRun;
		if (!active || active.owner !== this) return;
		active.cancelReason ??= "cancelled";
		active.abortController.abort();
		const handle = await active.started;
		await handle.completion;
	}

	private launch(runId: string, mode: LaunchMode): Promise<EvaluationRunHandle> {
		if (this.closing) return Promise.reject(new Error("Evaluation controller is settled"));
		const active = activeProcessRun;
		if (active) {
			const sameModeGroup = (active.mode === "finalize") === (mode === "finalize");
			if (active.owner === this && active.runId === runId && sameModeGroup) return active.started;
			return Promise.reject(new EvaluationRunBusyError());
		}
		let resolveStarted: (handle: EvaluationRunHandle) => void = () => {};
		let rejectStarted: (error: unknown) => void = () => {};
		const started = new Promise<EvaluationRunHandle>((resolve, reject) => {
			resolveStarted = resolve;
			rejectStarted = reject;
		});
		const slot: ActiveProcessRun = {
			runId,
			owner: this,
			mode,
			started,
			abortController: new AbortController(),
		};
		// Reserve the process-wide gate before initialization reaches its first await.
		activeProcessRun = slot;
		void this.initialize(slot, mode).then(resolveStarted, rejectStarted);
		return started;
	}

	private async initialize(slot: ActiveProcessRun, mode: LaunchMode): Promise<EvaluationRunHandle> {
		let lease: EvaluationRunLease | undefined;
		let preserveLeaseOnFailure = false;
		try {
			const inspection = await this.runStore.read(slot.runId);
			if (inspection.kind === "missing") throw new Error("Evaluation run does not exist");
			if (inspection.kind === "recovery_required") throw new EvaluationRecoveryRequiredError(inspection.leasePath);
			let record = inspection.record;
			const initialSnapshot = await this.snapshotStore.read(record.snapshotId);
			if (!initialSnapshot) throw new Error("Evaluation snapshot does not exist");
			assertSnapshotBinding(record, initialSnapshot);
			if (mode === "start" && record.state.kind === "completed") {
				this.clearActive(slot);
				return resolvedHandle(record);
			}
			if (mode === "start" && record.state.kind !== "pending")
				throw new Error("Only a new pending evaluation run can start; use explicit resume");
			if (mode === "resume" && record.state.kind === "completed")
				throw new Error("A completed evaluation run cannot be resumed");
			if (mode === "resume" && record.state.kind === "pending")
				throw new Error("A pending evaluation run must be started, not resumed");
			if (mode === "finalize") assertFinalizationEligible(record);
			lease = await this.runStore.acquireLease(slot.runId);
			slot.lease = lease;
			const stored = await this.runStore.readOwned(slot.runId, lease);
			if (!stored) throw new Error("Evaluation run disappeared before it could start");
			record = stored;
			const snapshot = await this.snapshotStore.read(record.snapshotId);
			if (!snapshot) throw new Error("Evaluation snapshot does not exist");
			assertSnapshotBinding(record, snapshot);
			if (mode === "start" && record.state.kind !== "pending")
				throw new Error("Evaluation run state changed before it could start");
			if (mode === "resume" && record.state.kind === "completed")
				throw new Error("A completed evaluation run cannot be resumed");
			if (mode === "resume" && record.state.kind === "pending")
				throw new Error("A pending evaluation run must be started, not resumed");
			if (mode === "finalize") {
				assertFinalizationEligible(record);
				if (this.lifecycle.kind !== "opik")
					throw new Error("Local evaluation runs do not support experiment finalization");
				preserveLeaseOnFailure = true;
				const completion = this.executeFinalize(slot, lease, record, this.lifecycle);
				slot.completion = completion;
				return { run: record, completion };
			}
			const hasPendingOrRunning = record.items.some(
				(item) => item.state.kind === "pending" || item.state.kind === "running",
			);
			if (mode === "resume" && this.lifecycle.kind === "local" && !hasPendingOrRunning) {
				if (record.state.kind === "running") {
					record = { ...record, state: finalRunState(record.items) };
					await this.runStore.update(record, lease);
				}
				await lease.release();
				slot.lease = undefined;
				this.clearActive(slot);
				return resolvedHandle(record);
			}
			if (mode === "resume" && record.deadlineAt === null)
				throw new Error("Evaluation run has no original deadline and cannot be resumed");
			if (mode === "resume" && Date.parse(record.deadlineAt!) <= Date.now()) {
				record = replaceRunningItems(record, "deadline_exceeded");
				record = {
					...record,
					state:
						this.lifecycle.kind === "opik"
							? { kind: "interrupted", reason: "remote_results_unresolved" }
							: finalRunState(record.items, "deadline_exceeded"),
				};
				if (this.lifecycle.kind === "opik") preserveLeaseOnFailure = true;
				await this.runStore.update(record, lease);
				if (this.lifecycle.kind === "opik") {
					const completion = this.executeExpiredResume(slot, lease, record, this.lifecycle);
					slot.completion = completion;
					return { run: record, completion };
				}
				await lease.release();
				slot.lease = undefined;
				this.clearActive(slot);
				return resolvedHandle(record);
			}
			const resumedStartedAt =
				mode === "resume"
					? record.items.map((item) => (item.state.kind === "running" ? item.state.startedAt : undefined))
					: [];
			if (mode === "start") {
				record = {
					...record,
					deadlineAt: new Date(Date.now() + runBudgetMs).toISOString(),
					state: { kind: "running" },
				};
			} else {
				record = replaceRunningItems(record, "process_restarted");
				record = { ...record, state: { kind: "running" } };
			}
			if (this.lifecycle.kind === "opik") preserveLeaseOnFailure = true;
			await this.runStore.update(record, lease);
			if (
				this.lifecycle.kind === "opik" &&
				mode === "resume" &&
				record.deadlineAt !== null &&
				Date.parse(record.deadlineAt) <= Date.now()
			) {
				record = replaceResumedRunningItemsWithDeadline(record, resumedStartedAt);
				record = {
					...record,
					state: { kind: "interrupted", reason: "remote_results_unresolved" },
				};
				await this.runStore.update(record, lease);
				const completion = this.executeExpiredResume(slot, lease, record, this.lifecycle);
				slot.completion = completion;
				return { run: record, completion };
			}
			const completion = this.execute(slot, lease, snapshot, record, mode);
			slot.completion = completion;
			return { run: record, completion };
		} catch (error) {
			try {
				if (lease && !preserveLeaseOnFailure) {
					if (this.lifecycle.kind === "local") await lease.release().catch(() => undefined);
					else await lease.release();
				}
			} finally {
				slot.lease = undefined;
				this.clearActive(slot);
			}
			throw error;
		}
	}

	private execute(
		slot: ActiveProcessRun,
		lease: EvaluationRunLease,
		snapshot: EvaluationDatasetSnapshot,
		initial: EvaluationRunRecord,
		mode: "start" | "resume",
	): Promise<EvaluationRunRecord> {
		const lifecycle = this.lifecycle;
		if (lifecycle.kind === "local") return this.executeLocal(slot, lease, snapshot, initial);
		return this.executeOpik(slot, lease, snapshot, initial, mode, lifecycle);
	}

	private async executeLocal(
		slot: ActiveProcessRun,
		lease: EvaluationRunLease,
		snapshot: EvaluationDatasetSnapshot,
		initial: EvaluationRunRecord,
	): Promise<EvaluationRunRecord> {
		let record = initial;
		let finalWriteCompleted = false;
		const deadline = Date.parse(record.deadlineAt!);
		const timeout = setTimeout(() => this.abortForDeadline(slot), Math.max(0, deadline - Date.now()));
		try {
			for (let index = 0; index < record.items.length; index++) {
				if (this.stopForCancellation(slot, deadline)) break;
				const item = record.items[index]!;
				if (item.state.kind !== "pending") continue;
				const snapshotItem = snapshot.items[index]!;
				if (snapshotItem.validation.kind === "invalid_input") {
					const startedAt = new Date().toISOString();
					record = replaceItem(record, index, { kind: "task_failed", code: "invalid_input", startedAt });
					await this.runStore.update(record, lease);
					continue;
				}
				const sampleStartedAt = new Date().toISOString();
				record = replaceItem(record, index, { kind: "running", startedAt: sampleStartedAt });
				await this.runStore.update(record, lease);
				if (this.stopForCancellation(slot, deadline)) {
					const state =
						slot.cancelReason === "deadline_exceeded"
							? { kind: "pending" as const }
							: { kind: "cancelled" as const, startedAt: sampleStartedAt };
					record = replaceItem(record, index, state);
					await this.runStore.update(record, lease);
					break;
				}
				const startedAt = performance.now();
				const outcome = await this.runSample(snapshotItem.validation, item.sampleId, slot.abortController.signal);
				const durationMs = Math.max(0, performance.now() - startedAt);
				if (this.stopForCancellation(slot, deadline)) {
					const state: EvaluationRunItemState =
						slot.cancelReason === "deadline_exceeded"
							? { kind: "interrupted", reason: "deadline_exceeded", durationMs, startedAt: sampleStartedAt }
							: { kind: "cancelled", durationMs, startedAt: sampleStartedAt };
					record = replaceItem(record, index, state);
					await this.runStore.update(record, lease);
					break;
				}
				const itemState = stateForOutcome(snapshotItem.validation, outcome, durationMs, sampleStartedAt);
				record = replaceItem(record, index, itemState);
				await this.runStore.update(record, lease);
				if (itemState.kind === "infrastructure_failed" || itemState.kind === "cancelled") break;
			}
			record = { ...record, state: finalRunState(record.items, slot.cancelReason) };
			await this.runStore.update(record, lease);
			finalWriteCompleted = true;
			return record;
		} finally {
			clearTimeout(timeout);
			try {
				if (finalWriteCompleted) await lease.release();
			} finally {
				this.clearActive(slot);
			}
		}
	}

	private async executeFinalize(
		slot: ActiveProcessRun,
		lease: EvaluationRunLease,
		initial: EvaluationRunRecord,
		lifecycle: Extract<EvaluationRunLifecycle, { kind: "opik" }>,
	): Promise<EvaluationRunRecord> {
		let finalWriteCompleted = false;
		const deadline = Date.parse(initial.deadlineAt!);
		const timeout =
			deadline > Date.now() ? setTimeout(() => this.abortForDeadline(slot), deadline - Date.now()) : undefined;
		try {
			const record = await this.reconcileAndFinalize(slot, lease, initial, lifecycle);
			finalWriteCompleted = true;
			return record;
		} finally {
			if (timeout) clearTimeout(timeout);
			try {
				if (finalWriteCompleted) await lease.release();
			} finally {
				this.clearActive(slot);
			}
		}
	}

	private async reconcileExistingFinalization(
		slot: ActiveProcessRun,
		lease: EvaluationRunLease,
		lifecycle: Extract<EvaluationRunLifecycle, { kind: "opik" }>,
		record: EvaluationRunRecord,
	): Promise<FinalizationProbe> {
		if (slot.abortController.signal.aborted)
			return { kind: "finished", record: await this.persistRemoteUnresolved(record, lease) };
		let result: EvaluationExperimentFinalizationResult;
		try {
			result = await lifecycle.finalizer.reconcile(this.finalizationInput(slot, lease, lifecycle));
		} catch (error) {
			if (slot.abortController.signal.aborted && isFinalizationCancellation(error))
				return { kind: "finished", record: await this.persistRemoteUnresolved(record, lease) };
			throw error;
		}
		if (slot.abortController.signal.aborted)
			return { kind: "finished", record: await this.persistRemoteUnresolved(record, lease) };
		if (result.kind === "awaiting_explicit_finalize") return { kind: "awaiting" };
		if (result.kind === "confirmed") {
			const confirmed = await this.persistConfirmedFinalState(record, lease, result.status, slot);
			return { kind: "finished", record: confirmed };
		}
		return { kind: "finished", record: await this.persistRemoteUnresolved(record, lease) };
	}

	private async reconcileAndFinalize(
		slot: ActiveProcessRun,
		lease: EvaluationRunLease,
		record: EvaluationRunRecord,
		lifecycle: Extract<EvaluationRunLifecycle, { kind: "opik" }>,
	): Promise<EvaluationRunRecord> {
		if (slot.abortController.signal.aborted) return this.persistRemoteUnresolved(record, lease);
		let result: EvaluationExperimentFinalizationResult;
		try {
			result = await lifecycle.finalizer.reconcile(this.finalizationInput(slot, lease, lifecycle));
		} catch (error) {
			if (slot.abortController.signal.aborted && isFinalizationCancellation(error))
				return this.persistRemoteUnresolved(record, lease);
			throw error;
		}
		if (slot.abortController.signal.aborted) return this.persistRemoteUnresolved(record, lease);
		return this.settleFinalizationResult(slot, lease, record, lifecycle, result);
	}

	private async settleFinalizationResult(
		slot: ActiveProcessRun,
		lease: EvaluationRunLease,
		record: EvaluationRunRecord,
		lifecycle: Extract<EvaluationRunLifecycle, { kind: "opik" }>,
		result: EvaluationExperimentFinalizationResult,
	): Promise<EvaluationRunRecord> {
		if (slot.abortController.signal.aborted) return this.persistRemoteUnresolved(record, lease);
		if (result.kind === "confirmed") return this.persistConfirmedFinalState(record, lease, result.status, slot);
		if (result.kind === "outcome_unknown" || result.kind === "not_ready")
			return this.persistRemoteUnresolved(record, lease);

		const finalState = finalRunState(record.items);
		if (hasIncompleteItems(record) || !isTerminalRunState(finalState))
			return this.persistRemoteUnresolved(record, lease);
		if (!sameRunState(record.state, finalState)) {
			record = { ...record, state: finalState };
			await this.runStore.update(record, lease);
			if (slot.abortController.signal.aborted) return this.persistRemoteUnresolved(record, lease);
		}
		if (record.deadlineAt === null || Date.parse(record.deadlineAt) <= Date.now())
			return this.persistRemoteUnresolved(record, lease);

		let finalized: EvaluationExperimentFinalizationResult;
		try {
			finalized = await lifecycle.finalizer.finalize(this.finalizationInput(slot, lease, lifecycle));
		} catch (error) {
			if (slot.abortController.signal.aborted && isFinalizationCancellation(error))
				return this.persistRemoteUnresolved(record, lease);
			throw error;
		}
		if (slot.abortController.signal.aborted) return this.persistRemoteUnresolved(record, lease);
		if (record.deadlineAt === null || Date.parse(record.deadlineAt) <= Date.now()) {
			this.abortForDeadline(slot);
			return this.persistRemoteUnresolved(record, lease);
		}
		if (finalized.kind !== "confirmed") return this.persistRemoteUnresolved(record, lease);
		return this.persistConfirmedFinalState(record, lease, finalized.status, slot);
	}

	private async persistConfirmedFinalState(
		record: EvaluationRunRecord,
		lease: EvaluationRunLease,
		status: FinalizationStatus,
		slot: ActiveProcessRun,
	): Promise<EvaluationRunRecord> {
		const state = finalRunState(record.items);
		if (hasIncompleteItems(record) || !isTerminalRunState(state))
			throw new Error("Confirmed Opik finalization conflicts with incomplete run item facts");
		assertFinalizationStatus(state, status);
		const confirmed = { ...record, state };
		await this.runStore.update(confirmed, lease);
		if (slot.abortController.signal.aborted) return this.persistRemoteUnresolved(confirmed, lease);
		return confirmed;
	}

	private async settleOpikCancellation(
		slot: ActiveProcessRun,
		lease: EvaluationRunLease,
		record: EvaluationRunRecord,
		lifecycle: Extract<EvaluationRunLifecycle, { kind: "opik" }>,
		mode: "start" | "resume",
	): Promise<EvaluationRunRecord> {
		if (mode === "resume") return this.persistRemoteUnresolved(record, lease);
		const state = finalRunState(record.items, slot.cancelReason);
		if (hasIncompleteItems(record) || !isTerminalRunState(state))
			return this.persistFinalState(record, lease, slot.cancelReason);
		const terminal = { ...record, state };
		await this.runStore.update(terminal, lease);
		if (slot.abortController.signal.aborted) return this.persistRemoteUnresolved(terminal, lease);
		return this.reconcileAndFinalize(slot, lease, terminal, lifecycle);
	}

	private finalizationInput(
		slot: ActiveProcessRun,
		lease: EvaluationRunLease,
		lifecycle: Extract<EvaluationRunLifecycle, { kind: "opik" }>,
	): ExperimentFinalizationInput {
		return { runId: slot.runId, lease, target: lifecycle.target, signal: slot.abortController.signal };
	}

	private async executeOpik(
		slot: ActiveProcessRun,
		lease: EvaluationRunLease,
		snapshot: EvaluationDatasetSnapshot,
		initial: EvaluationRunRecord,
		mode: "start" | "resume",
		lifecycle: Extract<EvaluationRunLifecycle, { kind: "opik" }>,
	): Promise<EvaluationRunRecord> {
		let record = initial;
		let finalWriteCompleted = false;
		const deadline = Date.parse(record.deadlineAt!);
		const timeout = setTimeout(() => this.abortForDeadline(slot), Math.max(0, deadline - Date.now()));
		const pendingRemoteResults = new Set<number>();
		if (mode === "resume") {
			record.items.forEach((item, index) => {
				if (isPublishableTerminal(item.state)) pendingRemoteResults.add(index);
			});
		}
		const input = {
			runId: slot.runId,
			lease,
			target: lifecycle.target,
			signal: slot.abortController.signal,
		};
		try {
			if (this.stopForCancellation(slot, deadline)) {
				record = await this.settleOpikCancellation(slot, lease, record, lifecycle, mode);
				finalWriteCompleted = true;
				return record;
			}
			if (mode === "resume") {
				const probe = await this.reconcileExistingFinalization(slot, lease, lifecycle, record);
				if (probe.kind === "finished") {
					record = probe.record;
					finalWriteCompleted = true;
					return record;
				}
				if (this.stopForCancellation(slot, deadline)) {
					record = await this.persistRemoteUnresolved(record, lease);
					finalWriteCompleted = true;
					return record;
				}
			}

			let preparation: EvaluationExperimentPreparationResult;
			try {
				preparation = await lifecycle.preparer.prepare(input);
			} catch (error) {
				if (!slot.abortController.signal.aborted) throw error;
				record = await this.persistRemoteUnresolved(record, lease);
				finalWriteCompleted = true;
				return record;
			}
			if (preparation.kind === "outcome_unknown") {
				record = await this.persistRemoteUnresolved(record, lease);
				finalWriteCompleted = true;
				return record;
			}
			if (this.stopForCancellation(slot, deadline)) {
				if (pendingRemoteResults.size > 0) record = await this.persistRemoteUnresolved(record, lease);
				else record = await this.settleOpikCancellation(slot, lease, record, lifecycle, mode);
				finalWriteCompleted = true;
				return record;
			}

			if (mode === "resume") {
				for (const index of pendingRemoteResults) {
					if (this.stopForCancellation(slot, deadline)) {
						record = await this.persistRemoteUnresolved(record, lease);
						finalWriteCompleted = true;
						return record;
					}
					const item = record.items[index]!;
					let publication: EvaluationRunItemResult;
					try {
						publication = await lifecycle.publisher.publish({ ...input, sampleId: item.sampleId });
					} catch (error) {
						if (!slot.abortController.signal.aborted) throw error;
						record = await this.persistRemoteUnresolved(record, lease);
						finalWriteCompleted = true;
						return record;
					}
					if (publication.kind !== "confirmed") {
						record = await this.persistRemoteUnresolved(record, lease);
						finalWriteCompleted = true;
						return record;
					}
					pendingRemoteResults.delete(index);
					if (this.stopForCancellation(slot, deadline)) {
						if (pendingRemoteResults.size > 0) record = await this.persistRemoteUnresolved(record, lease);
						else record = await this.settleOpikCancellation(slot, lease, record, lifecycle, mode);
						finalWriteCompleted = true;
						return record;
					}
				}
			}

			for (let index = 0; index < record.items.length; index++) {
				if (this.stopForCancellation(slot, deadline)) break;
				const item = record.items[index]!;
				if (item.state.kind !== "pending") continue;
				const snapshotItem = snapshot.items[index]!;
				if (snapshotItem.validation.kind === "invalid_input") {
					record = replaceItem(record, index, {
						kind: "task_failed",
						code: "invalid_input",
						startedAt: new Date().toISOString(),
					});
					await this.runStore.update(record, lease);
					pendingRemoteResults.add(index);
					if (this.stopForCancellation(slot, deadline)) {
						record = await this.persistRemoteUnresolved(record, lease);
						finalWriteCompleted = true;
						return record;
					}
					let publication: EvaluationRunItemResult;
					try {
						publication = await lifecycle.publisher.publish({ ...input, sampleId: item.sampleId });
					} catch (error) {
						if (!slot.abortController.signal.aborted) throw error;
						record = await this.persistRemoteUnresolved(record, lease);
						finalWriteCompleted = true;
						return record;
					}
					if (publication.kind !== "confirmed") {
						record = await this.persistRemoteUnresolved(record, lease);
						finalWriteCompleted = true;
						return record;
					}
					pendingRemoteResults.delete(index);
					if (this.stopForCancellation(slot, deadline)) break;
					continue;
				}

				const sampleStartedAt = new Date().toISOString();
				record = replaceItem(record, index, { kind: "running", startedAt: sampleStartedAt });
				await this.runStore.update(record, lease);
				if (this.stopForCancellation(slot, deadline)) {
					const state =
						slot.cancelReason === "deadline_exceeded"
							? { kind: "pending" as const }
							: { kind: "cancelled" as const, startedAt: sampleStartedAt };
					record = replaceItem(record, index, state);
					await this.runStore.update(record, lease);
					break;
				}
				const startedAt = performance.now();
				const outcome = await this.runSample(snapshotItem.validation, item.sampleId, slot.abortController.signal);
				const durationMs = Math.max(0, performance.now() - startedAt);
				if (this.stopForCancellation(slot, deadline)) {
					const state: EvaluationRunItemState =
						slot.cancelReason === "deadline_exceeded"
							? { kind: "interrupted", reason: "deadline_exceeded", durationMs, startedAt: sampleStartedAt }
							: { kind: "cancelled", durationMs, startedAt: sampleStartedAt };
					record = replaceItem(record, index, state);
					await this.runStore.update(record, lease);
					break;
				}
				const itemState = stateForOutcome(snapshotItem.validation, outcome, durationMs, sampleStartedAt);
				record = replaceItem(record, index, itemState);
				await this.runStore.update(record, lease);
				if (isPublishableTerminal(itemState)) {
					pendingRemoteResults.add(index);
					if (this.stopForCancellation(slot, deadline)) {
						record = await this.persistRemoteUnresolved(record, lease);
						finalWriteCompleted = true;
						return record;
					}
					let publication: EvaluationRunItemResult;
					try {
						publication = await lifecycle.publisher.publish({ ...input, sampleId: item.sampleId });
					} catch (error) {
						if (!slot.abortController.signal.aborted) throw error;
						record = await this.persistRemoteUnresolved(record, lease);
						finalWriteCompleted = true;
						return record;
					}
					if (publication.kind !== "confirmed") {
						record = await this.persistRemoteUnresolved(record, lease);
						finalWriteCompleted = true;
						return record;
					}
					pendingRemoteResults.delete(index);
					if (this.stopForCancellation(slot, deadline)) break;
				}
				if (itemState.kind === "infrastructure_failed" || itemState.kind === "cancelled") break;
			}

			const finalState = finalRunState(record.items, slot.cancelReason);
			if (!hasIncompleteItems(record) && isTerminalRunState(finalState)) {
				record = { ...record, state: finalState };
				await this.runStore.update(record, lease);
				record = await this.reconcileAndFinalize(slot, lease, record, lifecycle);
			} else {
				record = await this.persistFinalState(record, lease, slot.cancelReason);
			}
			finalWriteCompleted = true;
			return record;
		} finally {
			clearTimeout(timeout);
			try {
				if (finalWriteCompleted) await lease.release();
			} finally {
				this.clearActive(slot);
			}
		}
	}

	private async executeExpiredResume(
		slot: ActiveProcessRun,
		lease: EvaluationRunLease,
		initial: EvaluationRunRecord,
		lifecycle: Extract<EvaluationRunLifecycle, { kind: "opik" }>,
	): Promise<EvaluationRunRecord> {
		let record = initial;
		let finalWriteCompleted = false;
		const input = {
			runId: slot.runId,
			lease,
			target: lifecycle.target,
			signal: slot.abortController.signal,
		};
		try {
			if (slot.abortController.signal.aborted) {
				record = await this.persistRemoteUnresolved(record, lease);
				finalWriteCompleted = true;
				return record;
			}
			const finalizationProbe = await this.reconcileExistingFinalization(slot, lease, lifecycle, record);
			if (finalizationProbe.kind === "finished") {
				record = finalizationProbe.record;
				finalWriteCompleted = true;
				return record;
			}
			if (slot.abortController.signal.aborted) {
				record = await this.persistRemoteUnresolved(record, lease);
				finalWriteCompleted = true;
				return record;
			}
			let parent: EvaluationExperimentReconciliationResult;
			try {
				parent = await lifecycle.preparer.reconcile(input);
			} catch (error) {
				if (!slot.abortController.signal.aborted) throw error;
				record = await this.persistRemoteUnresolved(record, lease);
				finalWriteCompleted = true;
				return record;
			}
			if (parent.kind !== "confirmed") {
				record = await this.persistRemoteUnresolved(record, lease);
				finalWriteCompleted = true;
				return record;
			}

			const publishableIndexes = record.items.flatMap((item, index) =>
				isPublishableTerminal(item.state) ? [index] : [],
			);
			if (slot.abortController.signal.aborted && publishableIndexes.length > 0) {
				record = await this.persistRemoteUnresolved(record, lease);
				finalWriteCompleted = true;
				return record;
			}
			for (let position = 0; position < publishableIndexes.length; position++) {
				if (slot.abortController.signal.aborted) {
					record = await this.persistRemoteUnresolved(record, lease);
					finalWriteCompleted = true;
					return record;
				}
				const index = publishableIndexes[position]!;
				const item = record.items[index]!;
				let publication: EvaluationRunItemResult;
				try {
					publication = await lifecycle.publisher.reconcile({ ...input, sampleId: item.sampleId });
				} catch (error) {
					if (!slot.abortController.signal.aborted) throw error;
					record = await this.persistRemoteUnresolved(record, lease);
					finalWriteCompleted = true;
					return record;
				}
				if (publication.kind !== "confirmed") {
					record = await this.persistRemoteUnresolved(record, lease);
					finalWriteCompleted = true;
					return record;
				}
				if (slot.abortController.signal.aborted && position + 1 < publishableIndexes.length) {
					record = await this.persistRemoteUnresolved(record, lease);
					finalWriteCompleted = true;
					return record;
				}
			}

			const finalState = finalRunState(record.items, "deadline_exceeded");
			if (!hasIncompleteItems(record) && isTerminalRunState(finalState)) {
				record = { ...record, state: finalState };
				await this.runStore.update(record, lease);
				record = await this.persistRemoteUnresolved(record, lease);
			} else {
				record = await this.persistFinalState(record, lease, "deadline_exceeded");
			}
			finalWriteCompleted = true;
			return record;
		} finally {
			try {
				if (finalWriteCompleted) await lease.release();
			} finally {
				this.clearActive(slot);
			}
		}
	}

	private async persistRemoteUnresolved(
		record: EvaluationRunRecord,
		lease: EvaluationRunLease,
	): Promise<EvaluationRunRecord> {
		const unresolved = {
			...record,
			state: { kind: "interrupted" as const, reason: "remote_results_unresolved" as const },
		};
		await this.runStore.update(unresolved, lease);
		return unresolved;
	}

	private async persistFinalState(
		record: EvaluationRunRecord,
		lease: EvaluationRunLease,
		cancelReason?: CancelReason,
	): Promise<EvaluationRunRecord> {
		const final = { ...record, state: finalRunState(record.items, cancelReason) };
		await this.runStore.update(final, lease);
		return final;
	}

	private async runSample(
		validation: Extract<EvaluationSampleValidation, { kind: "valid" }>,
		sampleId: string,
		signal: AbortSignal,
	): Promise<EvaluationRunnerOutcome> {
		try {
			return await this.runner.run({ sampleId, input: validation.input, signal });
		} catch {
			return { kind: "infrastructure_failed", code: "provider_failed" };
		}
	}

	private stopForCancellation(slot: ActiveProcessRun, deadline: number): boolean {
		if (Date.now() >= deadline && slot.cancelReason === undefined) this.abortForDeadline(slot);
		return slot.abortController.signal.aborted;
	}

	private abortForDeadline(slot: ActiveProcessRun): void {
		if (slot.cancelReason === undefined) slot.cancelReason = "deadline_exceeded";
		slot.abortController.abort();
	}

	private clearActive(slot: ActiveProcessRun): void {
		if (activeProcessRun === slot) activeProcessRun = undefined;
	}

	private assertOpen(): void {
		if (this.closing) throw new Error("Evaluation controller is settled");
	}
}

/** Reports a process-wide run gate already owned by another active evaluation run. */
export class EvaluationRunBusyError extends Error {
	constructor() {
		super("Another evaluation run is already active");
		this.name = "EvaluationRunBusyError";
	}
}

/** Reports a requested cancellation that is not owned by this active controller. */
export class EvaluationRunNotActiveError extends Error {
	constructor() {
		super("Evaluation run is not active");
		this.name = "EvaluationRunNotActiveError";
	}
}

/** Reports the exact manual lease path required before explicit recovery. */
export class EvaluationRecoveryRequiredError extends Error {
	readonly leasePath: string;

	constructor(leasePath: string) {
		super(`Evaluation recovery requires closing every workbench and removing lease file: ${leasePath}`);
		this.name = "EvaluationRecoveryRequiredError";
		this.leasePath = leasePath;
	}
}

function stateForOutcome(
	validation: Extract<EvaluationSampleValidation, { kind: "valid" }>,
	outcome: EvaluationRunnerOutcome,
	durationMs: number,
	startedAt: string,
): EvaluationRunItemState {
	const evaluated = evaluateExactMatch(validation, outcome);
	switch (evaluated.kind) {
		case "scored":
			if (outcome.kind !== "result") throw new Error("Evaluation runner outcome changed during scoring");
			return { kind: "scored", output: outcome.output, score: evaluated.score, durationMs, startedAt };
		case "task_failed":
			return { kind: "task_failed", code: evaluated.code, durationMs, startedAt };
		case "infrastructure_failed":
			return { kind: "infrastructure_failed", code: evaluated.code, durationMs, startedAt };
		case "cancelled":
			return { kind: "cancelled", durationMs, startedAt };
	}
}

function replaceItem(record: EvaluationRunRecord, index: number, state: EvaluationRunItemState): EvaluationRunRecord {
	return {
		...record,
		items: record.items.map((item, itemIndex) => (itemIndex === index ? { ...item, state } : item)),
	};
}

function replaceRunningItems(
	record: EvaluationRunRecord,
	reason: "process_restarted" | "deadline_exceeded",
): EvaluationRunRecord {
	let changed = false;
	const items = record.items.map((item) => {
		if (item.state.kind !== "running") return item;
		changed = true;
		return { ...item, state: { kind: "interrupted" as const, reason, startedAt: item.state.startedAt } };
	});
	return changed ? { ...record, items } : record;
}

function replaceResumedRunningItemsWithDeadline(
	record: EvaluationRunRecord,
	startedAtByIndex: (string | undefined)[],
): EvaluationRunRecord {
	let changed = false;
	const items = record.items.map((item, index) => {
		const startedAt = startedAtByIndex[index];
		if (startedAt === undefined || item.state.kind !== "interrupted" || item.state.reason !== "process_restarted")
			return item;
		changed = true;
		return { ...item, state: { kind: "interrupted" as const, reason: "deadline_exceeded" as const, startedAt } };
	});
	return changed ? { ...record, items } : record;
}

function assertFinalizationEligible(record: EvaluationRunRecord): void {
	if (record.deadlineAt === null) throw new Error("Evaluation run has no original deadline and cannot be finalized");
	if (record.state.kind === "pending") throw new Error("A pending evaluation run cannot be finalized");
	if (hasIncompleteItems(record))
		throw new Error("Evaluation run has pending or running items and cannot be finalized");
}

function hasIncompleteItems(record: EvaluationRunRecord): boolean {
	return record.items.some((item) => item.state.kind === "pending" || item.state.kind === "running");
}

function isTerminalRunState(state: EvaluationRunState): boolean {
	return state.kind === "completed" || state.kind === "failed" || state.kind === "cancelled";
}

function sameRunState(left: EvaluationRunState, right: EvaluationRunState): boolean {
	if (left.kind !== right.kind) return false;
	switch (left.kind) {
		case "pending":
		case "running":
		case "completed":
		case "cancelled":
			return true;
		case "failed":
			return right.kind === "failed" && left.code === right.code;
		case "interrupted":
			return right.kind === "interrupted" && left.reason === right.reason;
	}
}

function assertFinalizationStatus(state: EvaluationRunState, status: FinalizationStatus): void {
	const matches =
		(state.kind === "completed" && status === "completed") ||
		(state.kind === "failed" && status === "failed") ||
		(state.kind === "cancelled" && status === "cancelled");
	if (!matches) throw new Error("Confirmed Opik finalization status conflicts with item-derived run facts");
}

function isFinalizationCancellation(error: unknown): boolean {
	return error instanceof Error && error.message === "Evaluation experiment finalization was cancelled";
}

function finalRunState(items: EvaluationRunRecord["items"], cancelReason?: CancelReason): EvaluationRunState {
	for (const item of items) {
		if (item.state.kind === "interrupted") return { kind: "interrupted", reason: item.state.reason };
	}
	for (const item of items) {
		if (item.state.kind === "infrastructure_failed") return { kind: "failed", code: item.state.code };
	}
	if (items.some((item) => item.state.kind === "cancelled")) return { kind: "cancelled" };
	if (items.some((item) => item.state.kind === "pending")) {
		if (cancelReason === "deadline_exceeded") return { kind: "interrupted", reason: "deadline_exceeded" };
		if (cancelReason === "cancelled") return { kind: "cancelled" };
		return { kind: "running" };
	}
	return { kind: "completed" };
}

function isPublishableTerminal(state: EvaluationRunItemState): boolean {
	switch (state.kind) {
		case "scored":
		case "task_failed":
		case "infrastructure_failed":
			return true;
		case "pending":
		case "running":
		case "cancelled":
		case "interrupted":
			return false;
	}
}

/** Ensures a run record still matches every identity field and ordered item in its fixed snapshot. */
export function assertSnapshotBinding(record: EvaluationRunRecord, snapshot: EvaluationDatasetSnapshot): void {
	if (
		record.snapshotId !== snapshot.snapshotId ||
		record.contentHash !== snapshot.contentHash ||
		record.target.url !== snapshot.target.url ||
		record.target.workspace !== snapshot.target.workspace ||
		record.datasetId !== snapshot.datasetId ||
		record.datasetName !== snapshot.datasetName ||
		record.projectId !== snapshot.projectId ||
		record.projectName !== snapshot.projectName ||
		record.versionId !== snapshot.versionId ||
		record.versionHash !== snapshot.versionHash ||
		record.items.length !== snapshot.itemIds.length ||
		record.items.some((item, index) => item.sampleId !== snapshot.itemIds[index])
	)
		throw new Error("Evaluation run target or snapshot binding does not match its immutable snapshot");
}

function createPendingRecord(snapshot: EvaluationDatasetSnapshot, runId: string): EvaluationRunRecord {
	return {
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
		createdAt: new Date().toISOString(),
		deadlineAt: null,
		state: { kind: "pending" },
		items: snapshot.itemIds.map((sampleId) => ({ sampleId, state: { kind: "pending" } })),
	};
}

function resolvedHandle(record: EvaluationRunRecord): EvaluationRunHandle {
	return { run: record, completion: Promise.resolve(record) };
}
