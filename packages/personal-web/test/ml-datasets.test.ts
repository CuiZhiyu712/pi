import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatasetStore } from "../src/ml/datasets.ts";
import { MlDataError } from "../src/ml/types.ts";

const maxBytes = 1024 * 1024;

async function temporaryStore(): Promise<{ dir: string; store: DatasetStore; dispose: () => Promise<void> }> {
	const dir = await mkdtemp(join(tmpdir(), "personal-ml-datasets-"));
	return { dir, store: new DatasetStore(dir), dispose: () => rm(dir, { recursive: true, force: true }) };
}

test("CSV upload parses UTF-8 BOM, quoted commas, quotes, and multiline text", async () => {
	const temporary = await temporaryStore();
	try {
		const content =
			'\uFEFFsample_id,text,label,split\r\ns1,"hello, ""world""\ncontinued",cat,train\r\ns2,plain,dog,test\r\n';
		const dataset = await temporary.store.create({ name: "  quoted examples  ", format: "csv", content });
		assert.equal(dataset.manifest.name, "quoted examples");
		assert.deepEqual(dataset.samples, [
			{ sample_id: "s1", text: 'hello, "world"\ncontinued', label: "cat", split: "train" },
			{ sample_id: "s2", text: "plain", label: "dog", split: "test" },
		]);
		assert.deepEqual(dataset.manifest.classes, ["cat", "dog"]);
		assert.deepEqual(dataset.manifest.splitCounts, { train: 1, validation: 0, test: 1, unassigned: 0 });
		assert.equal(dataset.manifest.source.format, "csv");
		assert.equal(dataset.manifest.source.bytes, Buffer.byteLength(content, "utf8"));
		assert.equal(dataset.manifest.source.sha256, createHash("sha256").update(content, "utf8").digest("hex"));
		assert.match(dataset.manifest.id, /^[a-f0-9]{64}$/);
	} finally {
		await temporary.dispose();
	}
});

test("JSON upload validates string fields and infers classes and split counts", async () => {
	const temporary = await temporaryStore();
	try {
		const content = JSON.stringify([
			{ sample_id: "001", text: "first", label: "positive", split: "validation" },
			{ sample_id: "002", text: "second", label: "negative" },
		]);
		const dataset = await temporary.store.create({ name: "json set", format: "json", content });
		assert.deepEqual(dataset.samples, [
			{ sample_id: "001", text: "first", label: "positive", split: "validation" },
			{ sample_id: "002", text: "second", label: "negative" },
		]);
		assert.deepEqual(dataset.manifest.classes, ["positive", "negative"]);
		assert.deepEqual(dataset.manifest.splitCounts, { train: 0, validation: 1, test: 0, unassigned: 1 });
	} finally {
		await temporary.dispose();
	}
});

test("CSV blank split becomes unassigned and explicit single classes can be saved locally", async () => {
	const temporary = await temporaryStore();
	try {
		const dataset = await temporary.store.create({
			name: "unlabeled split",
			format: "csv",
			content: "sample_id,text,label,split\na,example,yes, \n",
			classes: ["yes"],
		});
		assert.deepEqual(dataset.samples, [{ sample_id: "a", text: "example", label: "yes" }]);
		assert.deepEqual(dataset.manifest.classes, ["yes"]);
		assert.deepEqual(dataset.manifest.splitCounts, { train: 0, validation: 0, test: 0, unassigned: 1 });
	} finally {
		await temporary.dispose();
	}
});

test("content-equivalent CSV and JSON reuse the first manifest across store restarts", async () => {
	const temporary = await temporaryStore();
	try {
		const firstContent = "sample_id,text,label\na,hello,yes\n";
		const first = await temporary.store.create({ name: "original", format: "csv", content: firstContent });
		const restartedStore = new DatasetStore(temporary.dir);
		const second = await restartedStore.create({
			name: "renamed",
			format: "json",
			content: JSON.stringify([{ sample_id: "a", text: "hello", label: "yes" }]),
		});
		assert.deepEqual(second, first);
		assert.deepEqual(await restartedStore.read(first.manifest.id), first);
		assert.deepEqual(await restartedStore.list(), [first.manifest]);
	} finally {
		await temporary.dispose();
	}
});

