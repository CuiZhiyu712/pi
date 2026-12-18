/// <reference lib="dom" />
// Owns the browser-side MLflow actions and their minimal recovery pointer.

import type { MlflowOperationDTO, MlflowStatusDTO } from "./ml/evaluation/mlflow-integration.ts";

const recoveryKey = "personal-agent:mlflow:recovery:v1";
const evaluationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const targetIdPattern = /^[a-f0-9]{64}$/;

/** Stores only an MLflow evaluation identity and its captured target identity. */
export interface MlflowClientStorage {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
}

/** Identifies the current local result and its existing read-only recovery method. */
export interface MlflowLocalRunBridge {
	currentRun(): { runId: string } | undefined;
	readRun(runId: string): Promise<boolean>;
}

/** Describes one browser recovery pointer without result or credential data. */
export interface MlflowRecoveryPointer {
	schemaVersion: 1;
	kind: "mlflow_recovery";
	evaluationId: string;
	targetId: string;
}

type MlflowAction = "prepare" | "publish" | "reconcile";
type MlflowOperation = { kind: "idle" } | { kind: "requesting"; action: MlflowAction; evaluationId: string };
type MlflowReplacementConfirmation = {
	kind: "replace_recovery";
	phase: "awaiting_confirmation" | "checking_target";
	previousEvaluationId: string;
	previousTargetId: string;
	evaluationId: string;
	targetId: string;
	action: "prepare" | "publish";
	selectionSequence: number;
};
type MlflowWriteContext =
	| { kind: "ordinary" }
	| { kind: "replace_recovery"; previousRecovery: MlflowRecoveryPointer; previousRequiresReconcile: boolean };
type MlflowActionContext =
	| { kind: "ordinary" }
	| {
			kind: "replace_recovery";
			previousRecovery: MlflowRecoveryPointer;
			previousRequiresReconcile: boolean;
			attemptedRecovery: MlflowRecoveryPointer;
	  };
type MlflowStorageProblem = "read_failed" | "invalid_record" | "write_failed" | undefined;
const targetChangedMessage = "MLflow target changed; reload the workbench";

/** Holds the independent status, operation, and local recovery view. */
export interface MlflowClientState {
	status: MlflowStatusDTO | undefined;
	operation: MlflowOperation;
	replacementConfirmation: MlflowReplacementConfirmation | undefined;
	result: MlflowOperationDTO | undefined;
	recovery: MlflowRecoveryPointer | undefined;
	currentRunId: string | undefined;
	error: string;
	storageProblem: MlflowStorageProblem;
	storageError: string;
}

/** Supplies the browser-only dependencies used by the MLflow controller. */
export interface MlflowClientOptions {
	changed: () => void;
	storage: MlflowClientStorage;
	currentRun: () => { runId: string } | undefined;
	readRun: (runId: string) => Promise<boolean>;
	fetch: typeof fetch;
}

/** Controls explicit MLflow actions without changing local evaluation state. */
export class MlflowClientController {
	readonly state: MlflowClientState = {
		status: undefined,
		operation: { kind: "idle" },
		replacementConfirmation: undefined,
		result: undefined,
		recovery: undefined,
		currentRunId: undefined,
		error: "",
		storageProblem: undefined,
		storageError: "",
	};
	private readonly changed: () => void;
	private readonly storage: MlflowClientStorage;
	private readonly currentRun: () => { runId: string } | undefined;
	private readonly readRun: (runId: string) => Promise<boolean>;
	private readonly transport: typeof fetch;
	private activeRequest:
		| { controller: AbortController; action: MlflowAction; evaluationId: string; selectionSequence: number }
		| undefined;
	private statusRequest: AbortController | undefined;
	private requestSequence = 0;
	private statusSequence = 0;
	private selectionSequence = 0;
	private requiresReconcile = false;
	private disposed = false;

	constructor(options: MlflowClientOptions) {
		this.changed = options.changed;
		this.storage = options.storage;
		this.currentRun = options.currentRun;
		this.readRun = options.readRun;
		this.transport = options.fetch;
		this.state.currentRunId = this.currentRun()?.runId;
		this.readStoredRecovery();
		this.requiresReconcile = this.state.recovery !== undefined;
	}

