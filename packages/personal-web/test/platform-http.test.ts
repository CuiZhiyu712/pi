import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OpikIntegration } from "../src/platforms/integration.ts";
import { startServer } from "../src/server.ts";
import { WorkbenchService } from "../src/service.ts";

test("platform HTTP failures and invalid confirmation leave native chat available", async () => {
	const dir = await mkdtemp(join(tmpdir(), "platform-http-"));
	const service = await WorkbenchService.create({ cwd: dir, agentDir: dir });
	await writeFile(
		join(dir, "platforms.json"),
		JSON.stringify({ opik: { url: "http://127.0.0.1:1", projectName: "p", datasetName: "d" } }),
	);
	const platform = await OpikIntegration.create(dir, () => service.captureExportSource());
	const host = await startServer({ service, platform, port: 0, publicDir: dir });
	try {
		const state = await fetch(`${host.url}/api/platforms/opik`);
		assert.equal(state.status, 200);
		assert.equal((await state.json()).kind, "unavailable");
		const post = (path: string, body: object) =>
			fetch(`${host.url}${path}`, {
				method: "POST",
				headers: { "content-type": "application/json", Origin: host.url },
				body: JSON.stringify(body),
			});
		assert.equal((await post("/api/platforms/opik/preview", {})).status, 409);
		assert.equal((await post("/api/platforms/opik/export", { previewId: "../../private" })).status, 404);
		assert.equal((await post("/api/platforms/opik/export", { previewId: 7 })).status, 400);
		assert.equal((await fetch(`${host.url}/api/state`)).status, 200);
		assert.equal((await post("/api/sessions", {})).status, 200);
		assert.equal(
			(await fetch(`${host.url}/api/platforms/opik`, { headers: { Origin: "https://evil.example" } })).status,
			403,
		);
	} finally {
		await host.close();
		await rm(dir, { recursive: true, force: true });
	}
});
