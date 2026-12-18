import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { test } from "node:test";
import { MlEvaluationRunError } from "../src/ml/evaluation/run-store.ts";
import { MlEvaluationService } from "../src/ml/evaluation/service.ts";
import type { MlIntegration } from "../src/ml/integration.ts";
import { MlIntegrationError } from "../src/ml/integration.ts";
import type { MlAnnotationRow, MlAnnotationVersion } from "../src/ml/integration-types.ts";
import type { MlDataset } from "../src/ml/types.ts";
import { MlDataError } from "../src/ml/types.ts";

type EvaluationSource = Pick<MlIntegration, "dataset" | "annotationVersion">;

function fixture() {
	const classes = ["N", "P"];
	const gold = ["N", "N", "P", "P"];
	const predicted = ["N", "P", "P", "P"];
	const dataset: MlDataset = {
		manifest: {
			schemaVersion: 1,
			id: "a".repeat(64),
			name: "local fixture",
			source: { format: "json", sha256: "c".repeat(64), bytes: 1 },
			createdAt: "2026-12-07T00:00:00.000Z",
			sampleCount: 4,
			classes,
			splitCounts: { train: 0, validation: 0, test: 4, unassigned: 0 },
		},
		samples: gold.map((_, index) => ({ sample_id: `s${index + 1}`, text: "private fixture text", split: "test" })),
	};
	const annotationVersion: MlAnnotationVersion = {
		id: "b".repeat(64),
		datasetId: dataset.manifest.id,
		projectId: 1,
		createdAt: "2026-12-07T00:00:00.000Z",
		labeledCount: 4,
		unlabeledCount: 0,
		conflictCount: 0,
		rows: gold.map(
			(label, index): MlAnnotationRow => ({
				sampleId: `s${index + 1}`,
				taskId: index + 1,
				split: "test",
				status: "consistent",
				resolvedLabel: label,
				annotations: [{ id: index + 1, label, updatedAt: "2026-12-07T00:00:00.000Z" }],
			}),
		),
	};
	const json = JSON.stringify({
		schemaVersion: 1,
		datasetId: dataset.manifest.id,
		annotationVersionId: annotationVersion.id,
		predictions: predicted.map((label, index) => ({
			sample_id: `s${index + 1}`,
			split: "test",
			predicted_label: label,
		})),
	});
	return { dataset, annotationVersion, json };
}

function sourceFor(
	data: ReturnType<typeof fixture>,
	calls: { dataset: number; annotationVersion: number } = { dataset: 0, annotationVersion: 0 },
): EvaluationSource {
	return {
		async dataset(id) {
			assert.equal(id, data.dataset.manifest.id);
			calls.dataset++;
			return data.dataset;
		},
		async annotationVersion(datasetId, versionId) {
			assert.equal(datasetId, data.dataset.manifest.id);
			assert.equal(versionId, data.annotationVersion.id);
			calls.annotationVersion++;
			return data.annotationVersion;
		},
	};
}

test("evaluates and restores one complete local run", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ml-evaluation-service-"));
	try {
		const data = fixture();
		const runId = randomUUID();
		const service = new MlEvaluationService(directory, sourceFor(data));
		const saved = await service.evaluate(runId, data.json);
		assert.equal(saved.result.provenance.kind, "unknown");
		assert.deepEqual(saved.result.confusionMatrix, [
			[1, 1],
			[0, 2],
		]);
		assert.equal(saved.result.accuracy, 0.75);
		assert.ok(Math.abs(saved.result.macroF1 - 11 / 15) < Number.EPSILON);
		assert.deepEqual(await service.get(runId), saved);
		assert.deepEqual(await new MlEvaluationService(directory, sourceFor(data)).get(runId), saved);
		await service.settle();
	} finally {
		assert.ok(resolve(directory).startsWith(`${resolve(tmpdir())}${sep}`));
		await rm(directory, { recursive: true, force: true });
	}
});

test("a restored retry never calls the fixed source port again", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ml-evaluation-service-"));
	try {
		const data = fixture();
		const calls = { dataset: 0, annotationVersion: 0 };
		const runId = randomUUID();
		const saved = await new MlEvaluationService(directory, sourceFor(data, calls)).evaluate(runId, data.json);
		const refusingSource: EvaluationSource = {
			async dataset() {
				calls.dataset++;
				throw new Error("C:\\private-profile\\dataset.json");
			},
			async annotationVersion() {
				calls.annotationVersion++;
				throw new Error("C:\\private-profile\\annotations.json");
			},
		};
		const restoredService = new MlEvaluationService(directory, refusingSource);
		assert.deepEqual(await restoredService.evaluate(runId, data.json), saved);
		assert.equal(calls.dataset, 1);
		assert.equal(calls.annotationVersion, 1);
		await restoredService.settle();
	} finally {
		await removeTemporaryDirectory(directory);
	}
});

