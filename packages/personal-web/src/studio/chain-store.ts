// Validate chain references on disk and retain unfinished executions across history pruning.
import { arr, bool, equal, int, lit, nullable, obj, oneOf, str, union } from "@earendil-works/pi-schema";
import { score } from "./scoring.ts";
import type { Chain, ChainBatch, ChainRun, DatasetVersion, StudioPage } from "./types.ts";

export const chainBatchLimit = 20;
export const chainRunLimit = 100;
export const attemptLimit = 30;
export const externalId = str({ pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" });

const id = str({ pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$" });
const labelPattern = "^[^\\s\\x00-\\x1f](?:[^\\x00-\\x1f]*[^\\s\\x00-\\x1f])?$";
const name = str({ minLength: 1, maxLength: 100, pattern: labelPattern });
const field = str({ minLength: 1, maxLength: 64, pattern: labelPattern });
const version = int({ minimum: 1 });
const rule = obj({ kind: oneOf(["classification", "engineering"]), answer: field, key: str({ maxLength: 64 }) });
export const studioSchemas = { id, labelPattern, name, field, version, rule };

const chainFields = {
	name,
	rule: nullable(rule),
	steps: arr(
		obj({
			agentId: id,
			version,
			previousAlias: union([lit(""), field]),
			confirmAfter: bool(),
			onFailure: oneOf(["pause", "stop"]),
		}),
		{ minItems: 1, maxItems: 10 },
	),
};
export const chainSpecSchema = obj(chainFields);
export const chainSchema = obj({ id, version, ...chainFields });

export function validChains(page: StudioPage, datasets: Map<string, DatasetVersion>): boolean {
	const versions = new Map<string, number>();
	const bindings = new Map<string, { chain: Chain; dataset: DatasetVersion }>();
	const agents = new Map(page.agents.map((agent) => [agent.id, agent]));
	const chains = page.chains ?? [];
	for (let index = chains.length - 1; index >= 0; index--) {
		const chain = chains[index];
		if (bindings.has(chain.id) || chain.version !== (versions.get(chain.name) ?? 0) + 1) return false;
		versions.set(chain.name, chain.version);
		let dataset: DatasetVersion | undefined;
		for (const [stepIndex, step] of chain.steps.entries()) {
			const config = agents.get(step.agentId)?.versions[step.version - 1]?.config;
			if (!config) return false;
			dataset ??= datasets.get(config.datasetId);
			if (!dataset || dataset.id !== config.datasetId) return false;
			if (step.previousAlias && (!stepIndex || !config.mapping.some((item) => item.alias === step.previousAlias)))
				return false;
		}
		const rule = chain.rule;
		if (
			!dataset ||
			(rule && !dataset.fields.some((column) => column.name === rule.answer && column.role === "answer"))
		)
			return false;
		bindings.set(chain.id, { chain, dataset });
	}
	const ids = new Set<string>();
	const runs = [...(page.chainRuns ?? [])];
	for (const batch of page.chainBatches ?? []) {
		if (ids.has(batch.id) || !bindings.get(batch.chainId)?.chain.rule) return false;
		ids.add(batch.id);
		for (const [row, run] of batch.runs.entries()) {
			if (run.chainId !== batch.chainId || run.row !== row || run.externalRunId) return false;
			if (row < batch.runs.length - 1 && run.status !== "succeeded" && run.status !== "failed") return false;
			runs.push(run);
		}
	}
	for (const run of runs) {
		const binding = bindings.get(run.chainId);
		if (!binding || ids.has(run.id) || !binding.dataset.rows[run.row]) return false;
		ids.add(run.id);
		if (!validCheckpoint(binding.chain, run)) return false;
		if (run.status === "succeeded" && binding.chain.rule) {
			const step = binding.chain.steps.at(-1);
			const config = step && agents.get(step.agentId)?.versions[step.version - 1].config;
			const last = run.attempts.at(-1);
			if (!config || !last || !equal(run.score, score(binding.dataset, run.row, config, last, binding.chain.rule)))
				return false;
		}
	}
	return true;
}

/** Reserve enough attempts to run every remaining step once. */
export function canRetry(chain: Chain, step: number, attempts: number) {
	return chain.steps[step].onFailure === "pause" && attempts + chain.steps.length - step <= attemptLimit;
}

/** Reconstruct the cursor from the stored attempt log before trusting a resume or approval. */
function validCheckpoint(chain: Chain, run: ChainRun) {
	let next = 0;
	let approved = 0;
	let waiting = false;
	const last = run.attempts.at(-1);
	for (const [index, attempt] of run.attempts.entries()) {
		const step = chain.steps[next];
		if (!step || waiting || attempt.step !== next) return false;
		if (attempt.status === "succeeded") {
			// The host can receive cancellation between the model reply and advancing the cursor.
			if (run.status === "cancelled" && attempt === last && run.next === next) break;
			if (step.confirmAfter) {
				if (run.approvals[approved] === next) approved++;
				else waiting = true;
			}
			next++;
		} else if (attempt.status === "cancelled") {
			if (attempt !== last || run.status !== "cancelled") return false;
		} else if (attempt !== last && !canRetry(chain, next, index + 1)) return false;
	}
	if (next !== run.next || approved !== run.approvals.length) return false;
	if (run.status !== "succeeded" && (run.result !== undefined || run.score !== undefined)) return false;
	if (waiting) return run.status === "waiting" || run.status === "cancelled";
	const retryable = last?.status === "failed" && canRetry(chain, next, run.attempts.length);
	switch (run.status) {
		case "waiting":
			return false;
		case "cancelled":
			return true;
		case "running":
			return last?.status !== "failed" || retryable;
		case "paused":
			return last?.status === "succeeded" && next < chain.steps.length && !chain.steps[next - 1].confirmAfter;
		case "retry":
			return retryable;
		case "failed":
			return last?.status === "failed" && !retryable;
		case "succeeded":
			return (
				next === chain.steps.length &&
				last?.status === "succeeded" &&
				run.result === last.output &&
				!!chain.rule === (run.score !== undefined)
			);
	}
}

export function isTerminal(run: ChainRun) {
	return run.status === "succeeded" || run.status === "failed" || run.status === "cancelled";
}

/** Keep the current write and all resumable runs before spending the remaining budget on history. */
export function retainChainRuns(runs: ChainRun[], byteLimit: number): ChainRun[] | undefined {
	return retainHistory(runs, byteLimit, chainRunLimit, isTerminal);
}

export function retainChainBatches(page: StudioPage, batches: ChainBatch[], byteLimit: number) {
	return retainHistory(batches, byteLimit, chainBatchLimit, (item) => {
		const last = item.runs[item.runs.length - 1];
		if (last.status === "cancelled") return true;
		if (!isTerminal(last)) return false;
		const first = page.chains?.find((c) => c.id === item.chainId)?.steps[0];
		const datasetId =
			first && page.agents.find((a) => a.id === first.agentId)?.versions[first.version - 1].config.datasetId;
		return item.runs.length === page.datasets.find((d) => d.id === datasetId)?.rows.length;
	});
}

function retainHistory<T>(
	runs: T[],
	byteLimit: number,
	limit: number,
	completed: (item: T) => boolean,
): T[] | undefined {
	const sizes = runs.map((run) => Buffer.byteLength(JSON.stringify(run)) + 1);
	// Each size includes the trailing separator, which accounts for the final closing bracket.
	let bytes = 1;
	let count = 0;
	for (const [index, run] of runs.entries()) {
		if (index && completed(run)) continue;
		bytes += sizes[index];
		count++;
	}
	if (bytes > byteLimit || count > limit) return undefined;
	return runs.filter((run, index) => {
		if (!index || !completed(run)) return true;
		if (count === limit || bytes + sizes[index] > byteLimit) return false;
		bytes += sizes[index];
		count++;
		return true;
	});
}
