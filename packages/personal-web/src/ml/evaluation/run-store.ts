// Persists immutable local evaluation runs under caller-selected UUIDs.

import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MlEvaluationResult } from "./types.ts";

const runIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha256Pattern = /^[a-f0-9]{64}$/;
const maxRecordBytes = 2 * 1024 * 1024;
const maxResultBytes = 1024 * 1024;
const maxRows = 2000;
const maxClasses = 100;
const maxClassScalars = 100;
const runDirectoryParts = ["ml", "evaluation", "runs"] as const;
const storageMessage = "ML evaluation storage operation failed";
const conflictMessage = "ML evaluation request conflicts with existing run";

/** One immutable local run and its complete fixed-version metric result. */
export interface MlEvaluationRunRecord {
	schemaVersion: 1;
	runId: string;
	createdAt: string;
	predictionFileSha256: string;
	result: MlEvaluationResult;
	contentHash: string;
}

/** Carries a safe status for local evaluation run requests and storage. */
export class MlEvaluationRunError extends Error {
	readonly status: 400 | 404 | 409 | 413 | 500 | 503;

	constructor(status: 400 | 404 | 409 | 413 | 500 | 503, message: string) {
		super(message);
		this.name = "MlEvaluationRunError";
		this.status = status;
	}
}

/** Stores, restores, and atomically publishes immutable local evaluation runs. */
export class MlEvaluationRunStore {
	private readonly agentDir: string;
	private readonly directory: string;

	constructor(agentDir: string) {
		this.agentDir = agentDir;
		this.directory = join(agentDir, "ml", "evaluation", "runs");
	}

	/** Read and fully validate one stored run, returning null when its ID is missing. */
	async read(runId: string): Promise<MlEvaluationRunRecord | null> {
		if (!runIdPattern.test(runId)) throw invalidRunId();
		if (!(await this.directoryExists())) return null;
		const path = this.path(runId);
		try {
			const metadata = await lstat(path);
			if (!metadata.isFile() || metadata.size > maxRecordBytes) throw storageError();
			const bytes = await readFile(path);
			if (bytes.byteLength > maxRecordBytes) throw storageError();
			const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
			const value: unknown = JSON.parse(content);
			const record = parseRecord(value, runId);
			if (!record) throw storageError();
			return record;
		} catch (error) {
			if (error instanceof MlEvaluationRunError) throw error;
			if (hasErrorCode(error, "ENOENT")) return null;
			throw storageError();
		}
	}

	/** Publish a run once, or return the matching winner for a retry with the same ID. */
	async createOrRead(
		runId: string,
		predictionFileSha256: string,
		result: MlEvaluationResult,
	): Promise<{ kind: "created" | "existing"; record: MlEvaluationRunRecord }> {
		if (!runIdPattern.test(runId)) throw invalidRunId();
		if (!sha256Pattern.test(predictionFileSha256))
			throw new MlEvaluationRunError(400, "Invalid ML evaluation run input");

		const canonicalResult = projectResult(result);
		const resultContent = JSON.stringify(canonicalResult);
		if (Buffer.byteLength(resultContent, "utf8") > maxResultBytes)
			throw new MlEvaluationRunError(413, "ML evaluation storage limit exceeded");
		const payload = {
			schemaVersion: 1 as const,
			runId,
			createdAt: new Date().toISOString(),
			predictionFileSha256,
			result: canonicalResult,
		};
		const record: MlEvaluationRunRecord = {
			...payload,
			contentHash: contentHash(payload),
		};
		const content = JSON.stringify(record);
		if (Buffer.byteLength(content, "utf8") > maxRecordBytes)
			throw new MlEvaluationRunError(413, "ML evaluation storage limit exceeded");

		const path = this.path(runId);
		const temporary = `${path}.${randomUUID()}.tmp`;
		try {
			await mkdir(this.directory, { recursive: true, mode: 0o700 });
			await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
			try {
				await link(temporary, path);
			} catch (error) {
				if (!hasErrorCode(error, "EEXIST")) throw error;
				const existing = await this.read(runId);
				if (!existing) throw storageError();
				assertSameBinding(record, existing);
				return { kind: "existing", record: existing };
			}

			const published = await this.read(runId);
			if (!published || published.contentHash !== record.contentHash) throw storageError();
			return { kind: "created", record: published };
		} catch (error) {
			if (error instanceof MlEvaluationRunError) throw error;
			throw storageError();
		} finally {
			await rm(temporary, { force: true }).catch(() => undefined);
		}
	}

