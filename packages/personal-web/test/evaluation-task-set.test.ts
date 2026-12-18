import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	EvaluationTaskSetStore,
	parseEvaluationTaskSet,
	parseEvaluationTaskSetJson,
} from "../src/evaluation/task-set.ts";

test("task-set parser preserves explicitly supplied empty input and expected output", () => {
	assert.deepEqual(
		parseEvaluationTaskSet({
			schemaVersion: 1,
			name: "empty strings are valid",
			samples: [{ sampleId: "sample-a", input: "", expectedOutput: "" }],
		}),
		{
			schemaVersion: 1,
			name: "empty strings are valid",
			samples: [{ sampleId: "sample-a", input: "", expectedOutput: "" }],
		},
	);
});

test("task-set parser rejects malformed, duplicate, empty, and oversized fields", () => {
	const valid = {
		schemaVersion: 1,
		name: "tasks",
		samples: [{ sampleId: "sample-a", input: "x", expectedOutput: "y" }],
	};
	assert.throws(() => parseEvaluationTaskSet({ ...valid, schemaVersion: 2 }), /task set/i);
	assert.throws(() => parseEvaluationTaskSet({ ...valid, extra: true }), /task set/i);
	assert.throws(() => parseEvaluationTaskSet({ ...valid, name: "" }), /task set/i);
	assert.throws(
		() => parseEvaluationTaskSet({ ...valid, samples: [{ sampleId: "", input: "x", expectedOutput: "y" }] }),
		/sample/i,
	);
	assert.throws(() => parseEvaluationTaskSet({ ...valid, samples: [valid.samples[0], valid.samples[0]] }), /unique/i);
	assert.throws(() => parseEvaluationTaskSet({ ...valid, samples: [] }), /at least one/i);
	assert.throws(
		() => parseEvaluationTaskSet({ ...valid, samples: [{ sampleId: "sample-a", input: "x" }] }),
		/task set/i,
	);
	assert.throws(
		() =>
			parseEvaluationTaskSet({
				...valid,
				samples: [{ sampleId: "sample-a", input: "é".repeat(4097), expectedOutput: "y" }],
			}),
		/8 KiB/i,
	);
	assert.throws(
		() =>
			parseEvaluationTaskSet({
				schemaVersion: 1,
				name: "tasks",
				samples: Array.from({ length: 201 }, (_, index) => ({
					sampleId: `s${index}`,
					input: "x",
					expectedOutput: "y",
				})),
			}),
		/200/i,
	);
});

test("task-set JSON parser rejects an oversized UTF-8 request before parsing", () => {
	assert.throws(() => parseEvaluationTaskSetJson(`{"large":"${"x".repeat(8 * 1024 * 1024)}"}`), /8 MiB/i);
});

test("task-set store reuses only immutable content-addressed records", async () => {
	const directory = await mkdtemp(join(tmpdir(), "evaluation-task-set-"));
	try {
		const store = new EvaluationTaskSetStore(directory);
		const input = {
			schemaVersion: 1,
			name: "manual",
			samples: [{ sampleId: "a", input: "question", expectedOutput: "answer" }],
		};
		const first = await store.create(input);
		const second = await store.create(input);
		assert.equal(second.taskSetId, first.taskSetId);
		assert.equal(second.contentHash, first.contentHash);
		assert.deepEqual(second.samples, input.samples);
		const stored = await store.read(first.taskSetId);
		assert.deepEqual(stored, first);
		const raw = await readFile(
			join(directory, "platforms", "opik", "evaluations", "task-sets", `${first.taskSetId}.json`),
			"utf8",
		);
		const changed = await store.create({
			...input,
			samples: [{ sampleId: "a", input: "changed", expectedOutput: "answer" }],
		});
		assert.notEqual(changed.taskSetId, first.taskSetId);
		assert.equal(
			await readFile(
				join(directory, "platforms", "opik", "evaluations", "task-sets", `${first.taskSetId}.json`),
				"utf8",
			),
			raw,
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("task-set store rejects a corrupted immutable record", async () => {
	const directory = await mkdtemp(join(tmpdir(), "evaluation-task-set-corrupt-"));
	try {
		const store = new EvaluationTaskSetStore(directory);
		const created = await store.create({
			schemaVersion: 1,
			name: "manual",
			samples: [{ sampleId: "a", input: "question", expectedOutput: "answer" }],
		});
		const path = join(directory, "platforms", "opik", "evaluations", "task-sets", `${created.taskSetId}.json`);
		await writeFile(path, "{}", { mode: 0o600 });
		await assert.rejects(store.read(created.taskSetId), /invalid|corrupt/i);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
