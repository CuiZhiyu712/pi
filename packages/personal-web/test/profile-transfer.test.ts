// Verify a stopped Web profile can be opened from a clean restore without reconnecting external services.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OpikIntegration } from "../src/platforms/integration.ts";
import { transferProfile } from "../src/profile-backup.ts";
import { WorkbenchService } from "../src/service.ts";

test(
	"unavailable Opik does not block chat and the backup restores the saved branch and checks",
	{ timeout: 30000 },
	async (t) => {
		const root = await mkdtemp(join(tmpdir(), "profile-transfer-"));
		const cwd = join(root, "work");
		const agentDir = join(root, "profile");
		const backup = join(root, "backup");
		const restored = join(root, "restored");
		await Promise.all([mkdir(cwd), mkdir(agentDir)]);
		let prompts = 0;
		let probes = 0;
		const server = createServer((req, res) => {
			req.resume();
			if (req.url === "/v1/chat/completions") {
				prompts++;
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.end(
					'data: {"id":"local","choices":[{"index":0,"delta":{"role":"assistant","content":"ready"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
				);
			} else {
				probes++;
				res.writeHead(503).end();
			}
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		t.after(async () => {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			await rm(root, { recursive: true, force: true });
		});
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		const url = `http://127.0.0.1:${address.port}`;
		await writeFile(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					local: {
						baseUrl: `${url}/v1`,
						api: "openai-completions",
						apiKey: "fixture-only",
						models: [{ id: "local-model" }],
					},
				},
			}),
		);
		await writeFile(
			join(agentDir, "platforms.json"),
			JSON.stringify({ opik: { url, projectName: "demo", datasetName: "test" } }),
		);
		const service = await WorkbenchService.create({ agentDir, cwd });
		try {
			const platform = await OpikIntegration.create(agentDir, () => service.captureExportSource());
			assert.equal((await platform.status()).kind, "unavailable");
			assert.ok(probes > 0);
			await service.setModel("local", "local-model");
			await service.projects.save({ ...(await service.projects.read()), checks: ["node -v"] });
			service.prompt("test offline chat");
			await new Promise<void>((resolve) => {
				const unsubscribe = service.subscribe(() => {
					if (service.snapshot().isStreaming) return;
					unsubscribe();
					resolve();
				});
			});
			assert.equal(service.snapshot().run.kind, "succeeded");
			assert.equal(service.snapshot().messages.at(-1)?.text, "ready");
		} finally {
			await service.dispose();
		}
		const before = service.snapshot();
		const count = await transferProfile("backup", agentDir, backup);
		assert.ok(count >= 4);
		assert.equal(await transferProfile("restore", backup, restored), count);
		const resumed = await WorkbenchService.create({ agentDir: restored, cwd });
		try {
			assert.equal(resumed.snapshot().activeSessionId, before.activeSessionId);
			assert.equal(resumed.snapshot().branch.leafId, before.branch.leafId);
			assert.equal(resumed.snapshot().messages.at(-1)?.text, "ready");
			assert.deepEqual((await resumed.projects.read()).checks, ["node -v"]);
			assert.equal((await resumed.history()).runs[0].status, "succeeded");
			assert.equal(prompts, 1);
			const disabled = await OpikIntegration.create(restored, () => resumed.captureExportSource());
			assert.equal((await disabled.status()).kind, "disabled");
		} finally {
			await resumed.dispose();
		}
	},
);