	private path(runId: string): string {
		return join(this.directory, `${runId}.json`);
	}

	private async directoryExists(): Promise<boolean> {
		let path = this.agentDir;
		if (!(await this.isDirectory(path))) return false;
		for (const part of runDirectoryParts) {
			path = join(path, part);
			if (!(await this.isDirectory(path))) return false;
		}
		return true;
	}

	private async isDirectory(path: string): Promise<boolean> {
		try {
			if (!(await stat(path)).isDirectory()) throw storageError();
			return true;
		} catch (error) {
			if (error instanceof MlEvaluationRunError) throw error;
			if (hasErrorCode(error, "ENOENT")) return false;
			throw storageError();
		}
	}
}

function projectResult(result: MlEvaluationResult): MlEvaluationResult {
	return {
		metricVersion: result.metricVersion,
		datasetId: result.datasetId,
		annotationVersionId: result.annotationVersionId,
		predictionSha256: result.predictionSha256,
		classOrderSha256: result.classOrderSha256,
		classes: [...result.classes],
		testCount: result.testCount,
		predictionCoverage: result.predictionCoverage,
		goldCoverage: result.goldCoverage,
		confusionMatrix: result.confusionMatrix.map((row) => [...row]),
		accuracy: result.accuracy,
		perClassF1: result.perClassF1.map((entry) => ({ label: entry.label, f1: entry.f1 })),
		macroF1: result.macroF1,
		rows: result.rows.map((row) => ({
			sample_id: row.sample_id,
			gold_label: row.gold_label,
			predicted_label: row.predicted_label,
			correct: row.correct,
		})),
		provenance: result.provenance.kind === "synthetic" ? { kind: "synthetic" } : { kind: "unknown" },
	};
}

function parseRecord(value: unknown, requestedRunId: string): MlEvaluationRunRecord | null {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, ["schemaVersion", "runId", "createdAt", "predictionFileSha256", "result", "contentHash"]) ||
		value.schemaVersion !== 1 ||
		value.runId !== requestedRunId ||
		typeof value.createdAt !== "string" ||
		!isIsoTimestamp(value.createdAt) ||
		typeof value.predictionFileSha256 !== "string" ||
		!sha256Pattern.test(value.predictionFileSha256) ||
		typeof value.contentHash !== "string" ||
		!sha256Pattern.test(value.contentHash)
	)
		return null;
	const result = parseResult(value.result);
	if (!result || Buffer.byteLength(JSON.stringify(result), "utf8") > maxResultBytes) return null;
	const payload = {
		schemaVersion: 1 as const,
		runId: requestedRunId,
		createdAt: value.createdAt,
		predictionFileSha256: value.predictionFileSha256,
		result,
	};
	if (contentHash(payload) !== value.contentHash) return null;
	return { ...payload, contentHash: value.contentHash };
}

