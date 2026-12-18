// Validates, content-addresses, and atomically persists small local text datasets.

import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "csv-parse/sync";
import {
	MlDataError,
	type MlDataset,
	type MlDatasetFormat,
	type MlDatasetManifest,
	type MlDatasetSource,
	type MlDatasetSplitCounts,
	type MlDatasetSummary,
	type MlSample,
} from "./types.ts";

const schemaVersion = 1;
const maxInputBytes = 1024 * 1024;
const maxStoredBytes = 8 * 1024 * 1024;
const maxSamples = 2000;
const maxNameLength = 200;
const maxClasses = 100;
const maxClassLength = 100;
const idPattern = /^[a-f0-9]{64}$/;
const storedDatasetError = "Stored dataset is invalid";

interface NormalizedInput {
	name: string;
	format: MlDatasetFormat;
	content: string;
	bytes: number;
	samples: MlSample[];
	classes: string[];
}

/** Persists validated datasets under content-derived IDs in the local profile. */
export class DatasetStore {
	private readonly directory: string;
	private readonly pending = new Map<string, Promise<MlDataset>>();

	constructor(agentDir: string) {
		this.directory = join(agentDir, "ml", "datasets");
	}

	/** Validate and persist a CSV or JSON dataset, reusing the first manifest for matching content. */
	async create(input: unknown): Promise<MlDataset> {
		const normalized = normalizeInput(input);
		const id = contentId(normalized.classes, normalized.samples);
		const pending = this.pending.get(id);
		if (pending) return pending;
		const operation = this.createOnce(id, normalized).finally(() => this.pending.delete(id));
		this.pending.set(id, operation);
		return operation;
	}

	/** List saved manifests while excluding incomplete temporary files. */
	async list(): Promise<MlDatasetSummary[]> {
		let files: string[];
		try {
			files = await readdir(this.directory);
		} catch (error) {
			if (hasErrorCode(error, "ENOENT")) return [];
			throw new MlDataError(500, "Datasets could not be read");
		}
		const ids = files.filter((file) => idPattern.test(file.slice(0, -5)) && file.endsWith(".json"));
		const datasets = await Promise.all(ids.map((id) => this.read(id.slice(0, -5))));
		return datasets
			.map((dataset) => dataset.manifest)
			.sort((left, right) => right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id));
	}

	/** Read one saved dataset and verify its frozen file schema and content address. */
	async read(id: string): Promise<MlDataset> {
		if (!idPattern.test(id)) throw new MlDataError(404, "Unknown dataset");
		const path = join(this.directory, `${id}.json`);
		try {
			const info = await lstat(path);
			if (!info.isFile() || info.size > maxStoredBytes) throw new MlDataError(500, storedDatasetError);
			const raw = await readFile(path);
			const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
			if (!isStoredDataset(value, id)) throw new MlDataError(500, storedDatasetError);
			return value;
		} catch (error) {
			if (error instanceof MlDataError) throw error;
			if (hasErrorCode(error, "ENOENT")) throw new MlDataError(404, "Unknown dataset");
			throw new MlDataError(500, storedDatasetError);
		}
	}

	private async createOnce(id: string, input: NormalizedInput): Promise<MlDataset> {
		try {
			return await this.read(id);
		} catch (error) {
			if (!(error instanceof MlDataError) || error.status !== 404) throw error;
		}
		const dataset: MlDataset = {
			manifest: {
				schemaVersion,
				id,
				name: input.name,
				source: {
					format: input.format,
					sha256: createHash("sha256").update(input.content, "utf8").digest("hex"),
					bytes: input.bytes,
				},
				createdAt: new Date().toISOString(),
				sampleCount: input.samples.length,
				classes: input.classes,
				splitCounts: countSplits(input.samples),
			},
			samples: input.samples,
		};
		const path = join(this.directory, `${id}.json`);
		const temporary = `${path}.${randomUUID()}.tmp`;
		try {
			await mkdir(this.directory, { recursive: true, mode: 0o700 });
			await writeFile(temporary, JSON.stringify(dataset), { flag: "wx", mode: 0o600 });
			try {
				// Linking a completed same-directory temp file creates the ID without replacing another importer.
				await link(temporary, path);
			} catch (error) {
				if (hasErrorCode(error, "EEXIST")) return await this.read(id);
				throw error;
			}
			return dataset;
		} catch {
			throw new MlDataError(500, "Dataset could not be stored");
		} finally {
			await rm(temporary, { force: true }).catch(() => undefined);
		}
	}
}