	get canPrepare(): boolean {
		const runId = this.state.currentRunId;
		if (
			this.disposed ||
			this.state.status?.kind !== "configured" ||
			this.state.operation.kind !== "idle" ||
			this.state.replacementConfirmation !== undefined ||
			!runId
		)
			return false;
		if (this.state.recovery?.evaluationId === runId && this.state.recovery.targetId !== this.state.status.targetId)
			return false;
		return !this.requiresReconcile || this.state.recovery?.evaluationId !== runId;
	}

	get canPublish(): boolean {
		if (
			this.disposed ||
			this.state.status?.kind !== "configured" ||
			this.state.operation.kind !== "idle" ||
			this.state.replacementConfirmation !== undefined
		)
			return false;
		const runId = this.state.currentRunId;
		if (!runId) return false;
		if (this.state.recovery?.evaluationId === runId && this.state.recovery.targetId !== this.state.status.targetId)
			return false;
		if (this.requiresReconcile && this.state.recovery?.evaluationId === runId) return false;
		const result = this.state.result;
		if (!result || result.evaluationId !== runId) return true;
		return result.kind === "prepared" || result.kind === "awaiting_explicit_publish";
	}

	get canReconcile(): boolean {
		return (
			!this.disposed &&
			this.state.status?.kind === "configured" &&
			this.state.operation.kind === "idle" &&
			this.state.replacementConfirmation === undefined &&
			(this.state.recovery !== undefined || this.state.currentRunId !== undefined)
		);
	}

	/** Reads captured configuration only; it never probes MLflow or starts an action. */
	async refreshStatus(): Promise<MlflowStatusDTO | undefined> {
		if (this.disposed) return undefined;
		this.statusRequest?.abort();
		const controller = new AbortController();
		this.statusRequest = controller;
		const sequence = ++this.statusSequence;
		try {
			const value = await this.requestJson("/api/ml/mlflow/status", {
				method: "GET",
				cache: "no-store",
				signal: controller.signal,
			});
			if (sequence !== this.statusSequence || this.disposed) return undefined;
			const refreshedStatus = parseStatus(value);
			this.state.status = refreshedStatus;
			const confirmation = this.state.replacementConfirmation;
			if (
				confirmation &&
				(refreshedStatus.kind !== "configured" || confirmation.targetId !== refreshedStatus.targetId)
			) {
				this.state.replacementConfirmation = undefined;
				this.state.error = "MLflow 目标已变化；替换确认已取消，未发送任何操作。";
			} else {
				this.state.error =
					refreshedStatus.kind === "configured" &&
					this.state.recovery &&
					this.state.recovery.targetId !== refreshedStatus.targetId
						? "恢复指针绑定到另一 MLflow 目标；恢复原目标配置并重启后再只读核对。"
						: "";
			}
			return refreshedStatus;
		} catch {
			if (sequence !== this.statusSequence || this.disposed || controller.signal.aborted) return undefined;
			this.state.status = { kind: "unavailable" };
			this.state.error = this.state.replacementConfirmation
				? "无法确认当前 MLflow 目标；替换确认已取消，未发送任何操作。"
				: "无法读取本机 MLflow 配置状态；本地评测仍可使用。";
			this.state.replacementConfirmation = undefined;
			return undefined;
		} finally {
			if (this.statusRequest === controller) this.statusRequest = undefined;
			this.notify();
		}
	}

	/** Prepares remote linkage for the currently selected local result. */
	prepare(): Promise<void> {
		if (!this.canPrepare) return Promise.resolve();
		return this.performWrite("prepare");
	}

	/** Sends one explicit publish request; C3 reports when preparation is still required. */
	publish(): Promise<void> {
		if (!this.canPublish) return Promise.resolve();
		return this.performWrite("publish");
	}

	/** Reads publication state for the recovery pointer or current local result. */
	reconcile(): Promise<void> {
		if (!this.canReconcile) return Promise.resolve();
		const evaluationId = this.state.recovery?.evaluationId ?? this.state.currentRunId;
		if (!evaluationId) return Promise.resolve();
		return this.performReconcile(evaluationId);
	}

