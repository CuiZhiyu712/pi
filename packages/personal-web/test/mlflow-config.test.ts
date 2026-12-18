import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readMlflowConfig } from "../src/ml/evaluation/mlflow-config.ts";
import { MlflowIntegration, MlflowIntegrationError } from "../src/ml/evaluation/mlflow-integration.ts";

test("reads disabled and normalized MLflow configuration from the profile", async () => {
	const root = await mkdtemp(join(tmpdir(), "personal-agent-mlflow-config-"));
	const agentDir = join(root, "agent");
	await mkdir(agentDir);
	try {
		assert.equal(await readMlflowConfig(agentDir), null);
		await writeFile(join(agentDir, "platforms.json"), JSON.stringify({ opik: { projectName: "kept" } }), "utf8");
		assert.equal(await readMlflowConfig(agentDir), null);
		await writeFile(join(agentDir, "platforms.json"), JSON.stringify({ mlflow: { enabled: false } }), "utf8");
		assert.equal(await readMlflowConfig(agentDir), null);

		await writeFile(
			join(agentDir, "platforms.json"),
			JSON.stringify({ opik: { projectName: "kept" }, mlflow: { enabled: true, url: "http://LOCALHOST:5000/" } }),
			"utf8",
		);
		const config = await readMlflowConfig(agentDir);
		assert.deepEqual(config, {
			url: "http://localhost:5000",
			targetId: createHash("sha256").update("http://localhost:5000", "utf8").digest("hex"),
		});
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("rejects non-loopback and open-ended MLflow configuration", async () => {
	const root = await mkdtemp(join(tmpdir(), "personal-agent-mlflow-invalid-config-"));
	const agentDir = join(root, "agent");
	await mkdir(agentDir);
	try {
		const invalidSections: unknown[] = [
			{ enabled: true, url: "https://127.0.0.1:5000" },
			{ enabled: true, url: "http://127.0.0.1.evil:5000" },
			{ enabled: true, url: "http://localhost:5000/base" },
			{ enabled: true, url: "http://user:pass@localhost:5000" },
			{ enabled: true, url: "http://localhost:5000", token: "not accepted" },
		];
		for (const mlflow of invalidSections) {
			await writeFile(join(agentDir, "platforms.json"), JSON.stringify({ mlflow }), "utf8");
			await assert.rejects(readMlflowConfig(agentDir));
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("reports invalid configuration without probing MLflow and rejects captured target drift", async () => {
	const root = await mkdtemp(join(tmpdir(), "personal-agent-mlflow-facade-"));
	const agentDir = join(root, "agent");
	await mkdir(agentDir);
	const integration = await MlflowIntegration.create(agentDir);
	try {
		assert.deepEqual(await integration.status(), { kind: "disabled" });
		await writeFile(
			join(agentDir, "platforms.json"),
			JSON.stringify({ mlflow: { enabled: true, url: "http://127.0.0.1:5000" } }),
			"utf8",
		);
		const configured = await MlflowIntegration.create(agentDir);
		const status = await configured.status();
		assert.equal(status.kind, "configured");
		if (status.kind !== "configured") assert.fail("loopback target should be configured");
		assert.equal(status.url, "http://127.0.0.1:5000");
		await assert.rejects(
			configured.prepare(randomUUID().toLowerCase(), "b".repeat(64), new AbortController().signal),
			(error: unknown) =>
				error instanceof MlflowIntegrationError && error.status === 409 && error.kind === "target_changed",
		);
		await configured.settle();

		await writeFile(
			join(agentDir, "platforms.json"),
			JSON.stringify({ mlflow: { enabled: true, url: "https://bad" } }),
		);
		const invalid = await MlflowIntegration.create(agentDir);
		assert.deepEqual(await invalid.status(), { kind: "unavailable" });
		await invalid.settle();
	} finally {
		await integration.settle();
		await rm(root, { recursive: true, force: true });
	}
});
