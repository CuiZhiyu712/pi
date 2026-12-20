// Atomic workspace catalog. A revision covers drafts, immutable versions, evaluations and chain runs.
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
	arr,
	compile,
	equal,
	int,
	lit,
	map,
	nullable,
	num,
	obj,
	oneOf,
	opt,
	str,
	union,
} from "@earendil-works/pi-schema";
import {
	attemptLimit,
	chainBatchLimit,
	chainRunLimit,
	chainSchema,
	externalId,
	isTerminal,
	retainChainBatches,
	retainChainRuns,
	studioSchemas,
	validChains,
} from "./chain-store.ts";
import type {
	AgentDraft,
	BatchReport,
	ChainRun,
	ChainSpec,
	Change,
	DatasetVersion,
	StudioPage,
	Trial,
} from "./types.ts";

const sectionLimit = 8 * 1024 * 1024;
const workspaceLimit = sectionLimit * 7;
const trialLimit = 100;
const { id, labelPattern, name, field, version, rule } = studioSchemas;
const modelKey = str({ minLength: 1, maxLength: 256, pattern: labelPattern });
const format = oneOf(["json", "text"]);
const draft = obj({
	name,
	instructions: str({ maxLength: 8000, pattern: "\\S" }),
	model: nullable(obj({ provider: modelKey, id: modelKey })),
	tool: oneOf(["none", "lookup"]),
	inputFormat: format,
	outputFormat: format,
	maxOutputChars: int({ minimum: 16, maximum: 8192 }),
	timeoutSeconds: int({ minimum: 1, maximum: 120 }),
	datasetId: union([id, lit("")]),
	mapping: arr(obj({ field, alias: field }), { maxItems: 20 }),
});
const dataset = {
	name,
	fields: arr(obj({ name: field, role: oneOf(["input", "knowledge", "preference", "answer"]) }), {
		minItems: 1,
		maxItems: 20,
	}),
	rows: arr(map(str({ maxLength: 2000 })), { minItems: 1, maxItems: 100 }),
};
const changeSchema = compile(
	union([
		obj({ kind: lit("import"), dataset: obj(dataset) }),
		obj({ kind: lit("save"), agentId: nullable(id), draft }),
		obj({ kind: lit("publish"), agentId: id }),
		obj({ kind: lit("activate"), agentId: id, version }),
	]),
);
const row = int({ minimum: 0, maximum: 99 });
const result = {
	costUsd: opt(num({ minimum: 0 })),
	lookups: opt(arr(field, { maxItems: 1 })),
	durationMs: num({ minimum: 0 }),
	status: oneOf(["succeeded", "failed", "cancelled"]),
	output: str({ maxLength: 8192 }),
	error: opt(str({ maxLength: 8192 })),
};
const startedAt = int({ minimum: 0 });
const trialSchema = obj({ id, agentId: id, version: nullable(version), config: draft, startedAt, row, ...result });
const count = int({ minimum: 0, maximum: 100 });
const score = obj({ kind: oneOf(["correct", "wrong", "invalid"]), expected: str(), actual: str() });
const reportSchema = obj({
	id,
	agentId: id,
	version,
	startedAt,
	rule,
	items: arr(obj({ ...result, row, score }), { minItems: 1, maxItems: 100 }),
	summary: obj({
		total: count,
		correct: count,
		scored: count,
		failed: count,
		cancelled: count,
		durationMs: num({ minimum: 0 }),
		costUsd: opt(num({ minimum: 0 })),
		classes: arr(obj({ label: str(), total: count, correct: count }), { maxItems: 100 }),
	}),
});
const step = int({ minimum: 0, maximum: 9 });
const runSchema = obj({
	id,
	chainId: id,
	externalRunId: opt(externalId),
	row,
	startedAt,
	status: oneOf(["running", "waiting", "paused", "retry", "failed", "cancelled", "succeeded"]),
	next: int({ minimum: 0, maximum: 10 }),
	attempts: arr(obj({ step, startedAt, ...result }), { maxItems: attemptLimit }),
	approvals: arr(step, { maxItems: 10 }),
	result: opt(str({ maxLength: 8192 })),
	score: opt(score),
});
const envelope = compile(
	obj({
		format: lit(1),
		workspace: str(),
		page: obj({
			revision: id,
			agents: arr(
				obj({ id, draft, versions: arr(obj({ version, config: draft })), activeVersion: nullable(version) }),
			),
			datasets: arr(obj({ ...dataset, id, version })),
			trials: arr(trialSchema, { maxItems: trialLimit }),
			reports: opt(arr(reportSchema, { maxItems: 100 })),
			chains: opt(arr(chainSchema)),
			chainRuns: opt(arr(runSchema, { maxItems: chainRunLimit })),
			chainBatches: opt(
				arr(obj({ id, chainId: id, runs: arr(runSchema, { minItems: 1, maxItems: 100 }) }), {
					maxItems: chainBatchLimit,
				}),
			),
		}),
	}),
);