function normalizeInput(value: unknown): NormalizedInput {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, ["name", "format", "content", "classes"], ["name", "format", "content"])
	)
		throw new MlDataError(400, "Invalid dataset input");
	if (
		typeof value.name !== "string" ||
		typeof value.content !== "string" ||
		(value.format !== "csv" && value.format !== "json")
	)
		throw new MlDataError(400, "Invalid dataset input");
	const name = value.name.trim();
	if (!name || !hasOnlyUnicodeScalars(name) || [...name].length > maxNameLength)
		throw new MlDataError(400, "Invalid dataset name");
	if (!hasOnlyUnicodeScalars(value.content)) throw new MlDataError(400, "Dataset content must be valid UTF-8 text");
	const bytes = Buffer.byteLength(value.content, "utf8");
	if (bytes > maxInputBytes) throw new MlDataError(413, "Dataset exceeds the 1 MiB limit");
	const samples = value.format === "csv" ? parseCsv(value.content) : parseJson(value.content);
	if (samples.length < 1) throw new MlDataError(400, "Dataset must contain at least one sample");
	if (samples.length > maxSamples) throw new MlDataError(413, "Dataset exceeds the 2,000 sample limit");
	if (new Set(samples.map((sample) => sample.sample_id)).size !== samples.length)
		throw new MlDataError(400, "Sample identifiers must be unique");
	const classes = normalizeClasses(value.classes, samples);
	return { name, format: value.format, content: value.content, bytes, samples, classes };
}

function parseCsv(content: string): MlSample[] {
	let rows: string[][];
	try {
		rows = parse(content, {
			bom: true,
			skip_empty_lines: true,
			max_record_size: maxInputBytes,
			relax_column_count: false,
		});
	} catch {
		throw new MlDataError(400, "Invalid CSV dataset");
	}
	if (!rows.length) return [];
	if (rows.length - 1 > maxSamples) throw new MlDataError(413, "Dataset exceeds the 2,000 sample limit");
	const headers = rows[0];
	const allowed = ["sample_id", "text", "label", "split"];
	if (
		new Set(headers).size !== headers.length ||
		headers.some((header) => !allowed.includes(header)) ||
		!headers.includes("sample_id") ||
		!headers.includes("text")
	)
		throw new MlDataError(400, "Invalid CSV columns");
	const sampleIdIndex = headers.indexOf("sample_id");
	const textIndex = headers.indexOf("text");
	const labelIndex = headers.indexOf("label");
	const splitIndex = headers.indexOf("split");
	return rows.slice(1).map((row) => {
		const label = labelIndex < 0 ? undefined : row[labelIndex];
		const split = splitIndex < 0 ? undefined : row[splitIndex];
		return normalizeSample(
			{
				sample_id: row[sampleIdIndex],
				text: row[textIndex],
				...(label === undefined || !label.trim() ? {} : { label }),
				...(split === undefined || !split.trim() ? {} : { split }),
			},
			"csv",
		);
	});
}

function parseJson(content: string): MlSample[] {
	let value: unknown;
	try {
		value = JSON.parse(content);
	} catch {
		throw new MlDataError(400, "Invalid JSON dataset");
	}
	if (!Array.isArray(value)) throw new MlDataError(400, "JSON dataset must be an array");
	if (value.length > maxSamples) throw new MlDataError(413, "Dataset exceeds the 2,000 sample limit");
	return value.map((sample: unknown) => normalizeSample(sample, "json"));
}

