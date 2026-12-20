// Persist the dispatch decision before calling a model. A lost response is never retried on restart.
import { randomUUID } from "node:crypto";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { arr, bool, compile, int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { compatibleChainData, reviewableChainRun } from "./chain-comparison.ts";
import { executeStep, validateChain } from "./chain-runner.ts";
import { canRetry, chainSpecSchema, externalId, isTerminal, studioSchemas } from "./chain-store.ts";
import { readDeerflow } from "./deerflow.ts";
import { score } from "./scoring.ts";
import { StudioError, type StudioStore } from "./store.ts";
import type { Chain, ChainRun, DatasetVersion, StudioPage } from "./types.ts";

const runId = str({ minLength: 1 });
const options = { singleStep: bool(), confirmModel: bool() };
const request = compile(
	union([
		obj({ kind: lit("chain-publish"), spec: chainSpecSchema }),
		obj({ kind: lit("chain-rebind"), chainId: studioSchemas.id, datasetId: studioSchemas.id }),
		obj({
			kind: lit("chain-start"),
			chainId: str(),
			row: int({ minimum: 0, maximum: 99 }),
			externalRunId: opt(externalId),
			...options,
		}),
		obj({ kind: lit("chain-resume"), runId, approve: bool(), ...options }),
		obj({ kind: lit("chain-cancel"), runId }),
		obj({ kind: lit("chain-batch-start"), chainId: runId, confirmModel: bool() }),
		obj({ kind: lit("chain-batch-resume"), batchId: runId, approve: bool(), confirmModel: bool() }),
		obj({ kind: lit("chain-batch-cancel"), batchId: runId }),
		obj({
			kind: lit("chain-regression"),
			batchId: studioSchemas.id,
			rows: arr(int({ minimum: 0, maximum: 99 }), { minItems: 1, maxItems: 100 }),
			name: studioSchemas.name,
		}),
	]),
);

export async function handleChain(
	store: StudioStore,
	revision: string,
	action: unknown,
	runtime: () => ModelRuntime,
	signal: AbortSignal,
): Promise<StudioPage> {
	if (!request.check(action)) throw new StudioError(400, "任务链参数无效，请检查版本和步骤。");
	const page = await store.read();
	if (page.revision !== revision) throw new StudioError(409, "记录已更新，请重新读取任务链。");
	if (action.kind === "chain-publish") {
		validateChain(page, action.spec);
		return store.publishChain(revision, action.spec);
	}
	if (action.kind === "chain-rebind") {
		const chain = page.chains?.find((item) => item.id === action.chainId);
		const target = page.datasets.find((item) => item.id === action.datasetId);
		if (!chain?.rule || !target || !compatibleChainData(validateChain(page, chain), target))
			throw new StudioError(400, "请为已配置评分的任务链选择另一份字段名和角色完全相同的数据。");
		return store.publishChain(revision, { name: chain.name, rule: chain.rule, steps: chain.steps }, target.id);
	}
	if (
		action.kind === "chain-batch-start" ||
		action.kind === "chain-regression" ||
		action.kind === "chain-batch-resume" ||
		action.kind === "chain-batch-cancel"
	) {
		const batch =
			action.kind === "chain-batch-start"
				? undefined
				: page.chainBatches?.find((item) => item.id === action.batchId);
		if (action.kind !== "chain-batch-start" && !batch) throw new StudioError(400, "找不到评测批次。");
		const chainId = action.kind === "chain-batch-start" ? action.chainId : batch?.chainId;
		const chain = page.chains?.find((c) => c.id === chainId);
		if (!chain?.rule) throw new StudioError(400, "批量评测需要已发布且配置评分规则的任务链。");
		const data = validateChain(page, chain);
		if (action.kind === "chain-regression") {
			if (new Set(action.rows).size !== action.rows.length) throw new StudioError(400, "回归集不能重复选择同一行。");
			const rows = action.rows
				.toSorted((a, b) => a - b)
				.map((index) => {
					const sample = batch?.runs[index];
					if (!sample || !reviewableChainRun(sample))
						throw new StudioError(400, "请选择已复核的错例、无法评分或执行失败的样本。");
					return data.rows[index];
				});
			return store.change(revision, { kind: "import", dataset: { name: action.name, fields: data.fields, rows } });
		}
		const batchId = batch?.id ?? randomUUID();
		const last = batch?.runs.at(-1);
		const run = last && !isTerminal(last) ? last : newRun(chain.id, batch?.runs.length ?? 0);
		if (last?.status === "cancelled" || run.row >= data.rows.length) throw new StudioError(409, "批次已结束。");
		if (action.kind === "chain-batch-cancel")
			return store.saveChainRun(revision, { ...run, status: "cancelled" }, batchId);
		if (action.kind === "chain-batch-resume") {
			if (last === run) approveRun(run, action.approve);
			else if (action.approve) throw new StudioError(409, "当前没有待确认步骤。");
		}
		let current = page;
		let sample = run;
		while (true) {
			signal.throwIfAborted();
			const remaining = sample.row + 1 < data.rows.length ? chain.steps : chain.steps.slice(sample.next);
			if (
				!action.confirmModel &&
				remaining.some(
					(step) => page.agents.find((a) => a.id === step.agentId)?.versions[step.version - 1].config.model,
				)
			)
				throw new StudioError(400, "需确认后才能批量调用真实模型。");
			current =
				sample.next === chain.steps.length
					? await finish(store, current, chain, sample, data, batchId)
					: await advance(store, current, chain, sample, data, chain.steps.length, runtime(), signal, batchId);
			if (
				signal.aborted ||
				(sample.status !== "succeeded" && sample.status !== "failed") ||
				sample.row + 1 >= data.rows.length
			)
				return current;
			sample = newRun(chain.id, sample.row + 1);
		}
	}
	let run: ChainRun;
	if (action.kind === "chain-start") {
		run = newRun(action.chainId, action.row);
	} else {
		const existing = page.chainRuns?.find((item) => item.id === action.runId);
		if (!existing) throw new StudioError(400, "找不到任务链运行记录。");
		run = existing;
		if (isTerminal(run)) throw new StudioError(409, "运行已结束。");
		if (action.kind === "chain-cancel") return store.saveChainRun(revision, { ...run, status: "cancelled" });
		approveRun(run, action.approve);
	}
	const chain = page.chains?.find((item) => item.id === run.chainId);
	if (!chain) throw new StudioError(400, "找不到指定的任务链版本。");
	const data = validateChain(page, chain);
	if (!data.rows[run.row]) throw new StudioError(400, "找不到所选样本。");
	signal.throwIfAborted();
	if (run.next === chain.steps.length) return finish(store, page, chain, run, data);
	let end = run.next;
	do {
		const step = chain.steps[end++];
		if (
			!action.confirmModel &&
			page.agents.find((agent) => agent.id === step.agentId)?.versions[step.version - 1].config.model
		)
			throw new StudioError(400, "需确认后才能调用真实模型。");
		if (action.singleStep || step.confirmAfter) break;
	} while (end < chain.steps.length);
	if (action.kind === "chain-start" && action.externalRunId) {
		// Link only the validated identifier. Evidence stays out of model input and local reports.
		run.externalRunId = (await readDeerflow(action.externalRunId, signal)).runId;
		signal.throwIfAborted();
	}
	return advance(store, page, chain, run, data, end, runtime(), signal);
}

function newRun(chainId: string, row: number): ChainRun {
	return {
		id: randomUUID(),
		chainId,
		row,
		startedAt: Date.now(),
		next: 0,
		status: "running",
		attempts: [],
		approvals: [],
	};
}

function approveRun(run: ChainRun, approve: boolean) {
	if (run.status === "running") throw new StudioError(409, "上次请求的执行结果未知。请先核对调用情况，不能重复执行。");
	if (approve !== (run.status === "waiting")) throw new StudioError(409, "请核对当前步骤的确认状态。");
	if (approve) run.approvals.push(run.next - 1);
}

async function advance(
	store: StudioStore,
	page: StudioPage,
	chain: Chain,
	run: ChainRun,
	data: DatasetVersion,
	end: number,
	runtime: ModelRuntime,
	signal: AbortSignal,
	batchId?: string,
) {
	while (run.next < end) {
		const step = chain.steps[run.next];
		run.status = "running";
		page = await store.saveChainRun(page.revision, run, batchId);
		if (signal.aborted) return store.saveChainRun(page.revision, { ...run, status: "cancelled" }, batchId);
		const attempt = await executeStep(page, chain, run, runtime, signal);
		run.attempts.push(attempt);
		if (attempt.status === "cancelled" || signal.aborted) run.status = "cancelled";
		else if (attempt.status === "failed")
			run.status = canRetry(chain, run.next, run.attempts.length) ? "retry" : "failed";
		else {
			run.next++;
			if (step.confirmAfter) run.status = "waiting";
			else if (run.next === chain.steps.length) return finish(store, page, chain, run, data, batchId);
			else run.status = "paused";
		}
		page = await store.saveChainRun(page.revision, run, batchId);
		if (run.status !== "paused") break;
	}
	return page;
}

// Commit approval, held-out score and final output together under one revision.
function finish(
	store: StudioStore,
	page: StudioPage,
	chain: Chain,
	run: ChainRun,
	data: DatasetVersion,
	batchId?: string,
) {
	const last = run.attempts.at(-1);
	const step = chain.steps[chain.steps.length - 1];
	const config = page.agents.find((agent) => agent.id === step.agentId)?.versions[step.version - 1].config;
	if (
		!config ||
		last?.status !== "succeeded" ||
		last.step !== chain.steps.length - 1 ||
		chain.steps.some((item, index) => item.confirmAfter && !run.approvals.includes(index))
	)
		throw new StudioError(409, "任务链尚未完成或缺少确认。");
	run.status = "succeeded";
	run.result = last.output;
	if (chain.rule) run.score = score(data, run.row, config, last, chain.rule);
	return store.saveChainRun(page.revision, run, batchId);
}