test("same content with a new run ID remains an independent experiment", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ml-evaluation-service-"));
	try {
		const data = fixture();
		const service = new MlEvaluationService(directory, sourceFor(data));
		const first = await service.evaluate(randomUUID(), data.json);
		const second = await service.evaluate(randomUUID(), data.json);
		assert.notEqual(first.runId, second.runId);
		assert.notEqual(first.contentHash, second.contentHash);
		assert.deepEqual(first.result, second.result);
		await service.settle();
	} finally {
		await removeTemporaryDirectory(directory);
	}
});

test("same-ID retries conflict when only raw prediction file bytes or order changes", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ml-evaluation-service-"));
	try {
		const data = fixture();
		const calls = { dataset: 0, annotationVersion: 0 };
		const service = new MlEvaluationService(directory, sourceFor(data, calls));
		const runId = randomUUID();
		const saved = await service.evaluate(runId, data.json);
		await assertRunError(
			service.evaluate(runId, `${data.json}\n`),
			409,
			"ML evaluation request conflicts with existing run",
		);
		const reorderedJson = JSON.stringify({
			schemaVersion: 1,
			datasetId: data.dataset.manifest.id,
			annotationVersionId: data.annotationVersion.id,
			predictions: [
				{ sample_id: "s4", split: "test", predicted_label: "P" },
				{ sample_id: "s2", split: "test", predicted_label: "P" },
				{ sample_id: "s3", split: "test", predicted_label: "P" },
				{ sample_id: "s1", split: "test", predicted_label: "N" },
			],
		});
		await assertRunError(
			service.evaluate(runId, reorderedJson),
			409,
			"ML evaluation request conflicts with existing run",
		);
		assert.deepEqual(await service.get(runId), saved);
		assert.equal(calls.dataset, 1);
		assert.equal(calls.annotationVersion, 1);
		await service.settle();
	} finally {
		await removeTemporaryDirectory(directory);
	}
});

test("rejects invalid IDs, malformed predictions, and inputs over 1 MiB before source reads", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ml-evaluation-service-"));
	try {
		const data = fixture();
		const calls = { dataset: 0, annotationVersion: 0 };
		const service = new MlEvaluationService(directory, sourceFor(data, calls));
		await assertRunError(service.evaluate("../outside", data.json), 400, "Invalid ML evaluation input");
		await assertRunError(service.evaluate(randomUUID(), "{"), 400, "Invalid ML evaluation input");
		await assertRunError(
			service.evaluate(randomUUID(), " ".repeat(1024 * 1024 + 1)),
			413,
			"ML evaluation input exceeds size limit",
		);
		assert.equal(calls.dataset, 0);
		assert.equal(calls.annotationVersion, 0);
		await service.settle();
	} finally {
		await removeTemporaryDirectory(directory);
	}
});

test("maps typed fixed-source statuses to safe messages and hides source error text", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ml-evaluation-service-"));
	try {
		const data = fixture();
		const cases: Array<{ status: 400 | 404 | 409 | 413 | 500 | 503; message: string }> = [
			{ status: 400, message: "Invalid ML evaluation input" },
			{ status: 404, message: "ML evaluation source not found" },
			{ status: 409, message: "ML evaluation request conflicts with existing run" },
			{ status: 413, message: "ML evaluation input exceeds size limit" },
			{ status: 500, message: "ML evaluation storage operation failed" },
			{ status: 503, message: "ML evaluation source unavailable" },
		];
		for (const entry of cases) {
			const source: EvaluationSource = {
				async dataset() {
					throw new MlIntegrationError(entry.status, "C:\\private-profile\\token.json");
				},
				async annotationVersion() {
					return data.annotationVersion;
				},
			};
			const service = new MlEvaluationService(directory, source);
			await assertRunError(service.evaluate(randomUUID(), data.json), entry.status, entry.message);
			await service.settle();
		}
		const annotationFailure: EvaluationSource = {
			async dataset() {
				return data.dataset;
			},
			async annotationVersion() {
				throw new MlIntegrationError(503, "C:\\private-profile\\secret.json");
			},
		};
		const failedVersionService = new MlEvaluationService(directory, annotationFailure);
		await assertRunError(
			failedVersionService.evaluate(randomUUID(), data.json),
			503,
			"ML evaluation source unavailable",
		);
		await failedVersionService.settle();
		const ordinaryFailure: EvaluationSource = {
			async dataset() {
				throw new Error("C:\\private-profile\\secret.json");
			},
			async annotationVersion() {
				return data.annotationVersion;
			},
		};
		const failedUnknownService = new MlEvaluationService(directory, ordinaryFailure);
		await assertRunError(
			failedUnknownService.evaluate(randomUUID(), data.json),
			500,
			"ML evaluation storage operation failed",
		);
		await failedUnknownService.settle();
	} finally {
		await removeTemporaryDirectory(directory);
	}
});

