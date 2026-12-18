import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { AnnotationVersionQuota } from "../src/ml/annotation-quota.ts";
import {
	annotationVersionId,
	type StoredAnnotationSource,
	type StoredAnnotationVersion,
} from "../src/ml/annotations.ts";
import { readLabelStudioConfig } from "../src/ml/config.ts";
import { DatasetStore } from "../src/ml/datasets.ts";
import { MlIntegration, MlIntegrationError } from "../src/ml/integration.ts";
import type { MlAnnotationRow, MlAnnotationVersion } from "../src/ml/integration-types.ts";
import { MlDataError, type MlDataset, type MlSample } from "../src/ml/types.ts";

interface Fixture {
	dir: string;
	store: DatasetStore;
	dataset: MlDataset;
	integration: MlIntegration;
	quota: AnnotationVersionQuota;
}

interface CapturedFile {
	path: string;
	bytes: Buffer;
}

const temporaryDirectoryPrefix = "ml-exact-annotation-reader-";

async function createFixture(): Promise<Fixture> {
	const dir = await mkdtemp(join(tmpdir(), temporaryDirectoryPrefix));
	try {
		const store = new DatasetStore(dir);
		const dataset = await store.create({
			name: "annotation reader fixture",
			format: "json",
			content: JSON.stringify([
				{ sample_id: "sample-1", text: "first synthetic sample", label: "A", split: "train" },
				{ sample_id: "sample-2", text: "second synthetic sample", label: "B", split: "test" },
			]),
			classes: ["A", "B"],
		});
		const integration = await MlIntegration.create(dir);
		const quota = new AnnotationVersionQuota(join(dir, "ml", "label-studio", "annotations"));
		return { dir, store, dataset, integration, quota };
	} catch (error) {
		await removeOwnedTemporaryDirectory(dir);
		throw error;
	}
}

async function removeOwnedTemporaryDirectory(dir: string): Promise<void> {
	const target = resolve(dir);
	assert.equal(dirname(target), resolve(tmpdir()));
	assert.ok(basename(target).startsWith(temporaryDirectoryPrefix));
	await rm(target, { recursive: true, force: true });
}

async function disposeFixture(fixture: Fixture): Promise<void> {
	await fixture.integration.settle();
	await removeOwnedTemporaryDirectory(fixture.dir);
}

function annotationRow(
	sample: MlSample,
	taskId: number,
	annotationId: number,
	label: string,
	updatedAt: string,
): MlAnnotationRow {
	return {
		sampleId: sample.sample_id,
		taskId,
		...(sample.split === undefined ? {} : { split: sample.split }),
		status: "consistent",
		resolvedLabel: label,
		annotations: [{ id: annotationId, label, updatedAt }],
	};
}

function makeStoredVersion(
	dataset: MlDataset,
	operationId: string,
	rows: MlAnnotationRow[],
	source: StoredAnnotationSource[],
	createdAt: string,
): StoredAnnotationVersion {
	const projectId = 51;
	const id = annotationVersionId(dataset.manifest.id, projectId, operationId, rows, source);
	const annotationVersion: MlAnnotationVersion = {
		id,
		datasetId: dataset.manifest.id,
		projectId,
		createdAt,
		labeledCount: rows.filter((row) => row.status === "consistent").length,
		unlabeledCount: rows.filter((row) => row.status === "unlabeled").length,
		conflictCount: rows.filter((row) => row.status === "conflict").length,
		rows,
	};
	return { version: 2, operationId, source, annotationVersion };
}

function makeSnapshot(
	dataset: MlDataset,
	labels: readonly [string, string],
	firstAnnotationId: number,
	operationId: string,
	updatedAt: string,
): StoredAnnotationVersion {
	const first = dataset.samples[0];
	const second = dataset.samples[1];
	if (!first || !second) throw new Error("Fixture dataset must contain two samples");
	const source: StoredAnnotationSource[] = [
		{ taskId: 100, annotationId: firstAnnotationId, updatedAt },
		{ taskId: 101, annotationId: firstAnnotationId + 1, updatedAt },
	];
	const rows = [
		annotationRow(first, 100, firstAnnotationId, labels[0], updatedAt),
		annotationRow(second, 101, firstAnnotationId + 1, labels[1], updatedAt),
	];
	return makeStoredVersion(dataset, operationId, rows, source, updatedAt);
}

async function publishSnapshot(fixture: Fixture, snapshot: StoredAnnotationVersion): Promise<void> {
	assert.deepEqual(
		await fixture.quota.publish(fixture.dataset.manifest.id, snapshot.annotationVersion.id, JSON.stringify(snapshot)),
		{ kind: "created" },
	);
}

