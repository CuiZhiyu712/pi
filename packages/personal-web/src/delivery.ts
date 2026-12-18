// Compare the actual working tree across one prompt, independently of the model's claims.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { ToolOutcome } from "personal-agent/dist/control-types.js";
import type { DeliveryAction, DeliveryCheck, DeliveryFile, DeliveryReport } from "./delivery-types.ts";
import { redactDiagnostic } from "./errors.ts";

const maxFiles = 1024;
const maxBytes = 128 * 1024;
const maxSnapshotBytes = 12 * 1024 * 1024;
const maxDiffs = 12;
const omitted = "文件过大、类型不支持或无法安全读取，未展示内容。";

type FileState = { kind: "text"; text: string; oid: string } | { kind: "missing" } | { kind: "omitted"; stamp: string };
type Snapshot = {
	root: string;
	files: Map<string, FileState>;
	listed: Set<string>;
	dirty: Set<string>;
	partial: boolean;
	git: boolean;
};
type Edits = { before: string | undefined; after: string; ids: string[]; continuous: boolean };

/** Capture a bounded per-prompt baseline, then accept only observations from the tool host. */
export class DeliveryTracker {
	private readonly startState: Snapshot;
	private readonly runId: string;
	private readonly commands: string[];
	private readonly results = new Map<number, DeliveryCheck>();
	private readonly actions: DeliveryAction[] = [];
	private readonly edits = new Map<string, Edits>();
	private readonly notes = new Set<string>();

	private constructor(snapshot: Snapshot, runId: string, checks: string[]) {
		this.startState = snapshot;
		this.runId = runId;
		this.commands = checks;
	}

	static async start(cwd: string, runId: string, checks: string[]): Promise<DeliveryTracker> {
		return new DeliveryTracker(await snapshot(cwd), runId, checks);
	}

	record(outcome: ToolOutcome): void {
		const { kind, toolCallId, target } = outcome.proposal;
		const id = toolCallId.slice(0, 128);
		const output = display(outcome.output, 1400);
		if (this.actions.length < 64)
			this.actions.push({ kind, target: display(target, 700), toolCallId: id, status: outcome.status, output });
		else this.notes.add("工具记录过多，仅展示部分调用。");
		if (outcome.status !== "passed") this.notes.add("有工具调用未通过，请查看各次调用的状态和输出。");
		if (kind === "command") {
			// Repeated commands have separate approvals. A retry updates the last matching slot.
			const pending = this.commands.findIndex((command, index) => command === target && !this.results.has(index));
			const slot = pending < 0 ? this.commands.lastIndexOf(target) : pending;
			if (slot >= 0)
				this.results.set(slot, {
					command: display(target, 500),
					status: outcome.status,
					toolCallId: id,
					output,
					...(outcome.exitCode === undefined ? {} : { exitCode: outcome.exitCode }),
				});
			return;
		}
		if (outcome.status !== "passed" || outcome.after === undefined) return;
		if (this.results.size) this.notes.add("部分检查早于后续写入，请核对执行顺序并按需重新检查。");
		const previous = this.edits.get(target);
		if (this.edits.size >= 64 || outcome.after.length > maxBytes || (outcome.before?.length ?? 0) > maxBytes) {
			this.notes.add("部分写入超出记录上限，无法核对全部工具变更。");
			return;
		}
		if (previous) {
			previous.continuous &&= previous.after === outcome.before;
			previous.after = outcome.after;
			previous.ids.push(id);
		} else this.edits.set(target, { before: outcome.before, after: outcome.after, ids: [id], continuous: true });
	}