	/** Updates the selected local record without replacing a different pending MLflow identity. */
	update(run: { runId: string } | undefined): void {
		const nextRunId = run?.runId;
		if (nextRunId === this.state.currentRunId) return;
		const hadConfirmation = this.state.replacementConfirmation !== undefined;
		this.state.currentRunId = nextRunId;
		this.state.replacementConfirmation = undefined;
		this.state.result = undefined;
		this.state.error = hadConfirmation ? "本地运行已切换；替换确认已取消，未发送任何操作。" : "";
		this.selectionSequence++;
		this.notify();
	}

	/** Restores only the saved local run through the existing GET-only evaluation bridge. */
	async restoreRecovery(): Promise<boolean> {
		const recovery = this.state.recovery;
		if (!recovery || this.state.operation.kind !== "idle" || this.disposed) return false;
		let restored = false;
		try {
			restored = await this.readRun(recovery.evaluationId);
		} catch {
			restored = false;
		}
		if (restored) this.update({ runId: recovery.evaluationId });
		return restored;
	}

	/** Refreshes status when the page opens, skipping reads while an action is active. */
	activate(): Promise<void> {
		if (this.disposed || this.activeRequest) return Promise.resolve();
		return this.refreshStatus().then(() => {});
	}

	/** Invalidates only a status read when the page becomes hidden. */
	deactivate(): void {
		this.statusSequence++;
		this.statusRequest?.abort();
		this.statusRequest = undefined;
	}

	/** Aborts the active browser request and keeps its recovery identity. */
	cancel(): void {
		this.activeRequest?.controller.abort();
	}

	/** Cancels a pending pointer replacement without performing storage or network writes. */
	cancelRecoveryReplacement(): void {
		if (!this.state.replacementConfirmation) return;
		this.state.replacementConfirmation = undefined;
		this.notify();
	}

	/** Refreshes target status, revalidates the captured identity, then stores and starts the replacement. */
	async confirmRecoveryReplacement(): Promise<void> {
		const pending = this.state.replacementConfirmation;
		if (!pending || pending.phase !== "awaiting_confirmation" || this.disposed) return;
		const confirmation: MlflowReplacementConfirmation = { ...pending, phase: "checking_target" };
		this.state.replacementConfirmation = confirmation;
		this.state.error = "";
		this.notify();
		const refreshedStatus = await this.refreshStatus();
		if (this.state.replacementConfirmation !== confirmation) return;
		const recovery = this.state.recovery;
		const currentRunId = this.currentRun()?.runId;
		if (
			this.disposed ||
			this.state.operation.kind !== "idle" ||
			this.selectionSequence !== confirmation.selectionSequence ||
			this.state.currentRunId !== confirmation.evaluationId ||
			currentRunId !== confirmation.evaluationId ||
			refreshedStatus?.kind !== "configured" ||
			refreshedStatus.targetId !== confirmation.targetId ||
			!recovery ||
			recovery.evaluationId !== confirmation.previousEvaluationId ||
			recovery.targetId !== confirmation.previousTargetId
		) {
			this.state.replacementConfirmation = undefined;
			this.state.error = "选择或 MLflow 目标已变化；替换确认已取消，未发送任何操作。";
			this.notify();
			return;
		}
		this.state.replacementConfirmation = undefined;
		await this.startWrite(confirmation.action, confirmation.evaluationId, confirmation.targetId, {
			kind: "replace_recovery",
			previousRecovery: recovery,
			previousRequiresReconcile: this.requiresReconcile,
		});
	}

	/** Aborts active requests and prevents future updates after the panel is removed. */
	dispose(): void {
		const request = this.activeRequest;
		if (request) {
			const visible =
				request.selectionSequence === this.selectionSequence && this.state.currentRunId === request.evaluationId;
			this.keepPending(
				request.action,
				request.evaluationId,
				"操作未确认；恢复指针已保留，请显式执行只读核对。",
				"write",
				visible,
			);
			request.controller.abort();
			this.activeRequest = undefined;
			this.state.operation = { kind: "idle" };
		}
		this.deactivate();
		this.disposed = true;
	}

