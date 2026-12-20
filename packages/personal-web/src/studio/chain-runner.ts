// Resolve published steps against one dataset and keep derived outputs inside each recipient's field grants.
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { runTrial } from "./runner.ts";
import { StudioError } from "./store.ts";
import type {
	AgentDraft,
	Chain,
	ChainAttempt,
	ChainRun,
	ChainSpec,
	ChainStep,
	DatasetVersion,
	StudioPage,
} from "./types.ts";

function publishedConfig(page: StudioPage, step: ChainStep): AgentDraft {
	const config = page.agents
		.find((agent) => agent.id === step.agentId)
		?.versions.find((item) => item.version === step.version)?.config;
	if (!config?.mapping.length) throw new StudioError(400, "请选择已发布且有输入授权的智能体版本。");
	return config;
}

export function validateChain(page: StudioPage, spec: ChainSpec): DatasetVersion {
	if (!spec.steps.length || spec.steps.length > 10) throw new StudioError(400, "任务链需要 1 到 10 个步骤。");
	const configs = spec.steps.map((step) => publishedConfig(page, step));
	const dataset = page.datasets.find((item) => item.id === configs[0].datasetId);
	if (!dataset || configs.some((config) => config.datasetId !== dataset.id))
		throw new StudioError(400, "所有步骤必须绑定同一个数据版本。");

	// A model may echo every input in its output, including data received transitively.
	const sources = new Set<string>();
	for (const [index, step] of spec.steps.entries()) {
		const { mapping } = configs[index];
		const fields = new Set<string>();
		const aliases = new Set<string>();
		for (const { field, alias } of mapping) {
			const column = dataset.fields.find((item) => item.name === field);
			if (!column || column.role === "answer" || fields.has(field) || aliases.has(alias))
				throw new StudioError(400, "步骤字段映射无效或包含评分答案。");
			fields.add(field);
			aliases.add(alias);
		}
		if (step.previousAlias) {
			if (index === 0 || !aliases.has(step.previousAlias))
				throw new StudioError(400, "只能将上一步输出传入后续步骤已授权的别名。");
			for (const field of sources)
				if (!fields.has(field)) throw new StudioError(400, "上一步输出可能包含当前步骤未授权的字段。");
		} else sources.clear();
		for (const { field, alias } of mapping) if (alias !== step.previousAlias) sources.add(field);
	}

	const rule = spec.rule;
	if (rule) {
		const needsKey = rule.kind === "classification" && configs[configs.length - 1].outputFormat === "json";
		if (
			!dataset.fields.some((column) => column.role === "answer" && column.name === rule.answer) ||
			(needsKey ? !rule.key.trim() : rule.key !== "")
		)
			throw new StudioError(400, "请选择评分答案列，并按最后一步的输出格式设置分类键。");
	}
	return dataset;
}

/** Execute just the reserved step. Approval, retries and persistence belong to the chain controller. */
export async function executeStep(
	page: StudioPage,
	chain: Chain,
	run: ChainRun,
	runtime: ModelRuntime,
	signal: AbortSignal,
): Promise<ChainAttempt> {
	const dataset = validateChain(page, chain);
	const step = chain.steps[run.next];
	const row = dataset.rows[run.row];
	if (run.status !== "running" || run.chainId !== chain.id || !step || !row)
		throw new StudioError(400, "任务链运行状态、步骤或样本无效。");
	const config = publishedConfig(page, step);
	const previous = step.previousAlias
		? run.attempts.findLast((attempt) => attempt.step === run.next - 1 && attempt.status === "succeeded")
		: undefined;
	if (step.previousAlias && !previous) throw new StudioError(400, "找不到上一步的成功输出。");
	const input = Object.fromEntries<string>(
		config.mapping.map(({ field, alias }) => {
			if (previous && alias === step.previousAlias) return [alias, previous.output];
			if (!Object.hasOwn(row, field)) throw new StudioError(400, "样本缺少已授权字段。");
			return [alias, row[field]];
		}),
	);
	const startedAt = Date.now();
	const result = await runTrial(config, input, runtime, signal);
	return { step: run.next, startedAt, ...result };
}