export class StudioError extends Error {
	readonly status: 400 | 409 | 500;
	constructor(status: 400 | 409 | 500, message: string) {
		super(message);
		this.status = status;
	}
}

export class StudioStore {
	private readonly profile: string;
	private readonly cwd: string;
	constructor(agentDir: string, cwd: string) {
		this.profile = resolve(agentDir);
		this.cwd = resolve(cwd);
	}

	async read(): Promise<StudioPage> {
		try {
			const { path, workspace } = await this.location("read");
			return await load(path, workspace);
		} catch {
			throw new StudioError(500, "无法读取智能体工作区，请核对本地文件。");
		}
	}

	async change(revision: string, input: unknown): Promise<StudioPage> {
		if (!changeSchema.check(input)) throw new StudioError(400, "智能体或数据格式无效，请检查必填项和预算。");
		return this.update(revision, (page) => apply(page, input));
	}

	publishChain(revision: string, spec: ChainSpec, datasetId?: string): Promise<StudioPage> {
		return this.update(revision, (page) => {
			// Publish all bindings in this revision without activating versions or replacing drafts.
			const steps = datasetId
				? spec.steps.map((step) => {
						const agent = page.agents.find((item) => item.id === step.agentId);
						const source = agent?.versions[step.version - 1];
						if (!agent || !source) throw new StudioError(400, "找不到步骤对应的智能体版本。");
						const config = { ...source.config, datasetId };
						let match = agent.versions.find((item) => equal(item.config, config));
						if (!match) {
							match = { version: agent.versions.length + 1, config };
							agent.versions.push(match);
						}
						return { ...step, version: match.version };
					})
				: spec.steps;
			page.chains ??= [];
			const previous = page.chains.find((chain) => chain.name === spec.name);
			page.chains.unshift({ ...spec, steps, id: randomUUID(), version: (previous?.version ?? 0) + 1 });
		});
	}

	saveChainRun(revision: string, run: ChainRun, batchId?: string): Promise<StudioPage> {
		return this.update(revision, (page) => {
			const batch = page.chainBatches?.find((item) => item.id === batchId);
			const runs = batchId ? (batch?.runs ?? []) : (page.chainRuns ?? []);
			const previous = runs.find((item) => item.id === run.id);
			if (
				previous &&
				(isTerminal(previous) ||
					previous.chainId !== run.chainId ||
					previous.externalRunId !== run.externalRunId ||
					previous.row !== run.row ||
					previous.startedAt !== run.startedAt ||
					previous.attempts.some((attempt, index) => !equal(attempt, run.attempts[index])) ||
					previous.approvals.some((step, index) => run.approvals[index] !== step))
			)
				throw new StudioError(409, "执行记录已结束，或任务链、样本、历史步骤及审批记录发生变化。");
			if (batchId) {
				if (previous ? previous !== runs.at(-1) : run.row !== runs.length)
					throw new StudioError(409, "批次进度已变化。");
				runs[run.row] = run;
				const batches = [
					{ id: batchId, chainId: run.chainId, runs },
					...(page.chainBatches ?? []).filter((item) => item.id !== batchId),
				];
				const retained = retainChainBatches(page, batches, sectionLimit * 2);
				if (!retained) throw new StudioError(400, "任务链批次已满，请先取消未完成的批次或缩短输出。");
				page.chainBatches = retained;
				return;
			}
			const retained = retainChainRuns([run, ...runs.filter((item) => item.id !== run.id)], sectionLimit);
			if (!retained) throw new StudioError(400, "执行记录已满，请先完成或取消其他任务链。");
			page.chainRuns = retained;
		});
	}