	private async performWrite(action: "prepare" | "publish"): Promise<void> {
		const runId = this.state.currentRunId;
		const status = this.state.status;
		if (!runId || status?.kind !== "configured" || this.state.operation.kind !== "idle") return;
		const recovery = this.state.recovery;
		if (recovery?.evaluationId === runId && recovery.targetId !== status.targetId) {
			this.state.error = "恢复指针绑定到另一 MLflow 目标；请恢复原目标配置后只读核对。";
			this.notify();
			return;
		}
		if (recovery && recovery.evaluationId !== runId) {
			this.state.replacementConfirmation = {
				kind: "replace_recovery",
				phase: "awaiting_confirmation",
				previousEvaluationId: recovery.evaluationId,
				previousTargetId: recovery.targetId,
				evaluationId: runId,
				targetId: status.targetId,
				action,
				selectionSequence: this.selectionSequence,
			};
			this.state.error = "";
			this.notify();
			return;
		}
		if (action === "prepare" && this.requiresReconcile && recovery?.evaluationId === runId) return;
		if (action === "publish" && !this.canPublish) return;
		await this.startWrite(action, runId, status.targetId, { kind: "ordinary" });
	}

	private async startWrite(
		action: "prepare" | "publish",
		runId: string,
		targetId: string,
		context: MlflowWriteContext,
	): Promise<void> {
		const pointer: MlflowRecoveryPointer = {
			schemaVersion: 1,
			kind: "mlflow_recovery",
			evaluationId: runId,
			targetId,
		};
		if (!this.saveRecovery(pointer)) return;
		const actionContext: MlflowActionContext =
			context.kind === "ordinary" ? context : { ...context, attemptedRecovery: pointer };
		await this.sendAction(action, runId, targetId, actionContext);
	}

	private async performReconcile(evaluationId: string): Promise<void> {
		const status = this.state.status;
		if (status?.kind !== "configured" || this.state.operation.kind !== "idle") return;
		const existing = this.state.recovery;
		const targetId = existing?.evaluationId === evaluationId ? existing.targetId : status.targetId;
		if (!existing) {
			this.state.recovery = { schemaVersion: 1, kind: "mlflow_recovery", evaluationId, targetId };
			this.saveRecovery(this.state.recovery);
		}
		await this.sendAction("reconcile", evaluationId, targetId, { kind: "ordinary" });
	}