	async finish(status: DeliveryReport["status"]): Promise<DeliveryReport> {
		const initial = this.startState;
		const final = await snapshot(initial.root);
		if (!initial.git || !final.git) this.notes.add("未取得完整 Git 基线，仅核对已记录的写入，其他变化未知。");
		if (initial.partial || final.partial)
			this.notes.add("目录、链接、二进制或超限文件未完全扫描，变更列表可能不完整。");
		if (status !== "succeeded") this.notes.add("本轮未正常完成，已发生的改动不会自动撤销。");
		const checks = this.commands.map(
			(command, index): DeliveryCheck =>
				this.results.get(index) ?? { command: display(command, 500), status: "not_run", output: "" },
		);
		if (!checks.length) this.notes.add("项目未配置检查命令。");
		else if (checks.some((check) => check.status !== "passed")) this.notes.add("存在未运行或未通过的项目检查。");
		const files: DeliveryFile[] = [];
		const paths = new Set(this.edits.keys());
		if (initial.git && final.git) {
			for (const path of initial.files.keys()) paths.add(path);
			for (const path of final.files.keys()) paths.add(path);
		}
		for (const path of paths) {
			const edits = this.edits.get(path);
			const old = initial.files.get(path);
			let next = final.files.get(path);
			if (!next && (old || edits)) next = await fileState(final.root, path);
			if (!next) continue;
			if (!old && !edits && initial.listed.has(path)) continue;
			if (old?.kind === "omitted" && next.kind === "omitted" && old.stamp === next.stamp) continue;
			// A listed-at-end file absent from the initial Git listing may have been created by another writer.
			const fallback = !old && (!initial.git || initial.listed.has(path) || !final.listed.has(path));
			const before = old?.kind === "text" ? old.text : fallback ? edits?.before : undefined;
			const after = next.kind === "text" ? next.text : undefined;
			const hidden = old?.kind === "omitted" || next.kind === "omitted";
			if (!hidden && before === after) continue;
			if (files.length === maxDiffs) {
				this.notes.add("变更文件较多，仅展示前 12 个。");
				break;
			}
			const verified = !hidden && edits?.continuous && edits.before === before && edits.after === after;
			if (fallback && edits?.before !== undefined)
				this.notes.add("部分文件缺少轮初快照，差异从工具首次读取时计算。");
			const diff = hidden ? omitted : await gitDiff(before, after);
			if (!diff) this.notes.add("未能生成部分 Git 差异，请在本地核对文件。");
			files.push({
				path,
				source: verified ? "tool" : "unknown",
				toolCallIds: edits?.ids ?? [],
				diff: display(diff, 6400),
				preview: display(hidden ? omitted : (after ?? "文件已删除。"), 2400),
			});
		}
		if (files.some((file) => file.source === "unknown"))
			this.notes.add("存在归属不明的变化，命令副作用和外部编辑不自动归入工具写入。");
		const report: DeliveryReport = {
			runId: this.runId,
			status,
			baseline: [...initial.dirty].slice(0, 100),
			files,
			checks,
			actions: this.actions,
			notes: [...this.notes],
		};
		if (initial.dirty.size > 100) report.notes.push("轮初改动较多，仅展示前 100 项。");
		boundReport(report);
		return report;
	}
}

function display(text: string, limit: number): string {
	const safe = redactDiagnostic(text);
	return safe.length <= limit ? safe : `${safe.slice(0, limit)}\n…（已截断）`;
}

function boundReport(report: DeliveryReport): void {
	const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
	let excess = bytes(report) - 96 * 1024;
	if (excess <= 0) return;
	report.notes.push("交付报告已按大小限制缩减，完整内容请在本地核对。");
	for (const items of [report.actions, report.baseline, report.files]) {
		while (items.length && excess > 0) excess -= bytes(items.pop());
	}
	if (excess > 0) for (const check of report.checks) check.output = "（输出已省略）";
}

async function snapshot(cwd: string): Promise<Snapshot> {
	const state: Snapshot = {
		root: cwd,
		files: new Map(),
		listed: new Set(),
		dirty: new Set(),
		partial: false,
		git: false,
	};
	try {
		state.root = await realpath(cwd);
		// A plain directory has no index to inspect. Recognize both .git directories and worktree files.
		for (let directory = state.root; !existsSync(join(directory, ".git")); directory = dirname(directory)) {
			if (directory === dirname(directory)) return state;
		}
		// Read only index/HEAD metadata. git status or a working-tree diff could execute repository filters.
		const [staged, tracked, untracked] = await Promise.all([
			git(state.root, [
				"diff",
				"--cached",
				"--relative",
				"--no-ext-diff",
				"--no-textconv",
				"--no-renames",
				"--name-only",
				"-z",
				"--",
				".",
			]),
			git(state.root, ["ls-files", "--stage", "-z", "--", "."]),
			git(state.root, ["ls-files", "--others", "--exclude-standard", "-z", "--", "."]),
		]);
		const indexed = new Map<string, string>();
		for (const entry of tracked.split("\0")) {
			if (!entry) continue;
			const match = /^\d+ ([a-f0-9]+) \d\t([\s\S]+)$/.exec(entry);
			if (!match) throw new Error("Invalid Git index entry");
			indexed.set(match[2], match[1]);
		}
		for (const path of [...staged.split("\0"), ...untracked.split("\0")]) if (path) state.dirty.add(path);
		state.listed = new Set([...indexed.keys(), ...state.dirty]);
		const paths = [...state.listed];
		state.partial = paths.length > maxFiles;
		let bytes = 0;
		for (let i = 0; i < Math.min(paths.length, maxFiles); i += 16) {
			if (bytes >= maxSnapshotBytes) {
				state.partial = true;
				break;
			}
			const batch = paths.slice(i, i + 16);
			const entries = await Promise.all(batch.map((path) => fileState(state.root, path, indexed.get(path))));
			for (const [j, path] of batch.entries()) {
				const entry = entries[j];
				state.files.set(path, entry);
				if (entry.kind === "omitted") state.partial = true;
				else if (entry.kind === "text") {
					bytes += Buffer.byteLength(entry.text);
					if (indexed.get(path) !== entry.oid) state.dirty.add(path);
				} else if (indexed.has(path)) state.dirty.add(path);
			}
		}
		state.git = true;
	} catch {
		state.files.clear();
		state.dirty.clear();
	}
	return state;
}

