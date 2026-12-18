// Validates and immutably stores small manually authored evaluation task sets.

import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { EvaluationTaskSet, EvaluationTaskSetSample, StoredEvaluationTaskSet } from "./types.ts";

const taskSetLimitBytes = 8 * 1024 * 1024;
const fieldLimitBytes = 8 * 1024;
const sampleLimit = 200;
const taskSetIdPattern = /^[a-f0-9]{64}$/;

/** Parses one unknown JSON or HTTP value as a manually authored task set. */
export function parseEvaluationTaskSet(value: unknown): EvaluationTaskSet {
	if (!isRecord(value) || !hasExactKeys(value, ["schemaVersion", "name", "samples"])) throw invalidTaskSet();
	if (value.schemaVersion !== 1 || typeof value.name !== "string" || !value.name || !Array.isArray(value.samples))
		throw invalidTaskSet();
	validateField(value.name);
	if (value.samples.length < 1) throw new Error("Evaluation task set must contain at least one sample");
	if (value.samples.length > sampleLimit) throw new Error("Evaluation task set exceeds the 200-sample limit");
	const samples: EvaluationTaskSetSample[] = [];
	const sampleIds = new Set<string>();
	for (const sample of value.samples) {
		if (!isRecord(sample) || !hasExactKeys(sample, ["sampleId", "input", "expectedOutput"]))
			throw new Error("Evaluation task set sample is invalid");
		if (
			typeof sample.sampleId !== "string" ||
			!sample.sampleId ||
			typeof sample.input !== "string" ||
			typeof sample.expectedOutput !== "string"
		)
			throw new Error("Evaluation task set sample is invalid");
		validateField(sample.sampleId);
		validateField(sample.input);
		validateField(sample.expectedOutput);
		if (sampleIds.has(sample.sampleId)) throw new Error("Evaluation task set sample IDs must be unique");
		sampleIds.add(sample.sampleId);
		samples.push({ sampleId: sample.sampleId, input: sample.input, expectedOutput: sample.expectedOutput });
	}
	const taskSet: EvaluationTaskSet = { schemaVersion: 1, name: value.name, samples };
	if (Buffer.byteLength(JSON.stringify(taskSet), "utf8") > taskSetLimitBytes)
		throw new Error("Evaluation task set exceeds the 8 MiB size limit");
	return taskSet;
}

/** Parses bounded UTF-8 JSON text before validating the task-set schema. */
export function parseEvaluationTaskSetJson(raw: string): EvaluationTaskSet {
	if (Buffer.byteLength(raw, "utf8") > taskSetLimitBytes)
		throw new Error("Evaluation task set exceeds the 8 MiB size limit");
	try {
		return parseEvaluationTaskSet(JSON.parse(raw) as unknown);
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("Evaluation task set")) throw error;
		throw invalidTaskSet();
	}
}

/** Stores validated task sets at immutable content-addressed paths. */
export class EvaluationTaskSetStore {
	private readonly directory: string;

	constructor(agentDir: string) {
		this.directory = join(agentDir, "platforms", "opik", "evaluations", "task-sets");
	}

	/** Creates or reuses a task set whose ID is derived from its validated content. */
	async create(input: unknown): Promise<StoredEvaluationTaskSet> {
		const taskSet = parseEvaluationTaskSet(input);
		const contentHash = hashTaskSet(taskSet);
		const record: StoredEvaluationTaskSet = { ...taskSet, taskSetId: contentHash, contentHash };
		const content = JSON.stringify(record);
		if (Buffer.byteLength(content, "utf8") > taskSetLimitBytes)
			throw new Error("Evaluation task set exceeds the 8 MiB size limit");
		await mkdir(this.directory, { recursive: true, mode: 0o700 });
		const path = this.path(contentHash);
		const temporary = `${path}.${randomUUID()}.tmp`;
		try {
			await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
			try {
				await link(temporary, path);
			} catch (error) {
				if (!isNodeError(error, "EEXIST")) throw new Error("Evaluation task set could not be stored");
				const existing = await this.read(contentHash);
				if (!existing || existing.contentHash !== contentHash)
					throw new Error("Evaluation task set conflicts with immutable stored content");
				return existing;
			}
			return record;
		} finally {
			await rm(temporary, { force: true }).catch(() => undefined);
		}
	}

	/** Reads and verifies one immutable locally stored task set. */
	async read(taskSetId: string): Promise<StoredEvaluationTaskSet | null> {
		if (!taskSetIdPattern.test(taskSetId)) throw new Error("Evaluation task set ID is invalid");
		const path = this.path(taskSetId);
		try {
			const metadata = await lstat(path);
			if (!metadata.isFile() || metadata.size > taskSetLimitBytes) throw new Error("invalid");
			const raw = await readFile(path, "utf8");
			if (Buffer.byteLength(raw, "utf8") > taskSetLimitBytes) throw new Error("invalid");
			const value: unknown = JSON.parse(raw);
			return parseStoredTaskSet(value, taskSetId);
		} catch (error) {
			if (isNodeError(error, "ENOENT")) return null;
			if (error instanceof Error && error.message === "Evaluation task set is invalid or corrupted") throw error;
			throw new Error("Evaluation task set is invalid or corrupted");
		}
	}

	private path(taskSetId: string): string {
		return join(this.directory, `${taskSetId}.json`);
	}
}

function parseStoredTaskSet(value: unknown, expectedId: string): StoredEvaluationTaskSet {
	if (!isRecord(value) || !hasExactKeys(value, ["schemaVersion", "name", "samples", "taskSetId", "contentHash"]))
		throw new Error("Evaluation task set is invalid or corrupted");
	const taskSet = parseEvaluationTaskSet({
		schemaVersion: value.schemaVersion,
		name: value.name,
		samples: value.samples,
	});
	if (value.taskSetId !== expectedId || value.contentHash !== expectedId || hashTaskSet(taskSet) !== expectedId)
		throw new Error("Evaluation task set is invalid or corrupted");
	return { ...taskSet, taskSetId: expectedId, contentHash: expectedId };
}

function validateField(value: string): void {
	if (Buffer.byteLength(value, "utf8") > fieldLimitBytes)
		throw new Error("Evaluation task set field exceeds the 8 KiB size limit");
}

function hashTaskSet(taskSet: EvaluationTaskSet): string {
	return createHash("sha256")
		.update(JSON.stringify(["personal-agent:opik:evaluation-task-set", 1, taskSet]), "utf8")
		.digest("hex");
}

function hasExactKeys(value: Record<string, unknown>, allowed: string[]): boolean {
	return Object.keys(value).length === allowed.length && allowed.every((key) => Object.hasOwn(value, key));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalidTaskSet(): Error {
	return new Error("Evaluation task set is invalid");
}

function isNodeError(error: unknown, code: string): boolean {
	// Node filesystem errors cross the local file trust boundary here.
	return error instanceof Error && "code" in error && error.code === code;
}