	private async sendAction(
		action: MlflowAction,
		evaluationId: string,
		targetId: string,
		context: MlflowActionContext,
	): Promise<void> {
		const controller = new AbortController();
		const selectionSequence = this.selectionSequence;
		const request = { controller, action, evaluationId, selectionSequence };
		this.activeRequest = request;
		const requestSequence = ++this.requestSequence;
		this.state.operation = { kind: "requesting", action, evaluationId };
		this.state.error = "";
		this.notify();
		try {
			const value = await this.requestJson(`/api/ml/evaluations/runs/${evaluationId}/mlflow/${action}`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ targetId }),
				signal: controller.signal,
			});
			if (controller.signal.aborted) throw new Error("aborted");
			const result = parseOperation(value, action, evaluationId);
			if (requestSequence !== this.requestSequence || this.disposed) return;
			const visible = selectionSequence === this.selectionSequence && this.state.currentRunId === evaluationId;
			this.acceptResult(result, targetId, visible);
			if (visible) this.state.result = result;
		} catch (error) {
			if (requestSequence !== this.requestSequence || this.disposed) return;
			const visible = selectionSequence === this.selectionSequence && this.state.currentRunId === evaluationId;
			if (error instanceof MlflowClientHttpError && error.code === "target_changed") {
				if (context.kind === "ordinary") {
					this.requiresReconcile = true;
					if (visible) {
						this.state.result = undefined;
						this.state.error =
							"MLflow 目标已变化，本次操作未执行。请恢复原目标配置并重启服务，再刷新页面进行只读核对。";
					}
					return;
				}
				const restored = this.restoreReplacementRecovery(context);
				if (visible) {
					this.state.result = undefined;
					this.state.error = restored
						? "服务端检测到 MLflow 目标已变化；本次操作未执行，已恢复旧恢复指针。刷新状态后再试。"
						: "服务端检测到 MLflow 目标已变化；本次操作未执行，但恢复指针未能恢复，请只读核对。";
				}
				return;
			}
			const message =
				error instanceof MlflowClientHttpError
					? `MLflow 返回 HTTP ${error.status}；恢复指针已保留，请检查目标配置并显式只读核对。`
					: "操作未确认；恢复指针已保留，请显式执行只读核对。";
			this.keepPending(action, evaluationId, message, "write", visible);
		} finally {
			if (this.activeRequest === request) {
				this.activeRequest = undefined;
				this.state.operation = { kind: "idle" };
				this.notify();
			}
		}
	}

	private acceptResult(result: MlflowOperationDTO, targetId: string, visible: boolean): void {
		switch (result.kind) {
			case "prepared":
				this.requiresReconcile = false;
				if (visible) this.state.error = "";
				return;
			case "confirmed":
				this.requiresReconcile = false;
				if (visible) this.state.error = "";
				this.removeRecovery(result.evaluationId, targetId);
				return;
			case "awaiting_explicit_prepare":
			case "awaiting_explicit_publish":
				this.requiresReconcile = false;
				if (visible) this.state.error = "";
				return;
			case "cancelled":
				this.requiresReconcile = true;
				if (visible) this.state.error = "操作已取消；远端状态仍需只读核对。";
				return;
			case "outcome_unknown":
				this.requiresReconcile = true;
				if (visible) this.state.error = "操作结果未知；恢复指针已保留，请显式执行只读核对。";
				return;
		}
	}

	private keepPending(
		action: MlflowAction,
		evaluationId: string,
		message: string,
		stage: "experiment" | "run" | "preparation" | "write" | "verification",
		visible: boolean,
	): void {
		this.requiresReconcile = true;
		if (visible) {
			this.state.result = { kind: "outcome_unknown", action, evaluationId, stage };
			this.state.error = message;
		}
	}

	private saveRecovery(pointer: MlflowRecoveryPointer): boolean {
		if (this.state.storageProblem === "invalid_record" || this.state.storageProblem === "read_failed") return false;
		try {
			this.storage.setItem(recoveryKey, JSON.stringify(pointer));
		} catch {
			this.state.storageProblem = "write_failed";
			this.state.storageError = "无法保存 MLflow 恢复指针；新的远端写入已阻止。";
			this.notify();
			return false;
		}
		this.state.recovery = pointer;
		this.state.storageProblem = undefined;
		this.state.storageError = "";
		this.requiresReconcile = false;
		return true;
	}

	private restoreReplacementRecovery(context: Extract<MlflowActionContext, { kind: "replace_recovery" }>): boolean {
		const current = this.state.recovery;
		if (
			!current ||
			current.evaluationId !== context.attemptedRecovery.evaluationId ||
			current.targetId !== context.attemptedRecovery.targetId
		) {
			this.requiresReconcile = true;
			return false;
		}
		try {
			this.storage.setItem(recoveryKey, JSON.stringify(context.previousRecovery));
		} catch {
			this.requiresReconcile = true;
			this.state.storageProblem = "write_failed";
			this.state.storageError = "目标已变化；无法恢复旧 MLflow 恢复指针，当前指针仍需只读核对。";
			return false;
		}
		this.state.recovery = context.previousRecovery;
		this.requiresReconcile = context.previousRequiresReconcile;
		this.state.storageProblem = undefined;
		this.state.storageError = "";
		return true;
	}

	private removeRecovery(evaluationId: string, targetId: string): void {
		const recovery = this.state.recovery;
		if (!recovery || recovery.evaluationId !== evaluationId || recovery.targetId !== targetId) return;
		try {
			this.storage.removeItem(recoveryKey);
		} catch {
			this.state.storageProblem = "write_failed";
			this.state.storageError = "操作已确认，但浏览器未能清理恢复指针；刷新后请只读核对。";
			return;
		}
		this.state.recovery = undefined;
		this.state.storageProblem = undefined;
		this.state.storageError = "";
	}

	private readStoredRecovery(): void {
		let raw: string | null;
		try {
			raw = this.storage.getItem(recoveryKey);
		} catch {
			this.state.storageProblem = "read_failed";
			this.state.storageError = "无法读取 MLflow 恢复指针；新的远端写入已阻止，仍可只读核对。";
			return;
		}
		if (raw === null) return;
		try {
			const value: unknown = JSON.parse(raw);
			this.state.recovery = parseRecovery(value);
		} catch {
			this.state.storageProblem = "invalid_record";
			this.state.storageError = "MLflow 恢复指针格式无效；新的远端写入已阻止。";
		}
	}

	private async requestJson(path: string, init: RequestInit): Promise<unknown> {
		let response: Response;
		try {
			response = await this.transport(path, init);
		} catch {
			throw new Error("MLflow request failed");
		}
		let value: unknown;
		try {
			value = await response.json();
		} catch {
			throw new Error("MLflow response was invalid");
		}
		if (!response.ok)
			throw new MlflowClientHttpError(response.status, parseTargetChangedCode(value, response.status));
		return value;
	}

	private notify(): void {
		if (!this.disposed) this.changed();
	}
}

