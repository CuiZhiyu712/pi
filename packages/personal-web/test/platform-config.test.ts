import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readOpikConfig } from "../src/platforms/config.ts";

test("platforms are disabled until the local profile is configured", async () => {
	const dir = await mkdtemp(join(tmpdir(), "platform-config-"));
	try {
		assert.equal(await readOpikConfig(dir), null);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("only explicit loopback Opik addresses enter the backend adapter", async () => {
	const dir = await mkdtemp(join(tmpdir(), "platform-config-"));
	try {
		const path = join(dir, "platforms.json");
		await writeFile(
			path,
			JSON.stringify({
				opik: { url: "http://127.0.0.1:5173", projectName: "personal-agent", datasetName: "tasks" },
			}),
		);
		assert.deepEqual(await readOpikConfig(dir), {
			url: "http://127.0.0.1:5173",
			projectName: "personal-agent",
			datasetName: "tasks",
			workspace: "default",
		});
		for (const url of [
			"https://remote.example",
			"file:///tmp/key",
			"http://127.0.0.1:5173/secret",
			"http://user:password@localhost:5173",
			"http://localhost:5173?key=x",
		]) {
			await writeFile(path, JSON.stringify({ opik: { url, projectName: "personal-agent", datasetName: "tasks" } }));
			await assert.rejects(readOpikConfig(dir), /platform configuration/);
		}
		await writeFile(path, '{"opik":{"url":"http://127.0.0.1:5173","projectName":[],"datasetName":"tasks"}}');
		await assert.rejects(readOpikConfig(dir), /platform configuration/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("an ML-only platform profile leaves the optional Opik adapter disabled", async () => {
	const dir = await mkdtemp(join(tmpdir(), "platform-config-"));
	try {
		await writeFile(
			join(dir, "platforms.json"),
			JSON.stringify({ labelStudio: { url: "http://127.0.0.1:8080", tokenEnv: "LABEL_STUDIO_TOKEN" } }),
		);
		assert.equal(await readOpikConfig(dir), null);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