test("maps typed dataset errors to the same safe source boundary", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ml-evaluation-service-"));
	try {
		const data = fixture();
		const service = new MlEvaluationService(directory, {
			async dataset() {
				throw new MlDataError(404, "C:\\private-profile\\dataset.json");
			},
			async annotationVersion() {
				return data.annotationVersion;
			},
		});
		await assertRunError(service.evaluate(randomUUID(), data.json), 404, "ML evaluation source not found");
		await service.settle();
	} finally {
		await removeTemporaryDirectory(directory);
	}
});

test("rejects invalid test gold without publishing a run", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ml-evaluation-service-"));
	try {
		const data = fixture();
		const rows: MlAnnotationRow[] = data.annotationVersion.rows.map((row, index) =>
			index === 0
				? { sampleId: row.sampleId, taskId: row.taskId, split: row.split, status: "unlabeled", annotations: [] }
				: row,
		);
		const source: EvaluationSource = {
			async dataset() {
				return data.dataset;
			},
			async annotationVersion() {
				return { ...data.annotationVersion, rows };
			},
		};
		const runId = randomUUID();
		const service = new MlEvaluationService(directory, source);
		await assertRunError(service.evaluate(runId, data.json), 400, "Invalid ML evaluation input");
		assert.equal(await service.get(runId), null);
		await service.settle();
	} finally {
		await removeTemporaryDirectory(directory);
	}
});

test("maps an evaluator result-size error to the existing fixed 400 input boundary", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ml-evaluation-service-"));
	try {
		const count = 2000;
		const dataset: MlDataset = {
			manifest: {
				schemaVersion: 1,
				id: "a".repeat(64),
				name: "large local fixture",
				source: { format: "json", sha256: "c".repeat(64), bytes: 1 },
				createdAt: "2026-12-07T00:00:00.000Z",
				sampleCount: count,
				classes: ["N"],
				splitCounts: { train: 0, validation: 0, test: count, unassigned: 0 },
			},
			samples: Array.from({ length: count }, (_, index) => ({
				sample_id: `${index.toString().padStart(4, "0")}${"x".repeat(461)}`,
				text: "private fixture text",
				split: "test",
			})),
		};
		const annotationVersion: MlAnnotationVersion = {
			id: "b".repeat(64),
			datasetId: dataset.manifest.id,
			projectId: 1,
			createdAt: "2026-12-07T00:00:00.000Z",
			labeledCount: count,
			unlabeledCount: 0,
			conflictCount: 0,
			rows: dataset.samples.map(
				(sample, index): MlAnnotationRow => ({
					sampleId: sample.sample_id,
					taskId: index + 1,
					split: "test",
					status: "consistent",
					resolvedLabel: "N",
					annotations: [{ id: index + 1, label: "N", updatedAt: "2026-12-07T00:00:00.000Z" }],
				}),
			),
		};
		const json = JSON.stringify({
			schemaVersion: 1,
			datasetId: dataset.manifest.id,
			annotationVersionId: annotationVersion.id,
			predictions: dataset.samples.map((sample) => ({
				sample_id: sample.sample_id,
				split: "test",
				predicted_label: "N",
			})),
		});
		assert.ok(Buffer.byteLength(json, "utf8") <= 1024 * 1024);
		const source: EvaluationSource = {
			async dataset() {
				return dataset;
			},
			async annotationVersion() {
				return annotationVersion;
			},
		};
		const runId = randomUUID();
		const service = new MlEvaluationService(directory, source);
		await assertRunError(service.evaluate(runId, json), 400, "Invalid ML evaluation input");
		assert.equal(await service.get(runId), null);
		await service.settle();
	} finally {
		await removeTemporaryDirectory(directory);
	}
});

test("distinguishes a missing run from corrupt storage without consulting the source", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ml-evaluation-service-"));
	try {
		const data = fixture();
		const calls = { dataset: 0, annotationVersion: 0 };
		const service = new MlEvaluationService(directory, sourceFor(data, calls));
		assert.equal(await service.get(randomUUID()), null);
		const runId = randomUUID();
		const recordDirectory = join(directory, "ml", "evaluation", "runs");
		await mkdir(recordDirectory, { recursive: true });
		await writeFile(join(recordDirectory, `${runId}.json`), "{");
		await assertRunError(service.get(runId), 500, "ML evaluation storage operation failed");
		assert.equal(calls.dataset, 0);
		assert.equal(calls.annotationVersion, 0);
		await service.settle();
	} finally {
		await removeTemporaryDirectory(directory);
	}
});