function normalizeSample(value: unknown, format: MlDatasetFormat): MlSample {
	if (!isRecord(value) || !hasExactKeys(value, ["sample_id", "text", "label", "split"], ["sample_id", "text"]))
		throw new MlDataError(400, "Invalid dataset sample");
	if (typeof value.sample_id !== "string" || typeof value.text !== "string")
		throw new MlDataError(400, "Sample identifier and text must be strings");
	if (!hasOnlyUnicodeScalars(value.sample_id) || !hasOnlyUnicodeScalars(value.text))
		throw new MlDataError(400, "Dataset text must be valid UTF-8");
	const sampleId = value.sample_id.trim();
	if (!sampleId || !value.text.trim()) throw new MlDataError(400, "Sample identifier and text cannot be empty");
	const sample: MlSample = { sample_id: sampleId, text: value.text };
	if (value.label !== undefined) {
		if (typeof value.label !== "string" || !hasOnlyUnicodeScalars(value.label))
			throw new MlDataError(400, "Sample label must be a string");
		const label = value.label.trim();
		if (label) sample.label = label;
	}
	if (value.split !== undefined) {
		if (typeof value.split !== "string" || !hasOnlyUnicodeScalars(value.split))
			throw new MlDataError(400, "Sample split must be a string");
		if (format === "csv" && !value.split.trim()) return sample;
		if (value.split !== "train" && value.split !== "validation" && value.split !== "test")
			throw new MlDataError(400, "Sample split must be train, validation, or test");
		sample.split = value.split;
	}
	return sample;
}

function normalizeClasses(value: unknown, samples: MlSample[]): string[] {
	let classes: string[];
	if (value === undefined) {
		classes = [];
		for (const sample of samples) {
			if (sample.label !== undefined && !classes.includes(sample.label)) classes.push(sample.label);
		}
	} else {
		if (!Array.isArray(value)) throw new MlDataError(400, "Dataset classes must be an array");
		classes = value.map((item: unknown) => {
			if (typeof item !== "string" || !hasOnlyUnicodeScalars(item))
				throw new MlDataError(400, "Dataset classes must be strings");
			return item.trim();
		});
	}
	if (classes.length > maxClasses || classes.some((item) => !item || [...item].length > maxClassLength))
		throw new MlDataError(400, "Dataset classes are empty or exceed the limit");
	if (new Set(classes).size !== classes.length) throw new MlDataError(400, "Dataset classes must be unique");
	const classSet = new Set(classes);
	if (samples.some((sample) => sample.label !== undefined && !classSet.has(sample.label)))
		throw new MlDataError(400, "Dataset classes must include every sample label");
	return classes;
}

function countSplits(samples: MlSample[]): MlDatasetSplitCounts {
	const counts: MlDatasetSplitCounts = { train: 0, validation: 0, test: 0, unassigned: 0 };
	for (const sample of samples) counts[sample.split ?? "unassigned"]++;
	return counts;
}

function contentId(classes: string[], samples: MlSample[]): string {
	return createHash("sha256").update(JSON.stringify({ schemaVersion, classes, samples })).digest("hex");
}

function isStoredDataset(value: unknown, id: string): value is MlDataset {
	if (!isRecord(value) || !hasExactKeys(value, ["manifest", "samples"], ["manifest", "samples"])) return false;
	if (!isStoredManifest(value.manifest, id) || !isStoredSamples(value.samples)) return false;
	const { manifest, samples } = value;
	if (manifest.sampleCount !== samples.length) return false;
	if (new Set(samples.map((sample) => sample.sample_id)).size !== samples.length) return false;
	if (samples.some((sample) => sample.label !== undefined && !manifest.classes.includes(sample.label))) return false;
	if (!sameSplitCounts(manifest.splitCounts, countSplits(samples))) return false;
	return contentId(manifest.classes, samples) === id;
}

