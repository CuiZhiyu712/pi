import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLocalBashOperations,
	createLocalPowerShellOperations,
	createLsToolDefinition,
	createPowerShellToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Proposal, ToolControl, ToolOutcome } from "./control-types.ts";

const previewLimit = 64 * 1024;
const outputLimit = 12 * 1024;

function limitOutput(value: string): string {
	const bytes = Buffer.from(value);
	if (bytes.length <= outputLimit) return value;
	return `${bytes.subarray(0, outputLimit - 32).toString("utf8")}\n[output truncated]`;
}

function checkPath(cwd: string, input: string): string {
	const target = resolve(cwd, input);
	const path = relative(cwd, target);
	if (
		path === ".." ||
		path.startsWith(`..${sep}`) ||
		isAbsolute(path) ||
		/[\p{Cc}\p{Cf}\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/u.test(target) ||
		(process.platform === "win32" &&
			path.split(sep).some((name) => /:|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)))
	) {
		throw new Error("Unsafe workspace path");
	}
	return target;
}

// Inspect every component, including missing parents again after approval.
async function inspect(cwd: string, path: string) {
	if (relative(cwd, await realpath(cwd))) throw new Error("Workspace changed");
	let current = cwd;
	for (const name of relative(cwd, path).split(sep)) {
		current = join(current, name);
		const stat = await lstat(current).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return undefined;
		});
		if (!stat) return undefined;
		if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)))
			throw new Error("Links and special files are forbidden");
		if (current === path) return stat;
	}
	return undefined;
}

async function readable(cwd: string, input: string) {
	const path = checkPath(cwd, input);
	if (!(await inspect(cwd, path))) throw new Error("Path does not exist");
	return path;
}

// ripgrep skips symlinks by default but treats hard links as ordinary content.
async function checkSearchTree(path: string, signal: AbortSignal | undefined): Promise<void> {
	const entries = await readdir(path, { withFileTypes: true });
	for (const entry of entries) {
		signal?.throwIfAborted();
		const child = join(path, entry.name);
		if (entry.isDirectory()) await checkSearchTree(child, signal);
		else if (entry.isFile() && (await lstat(child)).nlink !== 1) throw new Error("Hard link in search scope");
	}
}

async function snapshot(cwd: string, path: string) {
	const stat = await inspect(cwd, path);
	if (!stat) return undefined;
	if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("Expected a UTF-8 file up to 1 MiB");
	const text = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(await readFile(path));
	if (text.includes("\0")) throw new Error("Binary files are unsupported");
	return { stat, text };
}

function previewChange(before: string | undefined, after: string) {
	if (!after.isWellFormed() || after.includes("\0") || Buffer.byteLength(after) > 1024 * 1024)
		throw new Error("Expected UTF-8 text up to 1 MiB");
	// Preserve line endings in the comparison and make invisible edits explicit.
	const old = before?.match(/[^\n]*\n|[^\n]+$/g) ?? [];
	const next = after.match(/[^\n]*\n|[^\n]+$/g) ?? [];
	let start = 0;
	while (start < old.length && old[start] === next[start]) start++;
	while (old.length > start && next.length > start && old.at(-1) === next.at(-1)) {
		old.pop();
		next.pop();
	}
	const describe = (line: string) => JSON.stringify(line).replaceAll("\ufeff", "\\uFEFF");
	return [
		before === undefined ? "New file" : `From line ${start + 1}`,
		...old.slice(start).map((line) => `- ${describe(line)}`),
		...next.slice(start).map((line) => `+ ${describe(line)}`),
	].join("\n");
}

async function request(outcome: ToolOutcome, control: ToolControl, signal: AbortSignal | undefined) {
	if (Buffer.byteLength(outcome.proposal.preview) > previewLimit)
		throw new Error("Preview exceeds 64 KiB. Split the change.");
	signal?.throwIfAborted();
	const decision = await control.approve({ ...outcome.proposal }, signal);
	outcome.decision = decision;
	signal?.throwIfAborted();
	if (decision !== "approved") {
		outcome.status = decision;
		throw new Error(`Approval ${decision}`);
	}
}

