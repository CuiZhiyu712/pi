// A workspace and session own one directory of atomic run records. No replayable requests are stored.
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DeliveryReport } from "./delivery-types.ts";
import { redactDiagnostic } from "./errors.ts";
import type { HistoryPage, HistoryRun } from "./history-types.ts";
import { readProfileCredentialValues } from "./platforms/credentials.ts";

const unavailable = "部分运行历史无法读取，请核对本地配置目录。";
const namePattern = /^\d{13}-([a-f0-9-]{36})\.json$/;
const byteLimit = 512 * 1024;

export class HistoryStore {
	private readonly profile: string;
	private readonly root: string;
	private readonly workspace: string;

	constructor(profile: string, workspace: string) {
		this.profile = profile;
		this.root = join(profile, "history");
		this.workspace = workspace;
	}

	private async directory(sessionId: string, mode: "read" | "write") {
		const key = createHash("sha256").update(this.workspace).update("\0").update(sessionId).digest("hex");
		const path = join(this.root, key);
		for (const dir of [this.root, path]) {
			if (mode === "write")
				await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
					if (error.code !== "EEXIST") throw error;
				});
			if (!(await lstat(dir)).isDirectory()) throw new Error("Unsafe history directory");
		}
		return path;
	}

	async save(run: HistoryRun): Promise<void> {
		const directory = await this.directory(run.sessionId, "write");
		const name = `${run.startedAt}-${run.runId}.json`;
		if (!namePattern.test(name)) throw new Error("Invalid run identity");
		const credentials = readProfileCredentialValues(this.profile);
		// Redact free text before JSON escaping, including multiline keys and command output.
		const data = JSON.stringify({ version: 1, run }, (key, value: unknown) => {
			if (
				typeof value !== "string" ||
				!["error", "output", "preview", "target", "command", "diff", "name", "path"].includes(key)
			)
				return value;
			let result = redactDiagnostic(value);
			for (const secret of credentials) result = result.replaceAll(secret, "[redacted]");
			return result;
		});
		if (Buffer.byteLength(data) > byteLimit) throw new Error("Run exceeds history limit");
		const temporary = join(directory, `${randomUUID()}.tmp`);
		try {
			await writeFile(temporary, data, { flag: "wx", mode: 0o600 });
			await rename(temporary, join(directory, name));
		} finally {
			await rm(temporary, { force: true });
		}
	}

	/** A failed or malformed record cannot hide older entries or prevent opening a session. */
	private async *records(
		sessionId: string,
		branch: Set<string>,
		cursor?: string,
	): AsyncGenerator<HistoryRun | string> {
		try {
			const directory = await this.directory(sessionId, "read");
			const names = (await readdir(directory))
				.filter((name) => namePattern.test(name))
				.sort()
				.reverse();
			const offset =
				cursor === undefined ? 0 : names.findIndex((name) => namePattern.exec(name)?.[1] === cursor) + 1;
			if (cursor !== undefined && !offset) {
				yield "历史页已变化，请刷新。";
				return;
			}
			for (const name of names.slice(offset)) {
				try {
					const path = join(directory, name);
					const stat = await lstat(path);
					if (!stat.isFile() || stat.nlink !== 1 || stat.size > byteLimit) throw new Error("Unsafe history file");
					const raw: unknown = JSON.parse(await readFile(path, "utf8"));
					if (!object(raw) || raw.version !== 1 || !validRun(raw.run, sessionId, name))
						throw new Error("Invalid history");
					if (raw.run.leafId === null || branch.has(raw.run.leafId)) yield raw.run;
				} catch {
					yield unavailable;
				}
			}
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) yield unavailable;
		}
	}

	async page(sessionId: string, branch: Set<string>, cursor?: string): Promise<HistoryPage> {
		const page: HistoryPage = { runs: [] };
		for await (const item of this.records(sessionId, branch, cursor)) {
			if (typeof item === "string") page.warning = item;
			else if (page.runs.length < 10) page.runs.push(item);
			else {
				page.next = page.runs.at(-1)?.runId;
				break;
			}
		}
		return page;
	}

	async restore(sessionId: string, branch: Set<string>) {
		let delivery: DeliveryReport | undefined;
		let previousDelivery: DeliveryReport | undefined;
		let warning: string | undefined;
		for await (const item of this.records(sessionId, branch)) {
			if (typeof item === "string") warning = item;
			else if (!delivery) delivery = item.delivery;
			else if (item.delivery?.files.length) {
				previousDelivery = item.delivery;
				break;
			}
		}
		return { delivery, previousDelivery, warning };
	}
}

