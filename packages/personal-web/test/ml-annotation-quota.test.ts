import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AnnotationVersionQuota } from "../src/ml/annotation-quota.ts";

function id(index: number): string {
	return index.toString(16).padStart(64, "0");
}

function snapshot(datasetId: string, versionId: string): string {
	return JSON.stringify({
		version: 2,
		operationId: id(9998),
		source: [],
		annotationVersion: { id: versionId, datasetId },
	});
}

test("annotation version slots enforce the 1,000 limit across concurrent quota instances", async () => {
	const dir = await mkdtemp(join(tmpdir(), "ml-annotation-quota-"));
	try {
		const datasetId = id(9999);
		const first = new AnnotationVersionQuota(dir);
		for (let index = 0; index < 999; index++) {
			assert.deepEqual(await first.publish(datasetId, id(index), snapshot(datasetId, id(index))), {
				kind: "created",
			});
		}
		const second = new AnnotationVersionQuota(dir);
		const candidates = [id(1001), id(1002)] as const;
		const results = await Promise.all([
			first.publish(datasetId, candidates[0], snapshot(datasetId, candidates[0])),
			second.publish(datasetId, candidates[1], snapshot(datasetId, candidates[1])),
		]);
		const createdIndex = results.findIndex((result) => result.kind === "created");
		assert.notEqual(createdIndex, -1);
		assert.equal(results.filter((result) => result.kind === "full").length, 1);
		const winnerId = candidates[createdIndex];
		assert.ok(winnerId);
		assert.deepEqual(await second.publish(datasetId, winnerId, snapshot(datasetId, winnerId)), { kind: "existing" });
		assert.equal((await first.versionIds(datasetId)).length, 1000);
		assert.equal((await second.entries(datasetId)).length, 1000);
		assert.deepEqual(await second.inspect(datasetId, id(2000)), { kind: "full" });

		const sharedDatasetId = id(9997);
		const sharedVersionId = id(2001);
		const sameVersion = await Promise.all([
			first.publish(sharedDatasetId, sharedVersionId, snapshot(sharedDatasetId, sharedVersionId)),
			second.publish(sharedDatasetId, sharedVersionId, snapshot(sharedDatasetId, sharedVersionId)),
		]);
		assert.deepEqual(sameVersion.map((result) => result.kind).sort(), ["created", "existing"]);
		assert.equal((await first.entries(sharedDatasetId)).length, 1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
