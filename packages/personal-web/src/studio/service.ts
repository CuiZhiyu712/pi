// Resolve every trial against the persisted project, never against browser-supplied rows or prompts.
import { randomUUID } from "node:crypto";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { arr, bool, compile, int, lit, nullable, obj, oneOf, str, union } from "@earendil-works/pi-schema";
import { handleChain } from "./chain-service.ts";
import { runTrial } from "./runner.ts";
import { score, summarize } from "./scoring.ts";
import { StudioError, StudioStore } from "./store.ts";
import type { AgentDraft, BatchItem, DatasetVersion, StudioPage, TrialResult } from "./types.ts";

const agentId = str({ minLength: 1 });
const version = int({ minimum: 1 });
const row = int({ minimum: 0, maximum: 99 });
const confirmModel = bool();
const operationSchema = compile(
	union([
		obj({ kind: lit("run"), agentId, version: nullable(version), row, confirmModel }),
		obj({
			kind: lit("evaluate"),
			agentId,
			version,
			confirmModel,
			rule: obj({
				kind: oneOf(["classification", "engineering"]),
				answer: str({ minLength: 1, maxLength: 64 }),
				key: str({ maxLength: 64 }),
			}),
		}),
		obj({
			kind: lit("regression"),
			reportId: str(),
			rows: arr(row, { minItems: 1, maxItems: 100 }),
			name: str({ minLength: 1, maxLength: 100 }),
		}),
	]),
);

export class StudioService {
	private readonly store: StudioStore;
	private readonly runtime: () => ModelRuntime;
	private readonly shutdown = new AbortController();
	private operation?: Promise<StudioPage>;

	constructor(agentDir: string, cwd: string, runtime: () => ModelRuntime) {
		this.store = new StudioStore(agentDir, cwd);
		this.runtime = runtime;
	}

	read(): Promise<StudioPage> {
		return this.store.read();
	}

	/** Reject overlapping mutations before a second request can contact the model. */
	async request(body: Record<string, unknown>, signal: AbortSignal): Promise<StudioPage> {
		if (this.operation || this.shutdown.signal.aborted)
			throw new StudioError(409, "智能体正在处理其他操作，请稍后刷新。");
		const { revision, ...action } = body;
		if (typeof revision !== "string" || !revision) throw new StudioError(400, "缺少版本标记。");
		const lifetime = AbortSignal.any([signal, this.shutdown.signal]);
		lifetime.throwIfAborted();
		this.operation =
			typeof action.kind === "string" && action.kind.startsWith("chain-")
				? handleChain(this.store, revision, action, this.runtime, lifetime)
				: action.kind === "run" || action.kind === "evaluate" || action.kind === "regression"
					? this.run(revision, action, lifetime)
					: this.store.change(revision, action);
		try {
			return await this.operation;
		} finally {
			this.operation = undefined;
		}
	}

	async close(): Promise<void> {
		this.shutdown.abort();
		await this.operation?.catch(() => {});
	}

	private async run(revision: string, body: unknown, signal: AbortSignal): Promise<StudioPage> {
		if (!operationSchema.check(body)) throw new StudioError(400, "请检查智能体版本、样本和评分规则。");
		const page = await this.store.read();
		if (page.revision !== revision) throw new StudioError(409, "数据或配置已更新，请刷新后重新核对。");
		if (body.kind === "regression") {
			const report = page.reports?.find((entry) => entry.id === body.reportId);
			if (!report || new Set(body.rows).size !== body.rows.length)
				throw new StudioError(400, "报告不存在或样本重复。");
			const config = page.agents.find((entry) => entry.id === report.agentId)?.versions[report.version - 1]?.config;
			const source = page.datasets.find((data) => data.id === config?.datasetId);
			if (!source) throw new StudioError(400, "找不到原始数据版本。");
			const rows = body.rows.map((index) => {
				const item = report.items[index];
				if (!item || item.score.kind === "correct" || item.status === "cancelled")
					throw new StudioError(400, "请选择已复核的失败样本。");
				return source.rows[index];
			});
			return this.store.change(revision, {
				kind: "import",
				dataset: { name: body.name, fields: source.fields, rows },
			});
		}
		const { agentId, version, confirmModel } = body;
		const agent = page.agents.find((item) => item.id === agentId);
		const config = version === null ? agent?.draft : agent?.versions.find((item) => item.version === version)?.config;
		if (!config) throw new StudioError(400, "找不到所选智能体版本。");
		const dataset = page.datasets.find((item) => item.id === config.datasetId);
		if (!dataset) throw new StudioError(400, "请先绑定数据版本。");
		if (config.model && !confirmModel) throw new StudioError(400, "调用真实模型前需要确认。");
		const runtime = this.runtime();
		const model = config.model;
		if (
			model &&
			!runtime.getAvailableSnapshot().some((item) => item.provider === model.provider && item.id === model.id)
		)
			throw new StudioError(409, "该版本的模型不可用，无法试跑。请核对本地模型配置。");
		signal.throwIfAborted();
		const startedAt = Date.now();
		if (body.kind === "evaluate") {
			const { rule } = body;
			const needsKey = rule.kind === "classification" && config.outputFormat === "json";
			if (
				!dataset.fields.some((column) => column.name === rule.answer && column.role === "answer") ||
				(needsKey ? !rule.key.trim() : rule.key !== "")
			)
				throw new StudioError(400, "请选择评分答案列，并按输出格式设置分类键。");
			await this.store.reserveBatch(revision);
			const items: BatchItem[] = [];
			for (let row = 0; row < dataset.rows.length; row++) {
				const result: TrialResult = signal.aborted
					? { status: "cancelled", output: "", durationMs: 0, costUsd: 0 }
					: await runTrial(config, authorizedInput(config, dataset, row), runtime, signal);
				items.push({ ...result, row, score: score(dataset, row, config, result, rule) });
			}
			try {
				return await this.store.recordBatch({
					id: randomUUID(),
					agentId,
					version: body.version,
					startedAt,
					rule,
					items,
					summary: summarize(items),
				});
			} catch {
				throw new StudioError(500, "评测已结束，但报告未能保存。请先核对调用情况，避免重复计费。");
			}
		}
		const { row } = body;
		if (!dataset.rows[row]) throw new StudioError(400, "请选择已有样本。");
		const input = authorizedInput(config, dataset, row);
		const result = await runTrial(config, input, runtime, signal);
		try {
			return await this.store.record(revision, {
				id: randomUUID(),
				agentId,
				version,
				row,
				config,
				startedAt,
				...result,
			});
		} catch {
			throw new StudioError(500, "试跑已结束，但记录未能保存。请先核对调用情况，避免重复计费。");
		}
	}
}

/** Keep the answer and any unselected fields outside the runner, including its lookup tool. */
function authorizedInput(config: AgentDraft, dataset: DatasetVersion, row: number): Record<string, string> {
	if (!config.mapping.length) throw new StudioError(400, "请先授权输入字段。");
	const selected = new Map<string, string>();
	for (const { field, alias } of config.mapping) {
		const column = dataset.fields.find((item) => item.name === field);
		if (!column || column.role === "answer" || !Object.hasOwn(dataset.rows[row], field) || selected.has(alias))
			throw new StudioError(400, "当前字段映射无效或包含评分答案。");
		selected.set(alias, dataset.rows[row][field]);
	}
	return Object.fromEntries(selected);
}