test("upload rejects malformed envelopes, rows, classes, and labels without echoing content", async () => {
	const temporary = await temporaryStore();
	const valid = { name: "valid", format: "json", content: '[{"sample_id":"a","text":"hello"}]' };
	const cases: { name: string; input: unknown }[] = [
		{ name: "unknown envelope field", input: { ...valid, path: "private" } },
		{ name: "unknown format", input: { ...valid, format: "parquet" } },
		{ name: "empty name", input: { ...valid, name: "  " } },
		{ name: "long name", input: { ...valid, name: "n".repeat(201) } },
		{ name: "non-string content", input: { ...valid, content: 4 } },
		{ name: "bad JSON", input: { ...valid, content: "not-json-secret" } },
		{ name: "JSON object instead of rows", input: { ...valid, content: '{"sample_id":"a","text":"hello"}' } },
		{ name: "non-string identifier", input: { ...valid, content: '[{"sample_id":7,"text":"hello"}]' } },
		{ name: "non-string label", input: { ...valid, content: '[{"sample_id":"a","text":"hello","label":1}]' } },
		{ name: "empty JSON split", input: { ...valid, content: '[{"sample_id":"a","text":"hello","split":""}]' } },
		{ name: "extra sample field", input: { ...valid, content: '[{"sample_id":"a","text":"hello","secret":"x"}]' } },
		{
			name: "duplicate IDs",
			input: { ...valid, content: '[{"sample_id":"a","text":"one"},{"sample_id":"a","text":"two"}]' },
		},
		{
			name: "missing explicit class",
			input: { ...valid, classes: ["no"], content: '[{"sample_id":"a","text":"hello","label":"yes"}]' },
		},
		{ name: "duplicate classes", input: { ...valid, classes: ["yes", "yes"] } },
		{ name: "empty class", input: { ...valid, classes: [" "] } },
		{ name: "oversized class", input: { ...valid, classes: ["c".repeat(101)] } },
		{
			name: "class count limit",
			input: { ...valid, classes: Array.from({ length: 101 }, (_, index) => `c${index}`) },
		},
		{ name: "lone surrogate", input: { ...valid, content: '[{"sample_id":"a","text":"\ud800"}]' } },
		{
			name: "duplicate CSV header",
			input: { name: "bad", format: "csv", content: "sample_id,text,label,label\na,b,c,d\n" },
		},
		{ name: "unknown CSV header", input: { name: "bad", format: "csv", content: "sample_id,text,other\na,b,c\n" } },
		{ name: "ragged CSV row", input: { name: "bad", format: "csv", content: "sample_id,text\na,b,c\n" } },
		{ name: "invalid CSV split", input: { name: "bad", format: "csv", content: "sample_id,text,split\na,b,dev\n" } },
	];
	try {
		for (const entry of cases) {
			await assert.rejects(
				temporary.store.create(entry.input),
				(error: unknown) => {
					assert.ok(error instanceof MlDataError, entry.name);
					assert.equal(error.status, 400, entry.name);
					assert.equal(error.message.includes("secret"), false, entry.name);
					assert.equal(error.message.includes("private"), false, entry.name);
					return true;
				},
				entry.name,
			);
		}
	} finally {
		await temporary.dispose();
	}
});

test("upload enforces byte and sample-count limits", async () => {
	const temporary = await temporaryStore();
	try {
		const prefix = "sample_id,text\na,";
		const exactByteLimit = `${prefix}${"x".repeat(maxBytes - Buffer.byteLength(prefix, "utf8"))}`;
		const exactByteDataset = await temporary.store.create({
			name: "exact bytes",
			format: "csv",
			content: exactByteLimit,
		});
		assert.equal(exactByteDataset.manifest.source.bytes, maxBytes);
		await assert.rejects(
			temporary.store.create({ name: "large", format: "json", content: " ".repeat(maxBytes + 1) }),
			(error: unknown) => error instanceof MlDataError && error.status === 413,
		);
		const rows = Array.from({ length: 2001 }, (_, index) => ({ sample_id: String(index), text: "text" }));
		await assert.rejects(
			temporary.store.create({ name: "many", format: "json", content: JSON.stringify(rows) }),
			(error: unknown) => error instanceof MlDataError && error.status === 413,
		);
		const exactLimitRows = Array.from({ length: 2000 }, (_, index) => ({ sample_id: String(index), text: "x" }));
		const accepted = await temporary.store.create({
			name: "limit",
			format: "json",
			content: JSON.stringify(exactLimitRows),
		});
		assert.equal(accepted.manifest.sampleCount, 2000);
	} finally {
		await temporary.dispose();
	}
});

test("concurrent equivalent imports persist one immutable first manifest and hide temporary files", async () => {
	const temporary = await temporaryStore();
	try {
		const input = { name: "first", format: "json", content: '[{"sample_id":"a","text":"hello"}]' };
		const [first, concurrent] = await Promise.all([
			temporary.store.create(input),
			temporary.store.create({ ...input, name: "second" }),
		]);
		assert.deepEqual(concurrent, first);
		const files = await readdir(join(temporary.dir, "ml", "datasets"));
		assert.deepEqual(files, [`${first.manifest.id}.json`]);
	} finally {
		await temporary.dispose();
	}
});

test("tampered stored datasets fail closed with a generic error", async () => {
	const temporary = await temporaryStore();
	try {
		const dataset = await temporary.store.create({
			name: "private name",
			format: "json",
			content: '[{"sample_id":"a","text":"private sample"}]',
		});
		const path = join(temporary.dir, "ml", "datasets", `${dataset.manifest.id}.json`);
		await writeFile(
			path,
			JSON.stringify({ manifest: dataset.manifest, samples: [{ sample_id: "a", text: "tampered" }] }),
		);
		await assert.rejects(temporary.store.read(dataset.manifest.id), (error: unknown) => {
			assert.ok(error instanceof MlDataError);
			assert.equal(error.status, 500);
			assert.equal(error.message.includes("private"), false);
			assert.equal(error.message.includes(path), false);
			return true;
		});
		await assert.rejects(
			temporary.store.list(),
			(error: unknown) => error instanceof MlDataError && error.status === 500,
		);
		await assert.rejects(
			temporary.store.read("../outside"),
			(error: unknown) => error instanceof MlDataError && error.status === 404,
		);
	} finally {
		await temporary.dispose();
	}
});
