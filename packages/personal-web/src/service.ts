// Owns a Pi session, one active operation and its single-use approvals.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ToolControl } from "personal-agent/dist/control-types.js";
import { createControlledTools, runControlledCommand } from "personal-agent/dist/controlled-tools.js";
import { ApprovalGate } from "./approval.ts";
import { DeliveryTracker } from "./delivery.ts";
import type { DeliveryReport } from "./delivery-types.ts";
import { safeError } from "./errors.ts";
import { HistoryStore } from "./history-store.ts";
import type { HistoryPage, HistoryRun, HistoryStep } from "./history-types.ts";
import { readProfileCredentialValues } from "./platforms/credentials.ts";
import { captureNativeEntries, type ExportSource, redactExportSource } from "./platforms/export-source.ts";
import { ProjectStore } from "./project-store.ts";
import { Projection } from "./projection.ts";
import type { ResourcePage } from "./resource-types.ts";
import { Resources } from "./resources.ts";
import { roadmap } from "./roadmap.ts";
import { SessionRecovery } from "./session-recovery.ts";
import type { RunState, SessionSummary, WorkbenchSnapshot } from "./shared.ts";
import { StudioService } from "./studio/service.ts";

const conventionsEntry = "personal-web:project-conventions:v1";
const readTools = ["read", "grep", "find", "ls"];

interface ActiveRun {
	history: HistoryRun;
	approving?: boolean;
	activeSteps: Map<string, HistoryStep>;
	id: string;
	kind: HistoryRun["kind"];
	controller: AbortController;
	tracker?: DeliveryTracker;
	session: AgentSession;
	cancelled: boolean;
	nativeSettled: boolean;
	promise: Promise<void>;
	stop?: Promise<void>;
}

export interface ServiceOptions {
	cwd: string;
	agentDir: string;
}

export class ServiceError extends Error {
	status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

export { safeError } from "./errors.ts";

export class WorkbenchService {
	private resources!: Resources;
	private readonly historyStore: HistoryStore;
	private historyWarning?: string;
	private readonly approvals = new ApprovalGate(() => this.emit());
	private delivery?: DeliveryReport;
	private previousDelivery?: DeliveryReport;
	private readonly control: ToolControl = {
		approve: async (proposal, signal) => {
			const run = this.run;
			if (!run?.tracker || run.cancelled || run.nativeSettled || this.disposed) return "denied";
			if (run.approving) return "denied";
			const lifetime = run.controller.signal;
			const combined = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
			if (combined.aborted) return "cancelled";
			// The grant belongs to this run only. History records its mode, not a manual decision.
			if (run.kind === "full") return "approved";
			run.approving = true;
			try {
				// A process killed while the dialog is open leaves evidence, never a reusable grant.
				await this.saveHistory(run);
				const decision = await this.approvals.request(run.id, proposal, combined);
				const step = run.activeSteps.get(proposal.toolCallId);
				if (step) {
					step.decision = decision;
					await this.saveHistory(run);
				}
				return decision;
			} finally {
				run.approving = false;
			}
		},
		record: (outcome) => {
			const run = this.run;
			run?.tracker?.record(outcome);
			const step = run?.activeSteps.get(outcome.proposal.toolCallId);
			if (step) {
				step.status =
					outcome.status === "passed" ? "succeeded" : outcome.status === "cancelled" ? "cancelled" : "failed";
				if (outcome.status !== "passed") step.error = outcome.output.slice(0, 1500);
			}
		},
	};
	readonly projects: ProjectStore;
	readonly studio: StudioService;
	private readonly projectModelErrors = new Map<string, string>();
	private readonly epoch = randomUUID();
	private revision = 0;
	private publishedSnapshot!: WorkbenchSnapshot;
	private options: ServiceOptions;
	private session!: AgentSession;
	private projection = new Projection([]);
	private sessionDir = "";
	private sessions: SessionSummary[] = [];
	private managers = new Map<string, SessionManager>();
	private paths = new Map<string, string>();
	private listeners = new Set<() => void>();
	private unsubscribe: (() => void) | undefined;
	private error: string | null = null;
	private busy = false;
	private mutating = false;
	private mutation: Promise<void> | undefined;
	private disposed = false;
	private run: ActiveRun | undefined;
	private runState: RunState = { kind: "idle" };
	private recovery: SessionRecovery;
	private recoveryWarning: string | null = null;
	private projectionVersion = 0;