async function captureFiles(root: string): Promise<CapturedFile[]> {
	const files: CapturedFile[] = [];
	async function visit(directory: string): Promise<void> {
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			const path = join(directory, entry.name);
			if (entry.isDirectory()) await visit(path);
			else if (entry.isFile()) files.push({ path: relative(root, path), bytes: await readFile(path) });
		}
	}
	await visit(root);
	return files.sort((left, right) => left.path.localeCompare(right.path));
}

async function assertFilesUnchanged(root: string, before: CapturedFile[]): Promise<void> {
	const after = await captureFiles(root);
	assert.equal(after.length, before.length);
	for (let index = 0; index < before.length; index++) {
		const previous = before[index];
		const current = after[index];
		assert.ok(previous && current);
		assert.equal(current.path, previous.path);
		assert.ok(current.bytes.equals(previous.bytes), `File changed during annotation read: ${current.path}`);
	}
}

test("reads exact old and new snapshots across restart without platform requests or disk writes", async (context) => {
	const fixture = await createFixture();
	try {
		const old = makeSnapshot(fixture.dataset, ["A", "B"], 10, "a".repeat(64), "2026-12-01T00:00:00.000Z");
		const newest = makeSnapshot(fixture.dataset, ["B", "A"], 20, "a".repeat(64), "2026-12-02T00:00:00.000Z");
		await publishSnapshot(fixture, old);
		await publishSnapshot(fixture, newest);
		const before = await captureFiles(fixture.dir);
		const restarted = await MlIntegration.create(fixture.dir);
		assert.equal(await readLabelStudioConfig(fixture.dir), null);
		let fetchCalls = 0;
		context.mock.method(globalThis, "fetch", async () => {
			fetchCalls++;
			throw new Error("Unexpected platform request during local annotation read");
		});

		assert.deepEqual(
			await fixture.integration.annotationVersion(fixture.dataset.manifest.id, old.annotationVersion.id),
			old.annotationVersion,
		);
		assert.deepEqual(
			await fixture.integration.annotationVersion(fixture.dataset.manifest.id, newest.annotationVersion.id),
			newest.annotationVersion,
		);
		assert.deepEqual(
			await restarted.annotationVersion(fixture.dataset.manifest.id, old.annotationVersion.id),
			old.annotationVersion,
		);
		assert.equal(fetchCalls, 0);
		await assertFilesUnchanged(fixture.dir, before);
	} finally {
		await disposeFixture(fixture);
	}
});

test("keeps reader error mapping for invalid IDs, missing versions, wrong datasets, and hash damage", async () => {
	const fixture = await createFixture();
	try {
		const stored = makeSnapshot(fixture.dataset, ["A", "B"], 30, "b".repeat(64), "2026-12-03T00:00:00.000Z");
		await publishSnapshot(fixture, stored);
		await assert.rejects(
			fixture.integration.annotationVersion("invalid", stored.annotationVersion.id),
			(error: unknown) => error instanceof MlDataError && error.status === 404,
		);
		await assert.rejects(
			fixture.integration.annotationVersion(fixture.dataset.manifest.id, "invalid"),
			(error: unknown) => error instanceof MlDataError && error.status === 404,
		);
		await assert.rejects(
			fixture.integration.annotationVersion(fixture.dataset.manifest.id, "f".repeat(64)),
			(error: unknown) => error instanceof MlIntegrationError && error.status === 500,
		);

		const otherDataset = await fixture.store.create({
			name: "different dataset",
			format: "json",
			content: JSON.stringify([{ sample_id: "other", text: "different synthetic sample" }]),
			classes: ["A", "B"],
		});
		await assert.rejects(
			fixture.integration.annotationVersion(otherDataset.manifest.id, stored.annotationVersion.id),
			(error: unknown) => error instanceof MlIntegrationError && error.status === 500,
		);

		const slot = (await fixture.quota.entries(fixture.dataset.manifest.id))[0];
		assert.ok(slot);
		const damaged: StoredAnnotationVersion = {
			...stored,
			source: stored.source.map((entry, index) =>
				index === 0 ? { ...entry, updatedAt: "2026-12-04T00:00:00.000Z" } : entry,
			),
		};
		await writeFile(slot.path, JSON.stringify(damaged));
		await assert.rejects(
			fixture.integration.annotationVersion(fixture.dataset.manifest.id, stored.annotationVersion.id),
			(error: unknown) => error instanceof MlIntegrationError && error.status === 500,
		);
	} finally {
		await disposeFixture(fixture);
	}
});

