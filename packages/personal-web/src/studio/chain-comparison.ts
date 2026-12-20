// Compare immutable chain reports only where both versions have a usable score.
import type { Chain, ChainBatch, ChainRun, DatasetVersion, StudioPage } from "./types.ts";

/** Preserve field grants and held-out answers when publishing against a different dataset. */
export function compatibleChainData(source: DatasetVersion, target: DatasetVersion) {
	return (
		source.id !== target.id &&
		source.fields.length === target.fields.length &&
		source.fields.every((field) =>
			target.fields.some((column) => column.name === field.name && column.role === field.role),
		)
	);
}

/** Only finished failures and non-passing scores can become regression samples. */
export function reviewableChainRun(run: ChainRun) {
	return (
		run.status === "failed" ||
		(run.status === "succeeded" && (run.score?.kind === "wrong" || run.score?.kind === "invalid"))
	);
}

export function chainBaselines(page: StudioPage, target: Chain, datasetId: string, total: number) {
	const versions = new Map<string, number>();
	for (const chain of page.chains ?? []) {
		if (
			chain.name !== target.name ||
			chain.version === target.version ||
			!chain.rule ||
			!target.rule ||
			chain.rule.answer !== target.rule.answer ||
			chain.rule.kind !== target.rule.kind ||
			chain.rule.key !== target.rule.key
		)
			continue;
		const first = chain.steps[0];
		const source = page.agents.find((agent) => agent.id === first.agentId)?.versions[first.version - 1]?.config
			.datasetId;
		if (source === datasetId) versions.set(chain.id, chain.version);
	}
	return (page.chainBatches ?? []).flatMap((batch) => {
		const version = versions.get(batch.chainId);
		const last = batch.runs.at(-1);
		// The store verifies contiguous rows and requires all preceding rows to be terminal.
		if (!version || batch.runs.length !== total || (last?.status !== "succeeded" && last?.status !== "failed"))
			return [];
		return [{ batch, version }];
	});
}

export function compareChainRows(target: ChainBatch, base: ChainBatch) {
	const changes = new Map<number, string>();
	let improved = 0,
		regressed = 0,
		compared = 0;
	for (const run of target.runs) {
		const before = base.runs[run.row]?.score;
		const after = run.score;
		if (!before || !after || before.kind === "invalid" || after.kind === "invalid") {
			changes.set(run.row, "无法比较");
			continue;
		}
		compared++;
		if (before.kind === after.kind) changes.set(run.row, "通过情况不变");
		else if (after.kind === "correct") {
			improved++;
			changes.set(run.row, "改进");
		} else {
			regressed++;
			changes.set(run.row, "退步");
		}
	}
	return { changes, improved, regressed, compared };
}

export function chainMetrics(runs: ChainRun[]) {
	let duration = 0,
		cost: number | undefined = 0,
		attempts = 0,
		correct = 0,
		scored = 0;
	for (const run of runs) {
		if (run.score && run.score.kind !== "invalid") scored++;
		if (run.score?.kind === "correct") correct++;
		for (const attempt of run.attempts) {
			attempts++;
			duration += attempt.durationMs;
			if (cost === undefined || attempt.costUsd === undefined || !Number.isFinite(cost + attempt.costUsd))
				cost = undefined;
			else cost += attempt.costUsd;
		}
	}
	const accuracy = scored ? `${((100 * correct) / scored).toFixed(1)}%` : "无可评分样本";
	const price = cost === undefined || !attempts ? "费用未知" : `$${cost.toFixed(6)}`;
	return `正确率 ${accuracy}（${correct}/${scored}） · 尝试 ${attempts} 次 · 执行耗时 ${duration} ms · ${price}`;
}
