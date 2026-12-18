import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExportSource } from "../src/platforms/export-source.ts";
import { OpikIntegration } from "../src/platforms/integration.ts";

test("disabled platform and stale previews cannot export or block native sessions", async () => {
	const dir = await mkdtemp(join(tmpdir(), "opik-integration-"));
	let source: ExportSource = {
		sessionId: "s",
		leafId: "e",
		run: { kind: "idle" },
		projectionVersion: 1,
		entries: [
			{
				id: "e",
				parentId: null,
				type: "message",
				timestamp: "2026-12-01T00:00:00Z",
				message: { role: "user", text: "hello" },
			},
		],
		trace: [],
	};
	try {
		const disabled = await OpikIntegration.create(dir, () => source);
		assert.equal((await disabled.status()).kind, "disabled");
		await assert.rejects(disabled.preview(), /not configured/);
		const config = { url: "http://127.0.0.1:1", workspace: "default", projectName: "p", datasetName: "d" };
		const integration = new OpikIntegration(dir, () => source, config);
		const preview = await integration.preview();
		assert.equal(preview.payload.entries[0].id, "e");
		assert.equal(preview.target.url, config.url);
		assert.equal(preview.target.workspace, config.workspace);
		const otherTarget = new OpikIntegration(dir, () => source, { ...config, projectName: "other-project" });
		const otherPreview = await otherTarget.preview();
		assert.notEqual(otherPreview.previewId, preview.previewId, "consent is bound to its exact target");
		const recordPath = join(dir, "platforms/opik/exports", `${preview.previewId}.json`);
		const original = await readFile(recordPath, "utf8");
		const malformed = JSON.parse(original);
		malformed.state = ["confirmed"];
		await writeFile(recordPath, JSON.stringify(malformed));
		await assert.rejects(integration.export(preview.previewId), /Unknown preview/);
		await writeFile(recordPath, original);
		source = { ...source, leafId: "different" };
		await assert.rejects(integration.export(preview.previewId), /changed/);
		await assert.rejects(integration.export("../../anything"), /Unknown preview/);
		const restarted = new OpikIntegration(dir, () => source, config);
		await assert.rejects(restarted.export(preview.previewId), /changed/);
		const unavailable = await integration.status();
		assert.equal(unavailable.kind, "unavailable");
		assert.equal(unavailable.workspace, config.workspace);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