function isStoredManifest(value: unknown, id: string): value is MlDatasetManifest {
	if (
		!isRecord(value) ||
		!hasExactKeys(
			value,
			["schemaVersion", "id", "name", "source", "createdAt", "sampleCount", "classes", "splitCounts"],
			["schemaVersion", "id", "name", "source", "createdAt", "sampleCount", "classes", "splitCounts"],
		)
	)
		return false;
	if (
		value.schemaVersion !== schemaVersion ||
		value.id !== id ||
		typeof value.name !== "string" ||
		!value.name ||
		!hasOnlyUnicodeScalars(value.name) ||
		[...value.name].length > maxNameLength ||
		typeof value.createdAt !== "string" ||
		!isIsoTimestamp(value.createdAt) ||
		!isSafeInteger(value.sampleCount) ||
		value.sampleCount < 1 ||
		value.sampleCount > maxSamples ||
		!validClasses(value.classes) ||
		!isStoredSource(value.source) ||
		!isValidSplitCounts(value.splitCounts)
	)
		return false;
	return true;
}

function isStoredSource(value: unknown): value is MlDatasetSource {
	return (
		isRecord(value) &&
		hasExactKeys(value, ["format", "sha256", "bytes"], ["format", "sha256", "bytes"]) &&
		(value.format === "csv" || value.format === "json") &&
		typeof value.sha256 === "string" &&
		idPattern.test(value.sha256) &&
		isSafeInteger(value.bytes) &&
		value.bytes >= 1 &&
		value.bytes <= maxInputBytes
	);
}

function isStoredSamples(value: unknown): value is MlSample[] {
	return Array.isArray(value) && value.every((sample: unknown) => isStoredSample(sample));
}

function isStoredSample(value: unknown): value is MlSample {
	if (!isRecord(value) || !hasExactKeys(value, ["sample_id", "text", "label", "split"], ["sample_id", "text"]))
		return false;
	if (
		typeof value.sample_id !== "string" ||
		!value.sample_id ||
		value.sample_id !== value.sample_id.trim() ||
		!hasOnlyUnicodeScalars(value.sample_id) ||
		typeof value.text !== "string" ||
		!value.text.trim() ||
		!hasOnlyUnicodeScalars(value.text)
	)
		return false;
	if (
		value.label !== undefined &&
		(typeof value.label !== "string" || !value.label || value.label !== value.label.trim())
	)
		return false;
	return (
		value.split === undefined || value.split === "train" || value.split === "validation" || value.split === "test"
	);
}

function validClasses(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		value.length <= maxClasses &&
		value.every(
			(item: unknown) =>
				typeof item === "string" &&
				!!item &&
				item === item.trim() &&
				hasOnlyUnicodeScalars(item) &&
				[...item].length <= maxClassLength,
		) &&
		new Set(value).size === value.length
	);
}

function isValidSplitCounts(value: unknown): value is MlDatasetSplitCounts {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, ["train", "validation", "test", "unassigned"], ["train", "validation", "test", "unassigned"])
	)
		return false;
	return [value.train, value.validation, value.test, value.unassigned].every(
		(count) => isSafeInteger(count) && count >= 0,
	);
}

function isSafeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value);
}

function sameSplitCounts(left: MlDatasetSplitCounts, right: MlDatasetSplitCounts): boolean {
	return (
		left.train === right.train &&
		left.validation === right.validation &&
		left.test === right.test &&
		left.unassigned === right.unassigned
	);
}

function isIsoTimestamp(value: string): boolean {
	const timestamp = new Date(value);
	return Number.isFinite(timestamp.valueOf()) && timestamp.toISOString() === value;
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

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, allowed: string[], required: string[]): boolean {
	return (
		required.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => allowed.includes(key))
	);
}

function hasErrorCode(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}