// Validate the versioned file at the trust boundary before returning any nested UI data.
function object(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function strings(value: unknown) {
	return Array.isArray(value) && value.every((s: unknown) => typeof s === "string");
}

function optionalText(value: unknown) {
	return value === undefined || typeof value === "string";
}

function metric(value: unknown) {
	return value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= 0);
}

function choice(value: unknown, options: string[]) {
	return typeof value === "string" && options.includes(value);
}

function validRun(run: unknown, session: string, filename: string): run is HistoryRun {
	return (
		object(run) &&
		run.sessionId === session &&
		typeof run.runId === "string" &&
		(run.leafId === null || typeof run.leafId === "string") &&
		typeof run.startedAt === "number" &&
		filename === `${run.startedAt}-${run.runId}.json` &&
		choice(run.kind, ["prompt", "controlled", "full", "compact", "checks"]) &&
		choice(run.status, ["succeeded", "failed", "cancelled", "interrupted"]) &&
		metric(run.durationMs) &&
		optionalText(run.error) &&
		Array.isArray(run.steps) &&
		run.steps.every(
			(step: unknown) =>
				object(step) &&
				choice(step.kind, ["assistant", "tool"]) &&
				typeof step.name === "string" &&
				choice(step.status, ["succeeded", "failed", "cancelled", "interrupted"]) &&
				optionalText(step.toolCallId) &&
				optionalText(step.error) &&
				metric(step.durationMs) &&
				metric(step.inputTokens) &&
				metric(step.outputTokens) &&
				(step.usageSource === undefined || choice(step.usageSource, ["assistant", "tool"])) &&
				(step.decision === undefined || choice(step.decision, ["approved", "denied", "cancelled", "expired"])),
		) &&
		(run.delivery === undefined || validReport(run.delivery, run.runId))
	);
}

function validReport(report: unknown, id: string) {
	const results = ["passed", "failed", "denied", "cancelled", "expired", "timeout"];
	return (
		object(report) &&
		report.runId === id &&
		choice(report.status, ["succeeded", "failed", "cancelled"]) &&
		strings(report.baseline) &&
		strings(report.notes) &&
		Array.isArray(report.files) &&
		report.files.every(
			(file: unknown) =>
				object(file) &&
				typeof file.path === "string" &&
				choice(file.source, ["tool", "unknown"]) &&
				strings(file.toolCallIds) &&
				typeof file.diff === "string" &&
				typeof file.preview === "string",
		) &&
		Array.isArray(report.actions) &&
		report.actions.every(
			(action: unknown) =>
				object(action) &&
				typeof action.toolCallId === "string" &&
				choice(action.kind, ["write", "edit", "command", "external"]) &&
				typeof action.target === "string" &&
				choice(action.status, results) &&
				typeof action.output === "string",
		) &&
		Array.isArray(report.checks) &&
		report.checks.every(
			(check: unknown) =>
				object(check) &&
				typeof check.command === "string" &&
				optionalText(check.toolCallId) &&
				choice(check.status, [...results, "not_run"]) &&
				typeof check.output === "string" &&
				(check.exitCode === undefined || Number.isInteger(check.exitCode)),
		)
	);
}