	private constructor(options: ServiceOptions) {
		this.options = { cwd: resolve(options.cwd), agentDir: resolve(options.agentDir) };
		this.recovery = new SessionRecovery(this.options.agentDir, this.options.cwd);
		this.historyStore = new HistoryStore(this.options.agentDir, this.options.cwd);
		this.projects = new ProjectStore(this.options.agentDir, this.options.cwd);
		this.studio = new StudioService(this.options.agentDir, this.options.cwd, () => this.session.modelRuntime);
	}

	/** Initialize the SDK without contacting a paid model. */
	static async create(options: ServiceOptions): Promise<WorkbenchService> {
		const service = new WorkbenchService(options);
		service.resources = await Resources.load(service.options.agentDir, service.options.cwd);
		await service.open();
		await service.refreshSessions();
		const recovered = await service.recovery.read();
		service.recoveryWarning = recovered.warning;
		if (recovered.record) {
			const record = recovered.record;
			const path = service.paths.get(record.sessionId);
			if (path) {
				try {
					const manager = SessionManager.open(path, service.sessionDir, service.options.cwd);
					const unfinished =
						record.run.kind === "preparing" || record.run.kind === "running" || record.run.kind === "cancelling";
					const entries = manager.getEntries();
					if (record.entryCount > entries.length) throw new Error("Recovery transcript was shortened");
					// New JSONL belongs to the interrupted run; with no additions the selected historical leaf stays authoritative.
					if (!unfinished || entries.length === record.entryCount) {
						if (record.leafId === null) manager.resetLeaf();
						else if (manager.getEntry(record.leafId)) manager.branch(record.leafId);
						else throw new Error("Recovery branch not found");
					}
					await service.open(manager);
					service.runState = unfinished
						? { kind: "interrupted", id: record.run.kind === "idle" ? "" : record.run.id }
						: record.run;
				} catch {
					service.recoveryWarning = "Recovery session could not be restored. Original sessions remain available.";
				}
			} else
				service.recoveryWarning =
					"Last active session was not saved or is missing. Original sessions remain available.";
		}
		service.publishedSnapshot = service.buildSnapshot();
		return service;
	}

	/** Return only DTO fields, never SDK model headers or provider credentials. */
	snapshot(): WorkbenchSnapshot {
		return this.publishedSnapshot;
	}

	resourcePage(): ResourcePage {
		return this.resources.page();
	}

	async setResource(id: string, enabled: boolean, revision: string): Promise<ResourcePage> {
		let page: ResourcePage | undefined;
		await this.mutate(async () => {
			page = await this.resources.toggle(id, enabled, revision);
			if (!page) throw new ServiceError(409, "资源状态已变化，请刷新。");
		});
		if (!page) throw new ServiceError(503, "资源变更未完成。");
		return page;
	}

	/** Read settled runs on this branch without exposing the in-flight crash marker. */
	async history(cursor?: string): Promise<HistoryPage> {
		this.assertIdle();
		const session = this.session;
		const leaf = session.sessionManager.getLeafId();
		const page = await this.historyStore.page(
			session.sessionId,
			new Set(session.sessionManager.getBranch().map((entry) => entry.id)),
			cursor,
		);
		this.assertIdle();
		if (session !== this.session || leaf !== session.sessionManager.getLeafId())
			throw new ServiceError(409, "当前分支已变化，请刷新历史。");
		return page;
	}

	private async saveHistory(run: ActiveRun): Promise<void> {
		try {
			run.history.leafId = run.session.sessionManager.getLeafId();
			await this.historyStore.save(run.history);
		} catch {
			this.historyWarning = "运行历史未能完整保存，请检查本地配置和存储。";
		}
	}