	async record(revision: string, trial: Trial): Promise<StudioPage> {
		return this.update(revision, (page) => {
			const config = agentConfig(page, trial);
			if (!config || !equal(config, trial.config) || page.trials.some((item) => item.id === trial.id))
				throw new StudioError(409, "试跑版本已变化或记录已存在。");
			page.trials.unshift(trial);
			if (page.trials.length > trialLimit) page.trials.pop();
			let size = 2;
			for (const [index, item] of page.trials.entries()) {
				size += Buffer.byteLength(JSON.stringify(item)) + 1;
				if (size > sectionLimit) {
					if (!index) throw new StudioError(400, "试跑记录过大。");
					page.trials.length = index;
					break;
				}
			}
		});
	}

	/** Consume the submitted revision before starting billable work, including across processes. */
	reserveBatch(revision: string) {
		return this.update(revision, () => {});
	}

	/** Published configurations and datasets are immutable, so unrelated edits can be retained. */
	recordBatch(report: BatchReport) {
		return this.update(null, (page) => {
			page.reports ??= [];
			const reports = page.reports;
			reports.unshift(report);
			let bytes = 2;
			for (const [index, item] of reports.entries()) {
				bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
				if (index === 100 || bytes > sectionLimit * 2) {
					if (!index) throw new StudioError(400, "评测报告过大。");
					reports.length = index;
					break;
				}
			}
		});
	}

	private async location(mode: "read" | "write") {
		const workspace = await realpath(this.cwd);
		if (!(await lstat(workspace)).isDirectory()) throw new Error();
		const directory = join(this.profile, "studio");
		for (const dir of [this.profile, directory]) {
			if (mode === "write") await mkdir(dir, { recursive: true, mode: 0o700 });
			try {
				if (!(await lstat(dir)).isDirectory()) throw new Error();
			} catch (error) {
				if (mode === "read" && fsCode(error, "ENOENT")) break;
				throw error;
			}
		}
		const key = createHash("sha256").update(workspace).digest("hex");
		return { workspace, path: join(directory, `${key}.json`) };
	}

	private async update(revision: string | null, mutate: (page: StudioPage) => void): Promise<StudioPage> {
		try {
			const { path, workspace } = await this.location("write");
			const temporary = `${path}.tmp`;
			// The same exclusive temporary name protects read/compare/rename across host processes.
			const file = await open(temporary, "wx", 0o600);
			try {
				let page: StudioPage;
				try {
					page = await load(path, workspace);
					if (revision !== null && page.revision !== revision)
						throw new StudioError(409, "智能体工作区已更新，请重新加载。");
					mutate(page);
					page.revision = randomUUID();
					const data = { format: 1, workspace, page };
					if (!envelope.check(data) || !validRelations(page))
						throw new StudioError(400, "数据字段、授权映射或版本无效。");
					if (
						Buffer.byteLength(
							JSON.stringify({
								...data,
								page: {
									...page,
									trials: [],
									reports: undefined,
									chainRuns: undefined,
									chainBatches: undefined,
								},
							}),
						) > sectionLimit
					)
						throw new StudioError(400, "智能体、任务链模板和数据集已超过 8 MiB。");
					const content = JSON.stringify(data);
					if (Buffer.byteLength(content) > workspaceLimit) throw new StudioError(400, "工作区超过 56 MiB。");
					await file.writeFile(content);
					await file.sync();
				} finally {
					await file.close();
				}
				await rename(temporary, path);
				return page;
			} catch (error) {
				await unlink(temporary);
				throw error;
			}
		} catch (error) {
			if (error instanceof StudioError) throw error;
			if (fsCode(error, "EEXIST")) throw new StudioError(409, "正在写入或存在未完成的保存，请核对后重试。");
			throw new StudioError(500, "无法保存智能体工作区，请核对本地文件和目录权限。");
		}
	}
}

function apply(page: StudioPage, change: Change) {
	switch (change.kind) {
		case "import": {
			const previous = page.datasets.find((item) => item.name === change.dataset.name);
			page.datasets.unshift({ ...change.dataset, id: randomUUID(), version: (previous?.version ?? 0) + 1 });
			return;
		}
		case "save":
			if (change.agentId === null) {
				page.agents.unshift({ id: randomUUID(), draft: change.draft, versions: [], activeVersion: null });
				return;
			}
			break;
	}
	const agent = page.agents.find((item) => item.id === change.agentId);
	if (!agent) throw new StudioError(400, "找不到所选智能体。");
	switch (change.kind) {
		case "save":
			agent.draft = change.draft;
			break;
		case "publish":
			if (!agent.draft.mapping.length) throw new StudioError(400, "发布前请授权至少一个可读字段。");
			agent.activeVersion = agent.versions.length + 1;
			agent.versions.push({ version: agent.activeVersion, config: agent.draft });
			break;
		case "activate":
			if (!agent.versions[change.version - 1]) throw new StudioError(400, "找不到所选版本。");
			agent.activeVersion = change.version;
	}
}