test("rejects hash-valid snapshots bound to a different row order, split, duplicate task ID, or class", async () => {
	const fixture = await createFixture();
	try {
		const original = makeSnapshot(fixture.dataset, ["A", "B"], 40, "c".repeat(64), "2026-12-04T00:00:00.000Z");
		const first = original.annotationVersion.rows[0];
		const second = original.annotationVersion.rows[1];
		assert.ok(first && second);
		if (first.status !== "consistent" || second.status !== "consistent") throw new Error("Expected labeled rows");
		const variants = [
			makeStoredVersion(
				fixture.dataset,
				original.operationId,
				[second, first],
				original.source,
				"2026-12-04T00:00:00.000Z",
			),
			makeStoredVersion(
				fixture.dataset,
				original.operationId,
				[{ ...first, split: "validation" }, second],
				original.source,
				"2026-12-04T00:00:00.000Z",
			),
			makeStoredVersion(
				fixture.dataset,
				original.operationId,
				[{ ...first, taskId: second.taskId }, second],
				original.source.map((entry) =>
					entry.taskId === first.taskId ? { ...entry, taskId: second.taskId } : entry,
				),
				"2026-12-04T00:00:00.000Z",
			),
			makeStoredVersion(
				fixture.dataset,
				original.operationId,
				[
					{
						...first,
						resolvedLabel: "outside",
						annotations: first.annotations.map((annotation) => ({ ...annotation, label: "outside" })),
					},
					second,
				],
				original.source,
				"2026-12-04T00:00:00.000Z",
			),
		];
		for (const variant of variants) {
			assert.match(variant.annotationVersion.id, /^[a-f0-9]{64}$/);
			await publishSnapshot(fixture, variant);
			await assert.rejects(
				fixture.integration.annotationVersion(fixture.dataset.manifest.id, variant.annotationVersion.id),
				(error: unknown) => error instanceof MlIntegrationError && error.status === 500,
			);
		}
	} finally {
		await disposeFixture(fixture);
	}
});

test("rejects a damaged quota slot as a stored-version error", async () => {
	const fixture = await createFixture();
	try {
		const stored = makeSnapshot(fixture.dataset, ["A", "B"], 50, "d".repeat(64), "2026-12-05T00:00:00.000Z");
		await publishSnapshot(fixture, stored);
		const slot = (await fixture.quota.entries(fixture.dataset.manifest.id))[0];
		assert.ok(slot);
		await writeFile(slot.path, "{");
		await assert.rejects(
			fixture.integration.annotationVersion(fixture.dataset.manifest.id, stored.annotationVersion.id),
			(error: unknown) => error instanceof MlIntegrationError && error.status === 500,
		);
	} finally {
		await disposeFixture(fixture);
	}
});

test("settle waits for an active read and rejects invalid arguments before reader validation", async (context) => {
	const fixture = await createFixture();
	let releaseRead: () => void = () => undefined;
	try {
		const stored = makeSnapshot(fixture.dataset, ["A", "B"], 60, "e".repeat(64), "2026-12-06T00:00:00.000Z");
		await publishSnapshot(fixture, stored);
		let signalReadStarted: () => void = () => undefined;
		const readStarted = new Promise<void>((resolve) => {
			signalReadStarted = resolve;
		});
		const readGate = new Promise<void>((resolve) => {
			releaseRead = resolve;
		});
		const originalPathFor = AnnotationVersionQuota.prototype.pathFor;
		context.mock.method(
			AnnotationVersionQuota.prototype,
			"pathFor",
			async function (this: AnnotationVersionQuota, datasetId: string, versionId: string) {
				signalReadStarted();
				await readGate;
				return originalPathFor.call(this, datasetId, versionId);
			},
		);

		const pendingRead = fixture.integration.annotationVersion(
			fixture.dataset.manifest.id,
			stored.annotationVersion.id,
		);
		await readStarted;
		let settled = false;
		const settling = fixture.integration.settle().then(() => {
			settled = true;
		});
		await new Promise<void>((resolve) => setImmediate(resolve));
		const settledBeforeRelease = settled;
		releaseRead();
		assert.equal(settledBeforeRelease, false);
		assert.deepEqual(await pendingRead, stored.annotationVersion);
		await settling;
		assert.equal(settled, true);
		await assert.rejects(
			fixture.integration.annotationVersion("invalid", "invalid"),
			(error: unknown) => error instanceof MlIntegrationError && error.status === 503,
		);
	} finally {
		releaseRead();
		await disposeFixture(fixture);
	}
});