function parseResult(value: unknown): MlEvaluationResult | null {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, [
			"metricVersion",
			"datasetId",
			"annotationVersionId",
			"predictionSha256",
			"classOrderSha256",
			"classes",
			"testCount",
			"predictionCoverage",
			"goldCoverage",
			"confusionMatrix",
			"accuracy",
			"perClassF1",
			"macroF1",
			"rows",
			"provenance",
		]) ||
		value.metricVersion !== 1 ||
		typeof value.datasetId !== "string" ||
		!sha256Pattern.test(value.datasetId) ||
		typeof value.annotationVersionId !== "string" ||
		!sha256Pattern.test(value.annotationVersionId) ||
		typeof value.predictionSha256 !== "string" ||
		!sha256Pattern.test(value.predictionSha256) ||
		typeof value.classOrderSha256 !== "string" ||
		!sha256Pattern.test(value.classOrderSha256) ||
		!isCount(value.testCount) ||
		value.testCount < 1 ||
		value.testCount > maxRows ||
		value.predictionCoverage !== 1 ||
		value.goldCoverage !== 1 ||
		typeof value.accuracy !== "number" ||
		!Number.isFinite(value.accuracy) ||
		value.accuracy < 0 ||
		value.accuracy > 1 ||
		typeof value.macroF1 !== "number" ||
		!Number.isFinite(value.macroF1) ||
		value.macroF1 < 0 ||
		value.macroF1 > 1 ||
		!isUnknownArray(value.classes) ||
		value.classes.length < 1 ||
		value.classes.length > maxClasses ||
		!isUnknownArray(value.confusionMatrix) ||
		!isUnknownArray(value.perClassF1) ||
		!isUnknownArray(value.rows) ||
		!isRecord(value.provenance) ||
		!hasExactKeys(value.provenance, ["kind"])
	)
		return null;

	const classes: string[] = [];
	const classIndexes = new Map<string, number>();
	for (const candidate of value.classes) {
		if (
			typeof candidate !== "string" ||
			candidate.length === 0 ||
			candidate !== candidate.trim() ||
			!hasOnlyUnicodeScalars(candidate) ||
			unicodeScalarCount(candidate) > maxClassScalars ||
			classIndexes.has(candidate)
		)
			return null;
		classIndexes.set(candidate, classes.length);
		classes.push(candidate);
	}

	let provenance: MlEvaluationResult["provenance"];
	switch (value.provenance.kind) {
		case "synthetic":
			provenance = { kind: "synthetic" };
			break;
		case "unknown":
			provenance = { kind: "unknown" };
			break;
		default:
			return null;
	}

	const confusionMatrix: number[][] = [];
	if (value.confusionMatrix.length !== classes.length) return null;
	for (const candidate of value.confusionMatrix) {
		if (!isUnknownArray(candidate) || candidate.length !== classes.length) return null;
		const row: number[] = [];
		for (const cell of candidate) {
			if (!isCount(cell) || cell < 0) return null;
			row.push(cell);
		}
		confusionMatrix.push(row);
	}

	if (value.perClassF1.length !== classes.length) return null;
	const perClassF1: MlEvaluationResult["perClassF1"] = [];
	for (let index = 0; index < value.perClassF1.length; index++) {
		const candidate = value.perClassF1[index];
		const label = classes[index];
		if (
			!isRecord(candidate) ||
			!hasExactKeys(candidate, ["label", "f1"]) ||
			candidate.label !== label ||
			typeof candidate.f1 !== "number" ||
			!Number.isFinite(candidate.f1) ||
			candidate.f1 < 0 ||
			candidate.f1 > 1
		)
			return null;
		perClassF1.push({ label, f1: candidate.f1 });
	}

	if (value.rows.length !== value.testCount) return null;
	const rows: MlEvaluationResult["rows"] = [];
	const seenSampleIds = new Set<string>();
	for (const candidate of value.rows) {
		if (
			!isRecord(candidate) ||
			!hasExactKeys(candidate, ["sample_id", "gold_label", "predicted_label", "correct"]) ||
			typeof candidate.sample_id !== "string" ||
			candidate.sample_id.length === 0 ||
			!hasOnlyUnicodeScalars(candidate.sample_id) ||
			seenSampleIds.has(candidate.sample_id) ||
			typeof candidate.gold_label !== "string" ||
			!classIndexes.has(candidate.gold_label) ||
			typeof candidate.predicted_label !== "string" ||
			!classIndexes.has(candidate.predicted_label) ||
			typeof candidate.correct !== "boolean" ||
			candidate.correct !== (candidate.gold_label === candidate.predicted_label)
		)
			return null;
		seenSampleIds.add(candidate.sample_id);
		rows.push({
			sample_id: candidate.sample_id,
			gold_label: candidate.gold_label,
			predicted_label: candidate.predicted_label,
			correct: candidate.correct,
		});
	}

	const result: MlEvaluationResult = {
		metricVersion: 1,
		datasetId: value.datasetId,
		annotationVersionId: value.annotationVersionId,
		predictionSha256: value.predictionSha256,
		classOrderSha256: value.classOrderSha256,
		classes,
		testCount: value.testCount,
		predictionCoverage: 1,
		goldCoverage: 1,
		confusionMatrix,
		accuracy: value.accuracy,
		perClassF1,
		macroF1: value.macroF1,
		rows,
		provenance,
	};
	if (!matchesComputedMetrics(result)) return null;
	return result;
}