class MlflowClientHttpError extends Error {
	readonly status: number;
	readonly code: "target_changed" | undefined;

	constructor(status: number, code: "target_changed" | undefined) {
		super(`MLflow request failed (${status})`);
		this.name = "MlflowClientHttpError";
		this.status = status;
		this.code = code;
	}
}

/** Mounts the MLflow controls and their local-result recovery entry. */
export function mountMlflowPanel(bridge: MlflowLocalRunBridge): {
	update: () => void;
	activate: () => void;
	deactivate: () => void;
	dispose: () => void;
} {
	const target = requiredElement("mlflow-target", "p");
	const status = requiredElement("mlflow-status", "p");
	const error = requiredElement("mlflow-error", "p");
	const prepareButton = requiredElement("mlflow-prepare", "button");
	const publishButton = requiredElement("mlflow-publish", "button");
	const reconcileButton = requiredElement("mlflow-reconcile", "button");
	const cancelButton = requiredElement("mlflow-cancel", "button");
	const replacement = requiredElement("mlflow-replacement-confirmation", "section");
	const replacementSummary = requiredElement("mlflow-replacement-summary", "p");
	const replacementConfirmButton = requiredElement("mlflow-replacement-confirm", "button");
	const replacementCancelButton = requiredElement("mlflow-replacement-cancel", "button");
	const recovery = requiredElement("mlflow-recovery", "section");
	const recoverySummary = requiredElement("mlflow-recovery-summary", "p");
	const recoveryReadButton = requiredElement("mlflow-recovery-read", "button");
	const recoveryReconcileButton = requiredElement("mlflow-recovery-reconcile", "button");
	const storage: MlflowClientStorage = {
		getItem: (key) => globalThis.sessionStorage.getItem(key),
		setItem: (key, value) => globalThis.sessionStorage.setItem(key, value),
		removeItem: (key) => globalThis.sessionStorage.removeItem(key),
	};
	const controller = new MlflowClientController({
		changed: render,
		storage,
		currentRun: () => bridge.currentRun(),
		readRun: (runId) => bridge.readRun(runId),
		fetch: globalThis.fetch.bind(globalThis),
	});
	const listeners: { node: HTMLElement; type: string; listener: EventListener }[] = [];
	const listen = (node: HTMLElement, type: string, listener: EventListener): void => {
		node.addEventListener(type, listener);
		listeners.push({ node, type, listener });
	};

	function render(): void {
		const state = controller.state;
		target.textContent =
			state.status?.kind === "configured"
				? `本机 MLflow 目标：${state.status.url}`
				: state.status?.kind === "disabled"
					? "未配置 MLflow；本地评测可继续使用。"
					: state.status?.kind === "unavailable"
						? "MLflow 配置无效或不可读取；本地评测可继续使用。"
						: "正在读取本机 MLflow 配置。";
		status.textContent =
			state.operation.kind === "requesting"
				? state.operation.evaluationId === state.currentRunId
					? operationLabel(state.operation.action)
					: `${operationLabel(state.operation.action)}（评测运行 ID：${state.operation.evaluationId}；当前选择：${state.currentRunId ?? "无"}）`
				: state.result
					? resultLabel(state.result)
					: "页面打开和刷新只读取配置，不会访问 MLflow。";
		error.textContent = state.error || state.storageError;
		error.hidden = !state.error && !state.storageError;
		const busy = state.operation.kind !== "idle";
		prepareButton.disabled = busy || !controller.canPrepare;
		publishButton.disabled = busy || !controller.canPublish;
		reconcileButton.disabled = busy || !controller.canReconcile;
		cancelButton.disabled = !busy;
		replacement.hidden = state.replacementConfirmation === undefined;
		if (state.replacementConfirmation) {
			replacementSummary.textContent = `待核对恢复指针：评测 ${state.replacementConfirmation.previousEvaluationId}，目标 ${state.replacementConfirmation.previousTargetId}。将替换为当前评测 ${state.replacementConfirmation.evaluationId}，目标 ${state.replacementConfirmation.targetId}。`;
			replacementConfirmButton.disabled = busy || state.replacementConfirmation.phase === "checking_target";
			replacementConfirmButton.textContent =
				state.replacementConfirmation.phase === "checking_target" ? "正在读取当前目标…" : "确认替换";
			replacementCancelButton.disabled = busy;
		}
		recovery.hidden = state.recovery === undefined;
		if (state.recovery) {
			recoverySummary.textContent = `评测运行 ID：${state.recovery.evaluationId}；目标标记：${state.recovery.targetId}`;
			recoveryReadButton.disabled = busy;
			recoveryReconcileButton.disabled =
				busy || state.replacementConfirmation !== undefined || state.status?.kind !== "configured";
		}
	}

	const activate = () => void controller.activate();
	const deactivate = () => controller.deactivate();
	listen(prepareButton, "click", () => void controller.prepare());
	listen(publishButton, "click", () => void controller.publish());
	listen(reconcileButton, "click", () => void controller.reconcile());
	listen(cancelButton, "click", () => controller.cancel());
	listen(replacementConfirmButton, "click", () => void controller.confirmRecoveryReplacement());
	listen(replacementCancelButton, "click", () => controller.cancelRecoveryReplacement());
	listen(recoveryReadButton, "click", () => void controller.restoreRecovery());
	listen(recoveryReconcileButton, "click", () => void controller.reconcile());
	render();
	return {
		update: () => controller.update(bridge.currentRun()),
		activate,
		deactivate,
		dispose: () => {
			for (const entry of listeners) entry.node.removeEventListener(entry.type, entry.listener);
			controller.dispose();
		},
	};
}