test("settle closes both entry points and waits for accepted evaluation to publish", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ml-evaluation-service-"));
	const release = deferred();
	const entered = deferred();
	const pending: Promise<unknown>[] = [];
	try {
		const data = fixture();
		const source: EvaluationSource = {
			async dataset(id) {
				assert.equal(id, data.dataset.manifest.id);
				entered.resolve();
				await release.promise;
				return data.dataset;
			},
			async annotationVersion(datasetId, versionId) {
				assert.equal(datasetId, data.dataset.manifest.id);
				assert.equal(versionId, data.annotationVersion.id);
				return data.annotationVersion;
			},
		};
		const service = new MlEvaluationService(directory, source);
		const runId = randomUUID();
		const operation = service.evaluate(runId, data.json);
		pending.push(operation);
		await entered.promise;
		let settledOne = false;
		let settledTwo = false;
		const settlementOne = service.settle().then(() => {
			settledOne = true;
		});
		const settlementTwo = service.settle().then(() => {
			settledTwo = true;
		});
		pending.push(settlementOne, settlementTwo);
		await assertRunError(service.get(runId), 503, "ML evaluation service is closing");
		await assertRunError(service.evaluate(randomUUID(), data.json), 503, "ML evaluation service is closing");
		await Promise.resolve();
		assert.equal(settledOne, false);
		assert.equal(settledTwo, false);
		release.resolve();
		const saved = await operation;
		await Promise.all([settlementOne, settlementTwo]);
		assert.equal(saved.runId, runId);
		await assertRunError(service.get(runId), 503, "ML evaluation service is closing");
	} finally {
		release.resolve();
		await Promise.allSettled(pending);
		await removeTemporaryDirectory(directory);
	}
});

test("settle waits for multiple same-tick evaluations through independent source gates", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ml-evaluation-service-"));
	const releases = [deferred(), deferred()];
	const entered = [deferred(), deferred()];
	const pending: Promise<unknown>[] = [];
	try {
		const data = fixture();
		let datasetReads = 0;
		const source: EvaluationSource = {
			async dataset(id) {
				assert.equal(id, data.dataset.manifest.id);
				const gate = releases[datasetReads];
				const witness = entered[datasetReads];
				datasetReads++;
				assert.ok(gate);
				assert.ok(witness);
				witness.resolve();
				await gate.promise;
				return data.dataset;
			},
			async annotationVersion(datasetId, versionId) {
				assert.equal(datasetId, data.dataset.manifest.id);
				assert.equal(versionId, data.annotationVersion.id);
				return data.annotationVersion;
			},
		};
		const service = new MlEvaluationService(directory, source);
		const firstRunId = randomUUID();
		const secondRunId = randomUUID();
		const firstOperation = service.evaluate(firstRunId, data.json);
		const secondOperation = service.evaluate(secondRunId, data.json);
		pending.push(firstOperation, secondOperation);
		await Promise.all(entered.map((witness) => witness.promise));

		let settled = false;
		const settlement = service.settle().then(() => {
			settled = true;
		});
		pending.push(settlement);
		await assertRunError(service.evaluate(randomUUID(), data.json), 503, "ML evaluation service is closing");
		releases[0].resolve();
		const firstCompleted = await Promise.race([firstOperation, secondOperation]);
		assert.ok(firstCompleted.runId === firstRunId || firstCompleted.runId === secondRunId);
		await Promise.resolve();
		assert.equal(settled, false);
		releases[1].resolve();
		const completedRuns = await Promise.all([firstOperation, secondOperation]);
		assert.deepEqual(
			completedRuns.map((run) => run.runId),
			[firstRunId, secondRunId],
		);
		await settlement;
		assert.equal(settled, true);
	} finally {
		for (const release of releases) release.resolve();
		await Promise.allSettled(pending);
		await removeTemporaryDirectory(directory);
	}
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolvePromise: () => void = () => {};
	const promise = new Promise<void>((resolve) => {
		resolvePromise = resolve;
	});
	return { promise, resolve: () => resolvePromise() };
}

async function assertRunError(operation: Promise<unknown>, status: number, message: string): Promise<void> {
	await assert.rejects(
		operation,
		(error: unknown) => error instanceof MlEvaluationRunError && error.status === status && error.message === message,
	);
}

async function removeTemporaryDirectory(directory: string): Promise<void> {
	assert.ok(resolve(directory).startsWith(`${resolve(tmpdir())}${sep}`));
	await rm(directory, { recursive: true, force: true });
}