async function tracked<T>(
	proposal: Proposal,
	control: ToolControl,
	signal: AbortSignal | undefined,
	run: (outcome: ToolOutcome) => Promise<T>,
): Promise<T> {
	const outcome: ToolOutcome = { proposal, status: "failed", output: "" };
	try {
		const value = await run(outcome);
		outcome.status = "passed";
		return value;
	} catch (error) {
		if (signal?.aborted) outcome.status = "cancelled";
		outcome.output = limitOutput(`${error instanceof Error ? error.message : String(error)}\n${outcome.output}`);
		throw new Error(outcome.output);
	} finally {
		control.record(outcome);
	}
}

async function change(
	proposal: Proposal,
	control: ToolControl,
	signal: AbortSignal | undefined,
	compute: (before: string | undefined) => Promise<string>,
) {
	return tracked(proposal, control, signal, async (outcome) => {
		const { cwd } = proposal;
		const path = checkPath(cwd, proposal.target);
		proposal.target = relative(cwd, path).split(sep).join("/");
		const original = await snapshot(cwd, path);
		const after = await compute(original?.text);
		proposal.preview = previewChange(original?.text, after);
		if (Buffer.byteLength(proposal.preview) > previewLimit) {
			proposal.preview = "";
			throw new Error("Preview exceeds 64 KiB. Split the change.");
		}
		await request(outcome, control, signal);
		const verify = async () => {
			const current = await snapshot(cwd, path);
			if (
				current?.text !== original?.text ||
				current?.stat.ino !== original?.stat.ino ||
				current?.stat.dev !== original?.stat.dev
			) {
				outcome.status = "expired";
				throw new Error("File changed since preview");
			}
			signal?.throwIfAborted();
		};
		await verify();
		if (original) {
			const tmp = join(dirname(path), `.personal-${randomUUID()}`);
			await writeFile(tmp, after, { flag: "wx", mode: original.stat.mode });
			try {
				await verify();
				await rename(tmp, path);
			} finally {
				await unlink(tmp).catch(() => {});
			}
		} else {
			await mkdir(dirname(path), { recursive: true });
			await verify();
			await writeFile(path, after, { flag: "wx" });
		}
		outcome.before = original?.text;
		outcome.after = after;
		outcome.output = `Updated ${proposal.target}`;
		return { content: [{ type: "text" as const, text: outcome.output }], details: undefined };
	});
}

export async function runShell(
	cwd: string,
	raw: string,
	id: string,
	control: ToolControl,
	signal: AbortSignal | undefined,
	shell: "bash" | "powershell",
	timeout = 60,
) {
	const proposal: Proposal = { cwd, kind: "command", toolCallId: id, target: raw, preview: "" };
	return tracked(proposal, control, signal, async (outcome) => {
		if (!raw.trim() || !Number.isFinite(timeout) || timeout <= 0 || timeout > 120 || Buffer.byteLength(raw) > 60000)
			throw new Error("Expected a command and a timeout up to 120 seconds");
		proposal.preview = `${shell} · ${timeout}s · 非沙箱，命令能访问工作区外的文件及网络\n${raw}`;
		await request(outcome, control, signal);
		await readable(cwd, ".");
		signal?.throwIfAborted();
		const ops = shell === "bash" ? createLocalBashOperations() : createLocalPowerShellOperations();
		let bytes = Buffer.alloc(0);
		const env: NodeJS.ProcessEnv = {};
		for (const key of [
			"PATH",
			"HOME",
			"USERPROFILE",
			"SystemRoot",
			"WINDIR",
			"ComSpec",
			"PATHEXT",
			"TEMP",
			"TMP",
			"APPDATA",
			"LOCALAPPDATA",
			"LANG",
			"LC_ALL",
		])
			env[key] = process.env[key];
		try {
			const result = await ops.exec(raw, cwd, {
				signal,
				timeout,
				env,
				onData(chunk) {
					if (bytes.length <= outputLimit)
						bytes = Buffer.concat([bytes, chunk.subarray(0, outputLimit + 1 - bytes.length)]);
				},
			});
			outcome.exitCode = result.exitCode ?? undefined;
			if (result.exitCode !== 0) throw new Error(`Command exited with ${result.exitCode}`);
		} catch (error) {
			if (error instanceof Error && error.message.startsWith("timeout:")) outcome.status = "timeout";
			throw error;
		} finally {
			outcome.output = limitOutput(bytes.toString("utf8"));
		}
		return outcome.output;
	});
}