function requiredElement<K extends keyof HTMLElementTagNameMap>(id: string, tag: K): HTMLElementTagNameMap[K] {
	const node = document.getElementById(id);
	if (!node || node.localName !== tag) throw new Error(`Missing ${tag}#${id}`);
	return node as HTMLElementTagNameMap[K];
}

function parseStatus(value: unknown): MlflowStatusDTO {
	if (!isRecord(value) || typeof value.kind !== "string") throw new Error("Invalid MLflow status");
	switch (value.kind) {
		case "configured":
			if (
				!hasExactKeys(value, ["kind", "url", "targetId"]) ||
				typeof value.url !== "string" ||
				!/^http:\/\/(?:127\.0\.0\.1|localhost)(?::[0-9]+)?$/i.test(value.url) ||
				typeof value.targetId !== "string" ||
				!targetIdPattern.test(value.targetId)
			)
				throw new Error("Invalid MLflow status");
			return { kind: "configured", url: value.url, targetId: value.targetId };
		case "disabled":
			if (!hasExactKeys(value, ["kind"])) throw new Error("Invalid MLflow status");
			return { kind: "disabled" };
		case "unavailable":
			if (!hasExactKeys(value, ["kind"])) throw new Error("Invalid MLflow status");
			return { kind: "unavailable" };
		default:
			throw new Error("Invalid MLflow status");
	}
}