	/** Capture the settled native branch without mutating the session or contacting a model. */
	captureExportSource(): ExportSource {
		this.assertIdle();
		return redactExportSource(
			{
				sessionId: this.session.sessionId,
				leafId: this.session.sessionManager.getLeafId(),
				run: this.runState,
				projectionVersion: this.projectionVersion,
				...captureNativeEntries(
					this.session.sessionManager.getBranch().filter((entry) => entry.type === "message"),
				),
			},
			readProfileCredentialValues(this.options.agentDir),
		);
	}

	private buildSnapshot(): WorkbenchSnapshot {
		const projectError = this.projectModelErrors.get(this.session.sessionId);
		const model = projectError ? undefined : this.session.model;
		const models = this.session.modelRuntime
			.getAvailableSnapshot()
			.map((item) => ({ provider: item.provider, id: item.id, name: item.name }));
		return {
			epoch: this.epoch,
			revision: this.revision,
			workspace: {
				path: this.options.cwd,
				name: basename(this.options.cwd),
				readOnly: !this.run?.tracker,
				activeAccess:
					this.run?.kind === "full"
						? "full"
						: this.run?.kind === "controlled" || this.run?.kind === "checks"
							? "ask"
							: undefined,
			},
			approval: this.approvals.pending,
			delivery: this.delivery,
			previousDelivery: this.previousDelivery,
			activeSessionId: this.session.sessionId,
			sessions: this.sessions,
			models,
			// The SDK can expose a placeholder model even when the profile has no credentials.
			selectedModel: models.find((item) => item.provider === model?.provider && item.id === model.id) ?? null,
			isStreaming: this.busy,
			run: this.runState,
			isMutating: this.mutating,
			recoveryWarning: this.recoveryWarning,
			historyWarning: this.historyWarning,
			projectionVersion: this.projectionVersion,
			branch: {
				leafId: this.session.sessionManager.getLeafId(),
				entries: this.session.sessionManager.getEntries().map((entry) => ({
					id: entry.id,
					parentId: entry.parentId,
					kind: entry.type,
					label: entry.type === "message" ? entry.message.role : entry.type,
				})),
			},
			messages: this.projection.messages,
			trace: this.projection.trace,
			error: projectError ?? this.error,
			roadmap,
		};
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	async newSession(): Promise<void> {
		await this.mutate(async () => this.open(SessionManager.create(this.options.cwd, this.sessionDir)));
	}

	async selectSession(id: string): Promise<void> {
		await this.mutate(async () => {
			await this.refreshSessions();
			const manager = this.managers.get(id);
			const path = this.paths.get(id);
			if (!manager && !path) throw new ServiceError(404, "Unknown session");
			if (manager) await this.open(manager);
			else if (path) await this.open(SessionManager.open(path, this.sessionDir, this.options.cwd));
		});
	}

	async rename(name: string): Promise<void> {
		await this.mutate(async () => {
			this.session.setSessionName(name);
		});
	}

	async setModel(provider: string, modelId: string): Promise<void> {
		await this.mutate(async () => {
			const model = this.session.modelRuntime
				.getAvailableSnapshot()
				.find((item) => item.provider === provider && item.id === modelId);
			if (!model)
				throw new ServiceError(400, "Model is not available. Configure provider credentials in the local profile.");
			await this.session.setModel(model);
			this.projectModelErrors.delete(this.session.sessionId);
		});
	}

	/** Start a prompt in the background so HTTP remains available for abort. */
	prompt(message: string, mode: "prompt" | "controlled" | "full" = "prompt"): void {
		this.startRun(mode, async (session) => {
			session.setActiveToolsByName(
				mode === "prompt" ? readTools : [...readTools, "edit", "write", "bash", ...this.resources.toolNames],
			);
			try {
				await session.prompt(this.resources.expand(message), { expandPromptTemplates: false });
			} finally {
				session.setActiveToolsByName(readTools);
			}
			const last = session.messages.findLast((message) => message.role === "assistant");
			if (last?.role === "assistant" && last.stopReason === "error")
				throw new Error(last.errorMessage ?? "Model request failed");
		});
	}

	/** Resolve only the outstanding request, never an entire turn. */
	decide(id: string, decision: "approved" | "denied"): boolean {
		return this.approvals.decide(id, decision);
	}

	/** Execute the stored revision without involving a model. Each command has its own approval. */
	async runChecks(revision: string): Promise<void> {
		this.assertIdle();
		const project = await this.projects.read();
		if (revision !== project.revision) throw new ServiceError(409, "检查配置已更新，请重新读取。");
		if (!project.checks.length) throw new ServiceError(400, "项目尚未配置检查命令。");
		this.startRun(
			"checks",
			async (_session, run) => {
				this.runState = { kind: "running", id: run.id };
				this.emit();
				for (const command of project.checks) {
					run.controller.signal.throwIfAborted();
					const toolCallId = randomUUID();
					const step: HistoryStep = { kind: "tool", name: "bash", toolCallId, status: "interrupted" };
					run.history.steps.push(step);
					run.activeSteps.set(toolCallId, step);
					const start = performance.now();
					try {
						await runControlledCommand(
							project.workspace,
							command,
							toolCallId,
							this.control,
							run.controller.signal,
						);
					} finally {
						step.durationMs = Math.round(performance.now() - start);
						run.activeSteps.delete(toolCallId);
					}
				}
			},
			project.checks,
		);
	}

	/** Compact only on explicit request, using the same cancellable operation lock. */
	async compact(instructions?: string): Promise<void> {
		this.startRun("compact", async (session) => {
			await session.compact(instructions);
		});
		await this.run?.promise;
	}

	async branch(id: string): Promise<void> {
		await this.mutate(async () => {
			this.assertEntry(id);
			const manager = this.session.sessionManager;
			const previousLeaf = manager.getLeafId();
			manager.branch(id);
			try {
				await this.open(manager);
			} catch (error) {
				if (previousLeaf === null) manager.resetLeaf();
				else manager.branch(previousLeaf);
				throw error;
			}
		});
	}

	async fork(id: string): Promise<void> {
		await this.mutate(async () => {
			this.assertEntry(id);
			const path = this.session.sessionFile;
			if (!path) throw new ServiceError(409, "Send a message before forking a session");
			// Follow AgentSessionRuntime: fork a separate manager so the source remains intact.
			const manager = SessionManager.open(path, this.sessionDir, this.options.cwd);
			manager.createBranchedSession(id);
			await this.open(manager);
		});
	}

	private assertEntry(id: string): void {
		if (!this.session.sessionManager.getEntry(id)) throw new ServiceError(404, "Unknown branch entry");
	}

	private startRun(
		kind: ActiveRun["kind"],
		operation: (session: AgentSession, run: ActiveRun) => Promise<void>,
		checks?: string[],
	): void {
		this.assertIdle();
		if (kind !== "checks" && !this.publishedSnapshot.selectedModel)
			throw new ServiceError(
				409,
				"No model configured. Set provider credentials in the server environment or local profile, then restart.",
			);
		const id = randomUUID();
		const run: ActiveRun = {
			id,
			history: {
				runId: id,
				kind,
				sessionId: this.session.sessionId,
				leafId: this.session.sessionManager.getLeafId(),
				status: "interrupted",
				startedAt: Date.now(),
				steps: [],
			},
			activeSteps: new Map(),
			controller: new AbortController(),
			kind,
			session: this.session,
			cancelled: false,
			nativeSettled: false,
			promise: Promise.resolve(),
		};
		this.run = run;
		this.historyWarning = undefined;
		const trackDelivery = kind === "checks" || kind === "controlled" || kind === "full";
		if (trackDelivery) {
			if (this.delivery?.files.length) this.previousDelivery = this.delivery;
			this.delivery = undefined;
		}
		this.busy = true;
		this.error = null;
		this.runState = { kind: "preparing", id: run.id };
		// Defer execution until the run owns its promise, including synchronous subscriber cancellation.
		run.promise = Promise.resolve().then(async () => {
			try {
				await this.saveRecovery();
				await this.saveHistory(run);
				if (!run.cancelled && trackDelivery) {
					const commands = checks ?? (await this.projects.read()).checks;
					run.tracker = await DeliveryTracker.start(this.options.cwd, run.id, commands);
				}
				if (!run.cancelled) await operation(run.session, run);
			} catch (error) {
				this.error = run.cancelled ? null : safeError(error);
			} finally {
				if (this.run === run && this.session === run.session) {
					run.nativeSettled = true;
					run.controller.abort();
					if (run.tracker) {
						try {
							this.delivery = await run.tracker.finish(
								run.cancelled ? "cancelled" : this.error ? "failed" : "succeeded",
							);
						} catch {
							this.error = this.error ?? "无法生成交付报告，请在工作区核对实际改动。";
						}
					}
					this.projection.reconcile(run.session.messages);
					this.projectionVersion++;
					this.runState = run.cancelled
						? { kind: "cancelled", id: run.id }
						: this.error
							? { kind: "failed", id: run.id, error: this.error }
							: { kind: "succeeded", id: run.id };
					try {
						await this.refreshSessions();
					} catch (error) {
						this.recoveryWarning = `Recovery session list could not be refreshed: ${safeError(error)}`;
					}
					run.history.durationMs = Math.max(0, Date.now() - run.history.startedAt);
					run.history.status = this.runState.kind;
					run.history.error = this.error ?? undefined;
					if (run.tracker) run.history.delivery = this.delivery;
					await this.saveHistory(run);
					if (kind === "checks" && !existsSync(run.session.sessionFile ?? ""))
						this.historyWarning ??= "空会话尚未落盘，请先完成一次对话才能在重启后恢复检查记录。";
					await this.saveRecovery();
					this.busy = false;
					this.run = undefined;
					this.emit();
				}
			}
		});
		this.emit();
	}

	async abort(): Promise<void> {
		const run = this.run;
		if (!run) return;
		if (
			run.nativeSettled ||
			this.runState.kind === "succeeded" ||
			this.runState.kind === "failed" ||
			this.runState.kind === "cancelled"
		) {
			await run.promise;
			return;
		}
		if (!run.stop) {
			run.cancelled = true;
			this.runState = { kind: "cancelling", id: run.id };
			run.stop = Promise.resolve().then(async () => {
				run.controller.abort();
				if (run.kind !== "checks") await run.session.abort();
				await run.promise;
			});
			this.emit();
		}
		await run.stop;
	}

	private async saveRecovery(): Promise<void> {
		try {
			await this.recovery.write({
				version: 2,
				workspace: this.options.cwd,
				sessionId: this.session.sessionId,
				leafId: this.session.sessionManager.getLeafId(),
				entryCount: this.session.sessionManager.getEntries().length,
				run: this.runState,
			});
			this.recoveryWarning = null;
		} catch {
			this.recoveryWarning = "Recovery record was not saved. Original sessions remain available.";
		}
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		await Promise.all([this.abort(), this.studio.close()]);
		// The command caller owns mutation errors; shutdown must still dispose its final session.
		await this.mutation?.catch(() => {});
		await this.resources.close();
		this.unsubscribe?.();
		this.session.dispose();
		await this.session.modelRuntime.settleCredentialWrites();
		this.listeners.clear();
	}

	private assertIdle(): void {
		if (this.disposed) throw new ServiceError(503, "Workbench is shutting down");
		if (this.busy || this.mutating)
			throw new ServiceError(409, "A session operation is already running. Cancel or wait before switching.");
	}

	private mutate(operation: () => Promise<void>): Promise<void> {
		this.assertIdle();
		this.mutating = true;
		this.mutation = Promise.resolve().then(async () => {
			try {
				this.error = null;
				await operation();
				await this.refreshSessions();
				await this.saveRecovery();
			} finally {
				this.mutating = false;
				this.emit();
			}
		});
		this.emit();
		return this.mutation;
	}

	private async open(manager?: SessionManager): Promise<void> {
		const branch = manager?.getBranch() ?? [];
		const isNewSession = branch.length === 0;
		let projectError: string | null = null;
		const project = isNewSession
			? await this.projects.read().catch(() => {
					projectError = "无法读取项目配置，请检查设置并手动选择模型。";
					return undefined;
				})
			: undefined;
		// Restore the original instructions on resume and fork, without copying check commands into the prompt.
		const saved = branch.find((entry) => entry.type === "custom" && entry.customType === conventionsEntry);
		const conventions =
			project?.conventions ?? (saved?.type === "custom" && typeof saved.data === "string" ? saved.data : "");
		const settingsManager = SettingsManager.create(this.options.cwd, this.options.agentDir);
		// Resource discovery must not install configured packages or execute extensions in this host.
		const loaderSettings = SettingsManager.inMemory({
			...settingsManager.getSettings(),
			packages: [],
			extensions: [],
			skills: [],
			prompts: [],
			themes: [],
		});
		const loader = new DefaultResourceLoader({
			...this.options,
			settingsManager: loaderSettings,
			appendSystemPromptOverride: (base) => (conventions ? [...base, `项目编码约定：\n${conventions}`] : base),
			noExtensions: true,
			disabledBuiltinExtensions: ["mcp"],
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
		});
		await loader.reload();
		const modelRuntime = this.session?.modelRuntime;
		const restored = manager?.buildSessionContext();
		// The SDK restores non-empty conversations (including virtual model selections) itself.
		const metadataOnly = restored?.messages.length === 0;
		const restoredModel =
			metadataOnly && restored?.model
				? modelRuntime?.getModel(restored.model.provider, restored.model.modelId)
				: undefined;
		const { session } = await createAgentSession({
			...this.options,
			settingsManager,
			resourceLoader: loader,
			sessionManager: manager,
			modelRuntime,
			model: restoredModel,
			// Pi stores the level as a string; use the same persisted-level conversion as its SDK.
			thinkingLevel:
				metadataOnly && branch.some((entry) => entry.type === "thinking_level_change")
					? (restored?.thinkingLevel as AgentSession["thinkingLevel"])
					: undefined,
			customTools: [...createControlledTools(this.options.cwd, this.control), ...this.resources.tools(this.control)],
			tools: [...readTools, "write", "edit", "bash", "resource_list", "resource_call"],
		});
		try {
			session.setActiveToolsByName(readTools);
			if (project?.model) {
				const reference = project.model;
				const selected = session.modelRuntime
					.getAvailableSnapshot()
					.find((model) => model.provider === reference.provider && model.id === reference.id);
				if (selected) await session.setModel(selected);
				else projectError = "项目指定的模型不可用。请手动选择模型或更新项目配置。";
			} else if (isNewSession && process.env.DEEPSEEK_API_KEY) {
				const candidates = session.modelRuntime
					.getAvailableSnapshot()
					.filter((model) => model.provider === "deepseek");
				const deepseek = candidates.find((model) => model.id === "deepseek-flash") ?? candidates[0];
				if (!deepseek) {
					throw new ServiceError(
						409,
						"DeepSeek credentials are configured, but no DeepSeek model is available. Check the local model catalog.",
					);
				}
				await session.setModel(deepseek);
			}
			if (project?.conventions) session.sessionManager.appendCustomEntry(conventionsEntry, project.conventions);
			if (this.session) {
				await this.session.abort();
				await this.session.modelRuntime.settleCredentialWrites();
			}
		} catch (error) {
			session.dispose();
			throw error;
		}

		this.unsubscribe?.();
		this.session?.dispose();
		this.session = session;
		const restoredHistory = await this.historyStore.restore(
			session.sessionId,
			new Set(session.sessionManager.getBranch().map((entry) => entry.id)),
		);
		this.delivery = restoredHistory.delivery;
		this.previousDelivery = restoredHistory.previousDelivery;
		this.historyWarning = restoredHistory.warning;
		if (projectError) this.projectModelErrors.set(session.sessionId, projectError);
		this.sessionDir = session.sessionManager.getSessionDir();
		this.managers.set(session.sessionId, session.sessionManager);
		this.projection = new Projection(session.messages);
		this.projectionVersion++;
		this.runState = { kind: "idle" };
		this.unsubscribe = session.subscribe((event) => {
			if (this.session !== session) return;
			const run = this.run;
			if (run?.session === session && event.type === "tool_execution_start") {
				const step: HistoryStep = {
					kind: "tool",
					toolCallId: event.toolCallId,
					name: event.toolName,
					status: "interrupted",
				};
				run.activeSteps.set(event.toolCallId, step);
				run.history.steps.push(step);
			}
			if (run?.session === session && event.type === "message_end") {
				const message = event.message;
				if (message.role === "assistant") {
					run.history.steps.push({
						kind: "assistant",
						name: `${message.provider}/${message.model}`,
						status:
							message.stopReason === "error"
								? "failed"
								: message.stopReason === "aborted"
									? "cancelled"
									: "succeeded",
						durationMs: message.durationMs,
						inputTokens: message.usage.input,
						outputTokens: message.usage.output,
						usageSource: "assistant",
						error: message.errorMessage?.slice(0, 1500),
					});
				} else if (message.role === "toolResult") {
					const step = run.activeSteps.get(message.toolCallId);
					if (step) {
						run.activeSteps.delete(message.toolCallId);
						if (step.status !== "cancelled") step.status = message.isError ? "failed" : "succeeded";
						step.durationMs = message.durationMs;
						if (message.usage) {
							step.inputTokens = message.usage.input;
							step.outputTokens = message.usage.output;
							step.usageSource = "tool";
						}
						if (message.isError)
							step.error ??= message.content
								.filter((part) => part.type === "text")
								.map((part) => part.text)
								.join("\n")
								.slice(0, 1500);
					}
				}
			}
			if (
				run?.session === session &&
				(((run.kind === "prompt" || run.kind === "controlled" || run.kind === "full") &&
					event.type === "agent_settled") ||
					(run.kind === "compact" && event.type === "compaction_end"))
			) {
				// A completed native operation cannot be cancelled while its result/sidecar is being finalized.
				run.nativeSettled = true;
			}
			if (run?.session === session && (event.type === "agent_start" || event.type === "compaction_start")) {
				if (run.cancelled) void session.abort();
				else this.runState = { kind: "running", id: run.id };
			}
			this.projection.apply(event);
			this.emit();
		});
		this.error = session.model
			? null
			: "No model configured. Set provider credentials in the server environment or local profile, then restart.";
	}

	private async refreshSessions(): Promise<void> {
		const persisted = await SessionManager.list(this.options.cwd, this.sessionDir);
		this.paths = new Map(persisted.map((item) => [item.id, item.path]));
		const summaries = new Map(
			persisted.map((item) => [
				item.id,
				{
					id: item.id,
					title: item.name ?? (item.firstMessage.slice(0, 70) || "New session"),
					updatedAt: item.modified.toISOString(),
					messageCount: item.messageCount,
				},
			]),
		);
		// Pi intentionally defers writing empty sessions until their first conversation.
		for (const [id, manager] of this.managers) {
			if (!summaries.has(id))
				summaries.set(id, {
					id,
					title: manager.getSessionName() ?? "New session",
					updatedAt: new Date().toISOString(),
					messageCount: manager.buildSessionContext().messages.length,
				});
		}
		this.sessions = [...summaries.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
	}

	private emit(): void {
		// Publish one immutable-by-convention view so async operations cannot expose unversioned partial state.
		this.revision++;
		this.publishedSnapshot = this.buildSnapshot();
		for (const listener of this.listeners) listener();
	}
}
