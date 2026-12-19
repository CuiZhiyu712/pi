// Atomic, workspace-local studio catalog. A revision covers drafts, immutable versions and the recent trial log.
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
import type { AgentDraft, BatchReport, Change, DatasetVersion, StudioPage, Trial } from "./types.ts";

const sectionLimit = 8 * 1024 * 1024;
const trialLimit = 100;
const id = str({ pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$" });
const labelPattern = "^[^\\s\\x00-\\x1f](?:[^\\x00-\\x1f]*[^\\s\\x00-\\x1f])?$";
const name = str({ minLength: 1, maxLength: 100, pattern: labelPattern });
const field = str({ minLength: 1, maxLength: 64, pattern: labelPattern });
const version = int({ minimum: 1 });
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
const result = {
	costUsd: opt(num({ minimum: 0 })),
	lookups: opt(arr(field, { maxItems: 1 })),
	row: int({ minimum: 0, maximum: 99 }),
	durationMs: num({ minimum: 0 }),
	status: oneOf(["succeeded", "failed", "cancelled"]),
	output: str({ maxLength: 8192 }),
	error: opt(str({ maxLength: 8192 })),
};
const startedAt = int({ minimum: 0 });
const trialSchema = obj({ id, agentId: id, version: nullable(version), config: draft, startedAt, ...result });
const count = int({ minimum: 0, maximum: 100 });
const reportSchema = obj({
	id,
	agentId: id,
	version,
	startedAt,
	rule: obj({ kind: oneOf(["classification", "engineering"]), answer: field, key: str({ maxLength: 64 }) }),
	items: arr(
		obj({ ...result, score: obj({ kind: oneOf(["correct", "wrong", "invalid"]), expected: str(), actual: str() }) }),
		{ minItems: 1, maxItems: 100 },
	),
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
						Buffer.byteLength(JSON.stringify({ ...data, page: { ...page, trials: [], reports: undefined } })) >
						sectionLimit
					)
						throw new StudioError(400, "智能体和数据集已超过 8 MiB。");
					const content = JSON.stringify(data);
					if (Buffer.byteLength(content) > sectionLimit * 4) throw new StudioError(400, "工作区超过 32 MiB。");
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
	if (!info.isFile() || info.nlink !== 1 || info.size > sectionLimit * 4) throw new Error();
	const bytes = await readFile(path);
	if (bytes.length > sectionLimit * 4) throw new Error();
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
	return true;
}

function fsCode(error: unknown, code: string) {
	return error instanceof Error && "code" in error && error.code === code;
}