function parseOperation(value: unknown, requestedAction: MlflowAction, evaluationId: string): MlflowOperationDTO {
	if (!isRecord(value) || typeof value.kind !== "string" || value.evaluationId !== evaluationId)
		throw new Error("Invalid MLflow result");
	switch (value.kind) {
		case "prepared":
			if (
				requestedAction !== "prepare" ||
				!hasExactKeys(value, ["kind", "evaluationId", "experimentId", "remoteRunId"]) ||
				typeof value.experimentId !== "string" ||
				typeof value.remoteRunId !== "string"
			)
				throw new Error("Invalid MLflow result");
			return {
				kind: "prepared",
				evaluationId,
				experimentId: value.experimentId,
				remoteRunId: value.remoteRunId,
			};
		case "confirmed":
			if (
				(requestedAction !== "publish" && requestedAction !== "reconcile") ||
				!hasExactKeys(value, ["kind", "action", "evaluationId", "remoteRunId"]) ||
				value.action !== requestedAction ||
				typeof value.remoteRunId !== "string"
			)
				throw new Error("Invalid MLflow result");
			return { kind: "confirmed", action: requestedAction, evaluationId, remoteRunId: value.remoteRunId };
		case "awaiting_explicit_prepare":
			if (
				!hasExactKeys(value, ["kind", "evaluationId", "stage"]) ||
				(value.stage !== "intent" && value.stage !== "experiment" && value.stage !== "run")
			)
				throw new Error("Invalid MLflow result");
			return { kind: "awaiting_explicit_prepare", evaluationId, stage: value.stage };
		case "awaiting_explicit_publish":
			if (!hasExactKeys(value, ["kind", "evaluationId"])) throw new Error("Invalid MLflow result");
			return { kind: "awaiting_explicit_publish", evaluationId };
		case "cancelled":
			if (!hasExactKeys(value, ["kind", "action", "evaluationId"]) || value.action !== requestedAction)
				throw new Error("Invalid MLflow result");
			return { kind: "cancelled", action: requestedAction, evaluationId };
		case "outcome_unknown":
			if (
				!hasExactKeys(value, ["kind", "action", "evaluationId", "stage"]) ||
				value.action !== requestedAction ||
				(value.stage !== "experiment" &&
					value.stage !== "run" &&
					value.stage !== "preparation" &&
					value.stage !== "write" &&
					value.stage !== "verification")
			)
				throw new Error("Invalid MLflow result");
			return { kind: "outcome_unknown", action: requestedAction, evaluationId, stage: value.stage };
		default:
			throw new Error("Invalid MLflow result");
	}
}

function parseRecovery(value: unknown): MlflowRecoveryPointer {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, ["schemaVersion", "kind", "evaluationId", "targetId"]) ||
		value.schemaVersion !== 1 ||
		value.kind !== "mlflow_recovery" ||
		typeof value.evaluationId !== "string" ||
		!evaluationIdPattern.test(value.evaluationId) ||
		typeof value.targetId !== "string" ||
		!targetIdPattern.test(value.targetId)
	)
		throw new Error("Invalid MLflow recovery pointer");
	return {
		schemaVersion: 1,
		kind: "mlflow_recovery",
		evaluationId: value.evaluationId,
		targetId: value.targetId,
	};
}

function parseTargetChangedCode(value: unknown, status: number): "target_changed" | undefined {
	if (
		status !== 409 ||
		!isRecord(value) ||
		!hasExactKeys(value, ["error", "code"]) ||
		value.code !== "target_changed" ||
		value.error !== targetChangedMessage
	)
		return undefined;
	return "target_changed";
}

function operationLabel(action: MlflowAction): string {
	return {
		prepare: "正在准备远端关联…",
		publish: "正在发布固定指标…",
		reconcile: "正在只读核对发布结果…",
	}[action];
}

function resultLabel(result: MlflowOperationDTO): string {
	switch (result.kind) {
		case "prepared":
			return `关联已准备：experiment ${result.experimentId}，run ${result.remoteRunId}。指标尚未发布。`;
		case "confirmed":
			return `已确认 ${result.action === "publish" ? "指标发布" : "只读核对"}：run ${result.remoteRunId}。`;
		case "awaiting_explicit_prepare":
			return "需要用户明确选择准备关联后才能继续。";
		case "awaiting_explicit_publish":
			return "关联已存在；需要用户明确选择发布指标。";
		case "cancelled":
			return "浏览器请求已取消；远端状态仍需只读核对。";
		case "outcome_unknown":
			return "操作结果未知；请先只读核对，不会自动重发。";
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
	const keys = Object.keys(value);
	return keys.length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}