async function fileState(root: string, path: string, indexOid?: string): Promise<FileState> {
	const file = resolve(root, path);
	const rel = relative(root, file);
	if (
		!rel ||
		isAbsolute(rel) ||
		rel.split(/[\\/]/).some((segment) => segment === ".." || segment.toLowerCase() === ".git")
	)
		return { kind: "omitted", stamp: "outside" };
	try {
		const info = await lstat(file);
		const stamp = [info.size, info.mtimeMs, info.ctimeMs].join(":");
		if (
			!info.isFile() ||
			info.nlink !== 1 ||
			info.size > maxBytes ||
			relative(file, await realpath(file)) !== "" ||
			/(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|auth\.json|models\.json|id_rsa|id_ed25519|.*\.(pem|pfx|key))$/i.test(path)
		)
			return { kind: "omitted", stamp };
		const handle = await open(file, "r");
		try {
			const current = await handle.stat();
			if (current.ino !== info.ino || current.dev !== info.dev || current.size !== info.size)
				return { kind: "omitted", stamp };
			const bytes = Buffer.alloc(info.size + 1);
			const read = await handle.read(bytes, 0, bytes.length, 0);
			if (read.bytesRead !== info.size) return { kind: "omitted", stamp };
			const content = bytes.subarray(0, info.size);
			if (content.includes(0)) return { kind: "omitted", stamp };
			const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content);
			const hash = (data: Buffer) =>
				createHash(indexOid?.length === 64 ? "sha256" : "sha1")
					.update(`blob ${data.length}\0`)
					.update(data)
					.digest("hex");
			let oid = hash(content);
			if (
				indexOid &&
				oid !== indexOid &&
				text.includes("\r\n") &&
				hash(Buffer.from(text.replaceAll("\r\n", "\n"))) === indexOid
			)
				oid = indexOid;
			return { kind: "text", text, oid };
		} finally {
			await handle.close();
		}
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return { kind: "missing" };
		return { kind: "omitted", stamp: "unreadable" };
	}
}

async function gitDiff(before: string | undefined, after: string | undefined): Promise<string> {
	let dir: string | undefined;
	try {
		dir = await mkdtemp(join(tmpdir(), "personal-agent-diff-"));
		if (before !== undefined) await writeFile(join(dir, "before"), before, { mode: 0o600 });
		if (after !== undefined) await writeFile(join(dir, "after"), after, { mode: 0o600 });
		return await git(dir, [
			"diff",
			"--no-index",
			"--no-ext-diff",
			"--no-textconv",
			"--no-color",
			"--",
			before === undefined ? "/dev/null" : "before",
			after === undefined ? "/dev/null" : "after",
		]);
	} catch {
		return "";
	} finally {
		if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

// Windows may search the child working directory before PATH for a bare executable name.
const gitExecutable = (process.env.PATH ?? "")
	.split(delimiter)
	.filter(isAbsolute)
	.map((dir) => join(dir, process.platform === "win32" ? "git.exe" : "git"))
	.find((file) => existsSync(file));

function git(cwd: string, args: string[]): Promise<string> {
	const executable = gitExecutable;
	if (!executable) return Promise.reject(new Error("Git unavailable"));
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
	env.GIT_NO_LAZY_FETCH = "1";
	env.GIT_TERMINAL_PROMPT = "0";
	return new Promise((done, reject) => {
		execFile(
			executable,
			["--no-optional-locks", "-c", "core.fsmonitor=false", ...args],
			{
				cwd,
				windowsHide: true,
				env,
				timeout: 3500,
				maxBuffer: 4 * 1024 * 1024,
				encoding: "utf8",
			},
			(error, stdout) => {
				if (error && !(args.includes("--no-index") && error.code === 1)) reject(error);
				else done(stdout);
			},
		);
	});
}