async function load(path: string, workspace: string): Promise<StudioPage> {
	const info = await lstat(path).catch((error) => {
		if (!fsCode(error, "ENOENT")) throw error;
	});
	if (!info) return { revision: "0", agents: [], datasets: [], trials: [] };
	if (!info.isFile() || info.nlink !== 1 || info.size > workspaceLimit) throw new Error();
	const bytes = await readFile(path);
	if (bytes.length > workspaceLimit) throw new Error();
	const saved: unknown = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
	if (!envelope.check(saved) || saved.workspace !== workspace || !validRelations(saved.page)) throw new Error();
	return saved.page;
}

function agentConfig(page: StudioPage, trial: Trial) {
	const agent = page.agents.find((item) => item.id === trial.agentId);
	return trial.version === null ? agent?.draft : agent?.versions[trial.version - 1]?.config;
}

function safeField(value: string) {
	return !Object.hasOwn(Object.prototype, value) && value !== "prototype" && !/[\p{Cc}\p{Cf}]/u.test(value);
}

function validRelations(page: StudioPage) {
	const datasets = new Map<string, DatasetVersion>();
	const numbers = new Map<string, number>();
	for (let index = page.datasets.length - 1; index >= 0; index--) {
		const data = page.datasets[index];
		if (datasets.has(data.id) || data.version !== (numbers.get(data.name) ?? 0) + 1) return false;
		numbers.set(data.name, data.version);
		datasets.set(data.id, data);
		const fields = new Set(data.fields.map((item) => item.name));
		if (fields.size !== data.fields.length || data.fields.some((item) => !safeField(item.name))) return false;
		if (
			data.rows.some(
				(row) =>
					Object.keys(row).length !== fields.size || data.fields.some((item) => !Object.hasOwn(row, item.name)),
			)
		)
			return false;
	}
	function validConfig(config: AgentDraft) {
		if (config.instructions.includes("\0")) return false;
		if (!config.datasetId) return !config.mapping.length;
		const source = datasets.get(config.datasetId);
		if (!source) return false;
		const fields = new Set<string>();
		const aliases = new Set<string>();
		for (const { field, alias } of config.mapping) {
			const column = source.fields.find((item) => item.name === field);
			if (!column || column.role === "answer" || fields.has(field) || aliases.has(alias) || !safeField(alias))
				return false;
			fields.add(field);
			aliases.add(alias);
		}
		return true;
	}
	const agents = new Set<string>();
	for (const agent of page.agents) {
		if (agents.has(agent.id) || !validConfig(agent.draft)) return false;
		agents.add(agent.id);
		if (agent.activeVersion === null ? agent.versions.length : !agent.versions[agent.activeVersion - 1]) return false;
		if (
			agent.versions.some(
				(item, i) => item.version !== i + 1 || !item.config.mapping.length || !validConfig(item.config),
			)
		)
			return false;
	}
	const reportIds = new Set<string>();
	for (const report of page.reports ?? []) {
		const config = page.agents.find((agent) => agent.id === report.agentId)?.versions[report.version - 1]?.config;
		const data = config && datasets.get(config.datasetId);
		if (
			!data ||
			reportIds.has(report.id) ||
			report.items.length !== data.rows.length ||
			report.summary.total !== report.items.length ||
			report.items.some((item, index) => item.row !== index) ||
			!data.fields.some((column) => column.name === report.rule.answer && column.role === "answer")
		)
			return false;
		reportIds.add(report.id);
	}
	const trials = new Set<string>();
	for (const trial of page.trials) {
		// A draft can have changed since a previous trial. Published versions must still match exactly.
		const config = agentConfig(page, trial);
		if (
			trials.has(trial.id) ||
			!config ||
			!validConfig(trial.config) ||
			!trial.config.mapping.length ||
			!datasets.get(trial.config.datasetId)?.rows[trial.row] ||
			(trial.version !== null && !equal(config, trial.config))
		)
			return false;
		trials.add(trial.id);
	}
	return validChains(page, datasets);
}

function fsCode(error: unknown, code: string) {
	return error instanceof Error && "code" in error && error.code === code;
}