export async function runControlledCommand(
	cwd: string,
	raw: string,
	toolCallId: string,
	control: ToolControl,
	signal: AbortSignal,
): Promise<void> {
	await runShell(cwd, raw, toolCallId, control, signal, "bash");
}

export function controlledShell(cwd: string, control: ToolControl, shell: "bash" | "powershell"): ToolDefinition {
	const base = shell === "bash" ? createBashToolDefinition(cwd) : createPowerShellToolDefinition(cwd);
	return {
		...base,
		executionMode: "sequential" as const,
		outputSchema: undefined,
		description: `Request approval for a local ${shell} command (default 60 seconds, maximum 120).`,
		async execute(id: string, input: { command: string; timeout?: number }, signal: AbortSignal | undefined) {
			const output = await runShell(cwd, input.command, id, control, signal, shell, input.timeout);
			return { content: [{ type: "text" as const, text: output || "(no output)" }], details: undefined };
		},
	} as unknown as ToolDefinition;
}

export function createControlledTools(directory: string, control: ToolControl): ToolDefinition[] {
	const cwd = realpathSync(directory);
	const read = createReadToolDefinition(cwd);
	const ls = createLsToolDefinition(cwd, {
		operations: { exists: async (path) => !!(await inspect(cwd, path)), stat: lstat, readdir },
	});
	const find = createFindToolDefinition(cwd);
	const grep = createGrepToolDefinition(cwd);
	const checkedRead: typeof read = {
		...read,
		async execute(id, input, signal, update, ctx) {
			const path = await readable(cwd, input.path);
			return read.execute(id, { ...input, path }, signal, update, ctx);
		},
	};
	const checkedLs: typeof ls = {
		...ls,
		async execute(id, input, signal, update, ctx) {
			const path = await readable(cwd, input.path || ".");
			return ls.execute(id, { ...input, path }, signal, update, ctx);
		},
	};
	const checkedFind: typeof find = {
		...find,
		async execute(id, input, signal, update, ctx) {
			const path = await readable(cwd, input.path || ".");
			return find.execute(id, { ...input, path }, signal, update, ctx);
		},
	};
	const checkedGrep: typeof grep = {
		...grep,
		async execute(id, input, signal, update, ctx) {
			const path = await readable(cwd, input.path || ".");
			if ((await lstat(path)).isDirectory()) await checkSearchTree(path, signal);
			return grep.execute(id, { ...input, path }, signal, update, ctx);
		},
	};
	const write = createWriteToolDefinition(cwd);
	const edit = createEditToolDefinition(cwd);
	const controlledWrite = {
		...write,
		executionMode: "sequential" as const,
		renderCall: undefined,
		renderResult: undefined,
		outputSchema: undefined,
		execute(id: string, input: Parameters<typeof write.execute>[1], signal: AbortSignal | undefined) {
			return change(
				{ cwd, toolCallId: id, kind: "write", target: input.path, preview: "" },
				control,
				signal,
				async () => input.content,
			);
		},
	};
	const controlledEdit = {
		...edit,
		executionMode: "sequential" as const,
		renderCall: undefined,
		renderResult: undefined,
		outputSchema: undefined,
		execute(...args: Parameters<typeof edit.execute>) {
			const [id, input, signal] = args;
			return change(
				{ cwd, toolCallId: id, kind: "edit", target: input.path, preview: "" },
				control,
				signal,
				async (before) => {
					if (before === undefined) throw new Error("File does not exist");
					let after = before;
					const staged = createEditToolDefinition(cwd, {
						operations: {
							access: async () => {},
							readFile: async () => Buffer.from(before),
							writeFile: async (_path, value) => {
								after = value;
							},
						},
					});
					await staged.execute(...args);
					return after;
				},
			);
		},
	};
	// Pi validates arguments against each schema before calling these heterogeneous tools.
	return [
		checkedRead,
		checkedGrep,
		checkedFind,
		checkedLs,
		controlledWrite,
		controlledEdit,
		controlledShell(cwd, control, "bash"),
	] as unknown as ToolDefinition[];
}
