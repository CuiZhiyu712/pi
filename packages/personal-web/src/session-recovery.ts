// Persists workspace recovery intent without duplicating native session transcripts.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { redactDiagnostic } from "./errors.ts";
import type { RunState } from "./shared.ts";

export interface RecoveryRecord {
	version: 2;
	workspace: string;
	sessionId: string;
	leafId: string | null;
	entryCount: number;
	run: RunState;
}

export class SessionRecovery {
	readonly path: string;
	private cwd: string;
	constructor(agentDir: string, cwd: string) {
		this.cwd = cwd;
		this.path = join(agentDir, "workbench", `${createHash("sha256").update(cwd).digest("hex")}.json`);
	}
	async read(): Promise<{ record: RecoveryRecord | null; warning: string | null }> {
		try {
			const raw = await readFile(this.path, "utf8");
			// The sidecar is a file trust boundary; reject malformed or foreign metadata.
			const value: unknown = JSON.parse(raw);
			if (!validRecord(value, this.cwd)) throw new Error("Invalid recovery record");
			let run: RunState;
			switch (value.run.kind) {
				case "idle":
					run = { kind: "idle" };
					break;
				case "preparing":
				case "running":
				case "cancelling":
					run = { kind: value.run.kind, id: value.run.id };
					break;
				default:
					run = {
						kind: value.run.kind,
						id: value.run.id,
						...(value.run.error ? { error: redactDiagnostic(value.run.error) } : {}),
					};
			}
			return {
				record: {
					version: 2,
					workspace: value.workspace,
					sessionId: value.sessionId,
					leafId: value.leafId,
					entryCount: value.entryCount,
					run,
				},
				warning: null,
			};
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT")
				return { record: null, warning: null };
			return { record: null, warning: "Recovery record could not be read. Original sessions remain available." };
		}
	}
	async write(record: RecoveryRecord): Promise<void> {
		await mkdir(dirname(this.path), { recursive: true });
		const temporary = `${this.path}.${randomUUID()}.tmp`;
		try {
			await writeFile(temporary, JSON.stringify(record), { flag: "wx", mode: 0o600 });
			await rename(temporary, this.path);
		} finally {
			await rm(temporary, { force: true });
		}
	}
}

function validRecord(value: unknown, cwd: string): value is RecoveryRecord {
	if (!value || typeof value !== "object") return false;
	// Stored wire format is versioned; property checks validate untrusted file input.
	if (
		!("version" in value) ||
		value.version !== 2 ||
		!("workspace" in value) ||
		value.workspace !== cwd ||
		!("sessionId" in value) ||
		typeof value.sessionId !== "string" ||
		!value.sessionId ||
		!("leafId" in value) ||
		(value.leafId !== null && typeof value.leafId !== "string") ||
		!("entryCount" in value) ||
		typeof value.entryCount !== "number" ||
		!Number.isSafeInteger(value.entryCount) ||
		value.entryCount < 0 ||
		!("run" in value)
	)
		return false;
	const run = value.run;
	if (!run || typeof run !== "object" || !("kind" in run)) return false;
	if (run.kind === "idle") return true;
	if (
		typeof run.kind !== "string" ||
		!["preparing", "running", "cancelling", "succeeded", "failed", "cancelled", "interrupted"].includes(run.kind) ||
		!("id" in run) ||
		typeof run.id !== "string" ||
		!run.id
	)
		return false;
	return !("error" in run) || typeof run.error === "string";
}