function matchesComputedMetrics(result: MlEvaluationResult): boolean {
	const indexes = new Map(result.classes.map((label, index) => [label, index]));
	const matrix = Array.from({ length: result.classes.length }, () => Array<number>(result.classes.length).fill(0));
	let correctCount = 0;
	const normalizedPredictions: { sample_id: string; split: "test"; predicted_label: string }[] = [];
	for (const row of result.rows) {
		const goldIndex = indexes.get(row.gold_label);
		const predictedIndex = indexes.get(row.predicted_label);
		if (goldIndex === undefined || predictedIndex === undefined) return false;
		const matrixRow = matrix[goldIndex];
		if (!matrixRow) return false;
		matrixRow[predictedIndex] = (matrixRow[predictedIndex] ?? 0) + 1;
		if (row.correct) correctCount++;
		normalizedPredictions.push({ sample_id: row.sample_id, split: "test", predicted_label: row.predicted_label });
	}
	for (let rowIndex = 0; rowIndex < matrix.length; rowIndex++) {
		const actualRow = matrix[rowIndex];
		const storedRow = result.confusionMatrix[rowIndex];
		if (!actualRow || !storedRow || actualRow.length !== storedRow.length) return false;
		for (let columnIndex = 0; columnIndex < actualRow.length; columnIndex++)
			if (actualRow[columnIndex] !== storedRow[columnIndex]) return false;
	}
	const perClassF1: number[] = [];
	for (let classIndex = 0; classIndex < result.classes.length; classIndex++) {
		const truePositives = matrix[classIndex]?.[classIndex] ?? 0;
		let falsePositives = 0;
		let falseNegatives = 0;
		for (let index = 0; index < result.classes.length; index++) {
			if (index !== classIndex) {
				falsePositives += matrix[index]?.[classIndex] ?? 0;
				falseNegatives += matrix[classIndex]?.[index] ?? 0;
			}
		}
		const denominator = 2 * truePositives + falsePositives + falseNegatives;
		perClassF1.push(denominator === 0 ? 0 : (2 * truePositives) / denominator);
	}
	const normalizedJson = JSON.stringify(normalizedPredictions);
	const classesJson = JSON.stringify(result.classes);
	return (
		result.testCount === result.rows.length &&
		result.accuracy === correctCount / result.testCount &&
		perClassF1.every((score, index) => score === result.perClassF1[index]?.f1) &&
		result.macroF1 === perClassF1.reduce((sum, score) => sum + score, 0) / result.classes.length &&
		createHash("sha256").update(normalizedJson, "utf8").digest("hex") === result.predictionSha256 &&
		createHash("sha256").update(classesJson, "utf8").digest("hex") === result.classOrderSha256
	);
}

function assertSameBinding(candidate: MlEvaluationRunRecord, existing: MlEvaluationRunRecord): void {
	if (
		candidate.predictionFileSha256 !== existing.predictionFileSha256 ||
		candidate.result.datasetId !== existing.result.datasetId ||
		candidate.result.annotationVersionId !== existing.result.annotationVersionId ||
		candidate.result.classOrderSha256 !== existing.result.classOrderSha256 ||
		candidate.result.provenance.kind !== existing.result.provenance.kind
	)
		throw new MlEvaluationRunError(409, conflictMessage);
}

function contentHash(payload: {
	schemaVersion: 1;
	runId: string;
	createdAt: string;
	predictionFileSha256: string;
	result: MlEvaluationResult;
}): string {
	const content = JSON.stringify(["personal-agent:ml-evaluation-run", 1, payload]);
	return createHash("sha256").update(content, "utf8").digest("hex");
}

function hasOnlyUnicodeScalars(value: string): boolean {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = value.charCodeAt(index + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
			index++;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			return false;
		}
	}
	return true;
}

function unicodeScalarCount(value: string): number {
	let count = 0;
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code >= 0xd800 && code <= 0xdbff) index++;
		count++;
	}
	return count;
}

function isIsoTimestamp(value: string): boolean {
	const timestamp = new Date(value);
	return Number.isFinite(timestamp.valueOf()) && timestamp.toISOString() === value;
}

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value);
}

function isUnknownArray(value: unknown): value is unknown[] {
	return Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
	const keys = Object.keys(value);
	return keys.length === expected.length && keys.every((key) => expected.includes(key));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasErrorCode(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}

function invalidRunId(): MlEvaluationRunError {
	return new MlEvaluationRunError(400, "Invalid ML evaluation run ID");
}

function storageError(): MlEvaluationRunError {
	return new MlEvaluationRunError(500, storageMessage);
}
