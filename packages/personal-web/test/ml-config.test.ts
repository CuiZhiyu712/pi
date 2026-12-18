import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readLabelStudioConfig, readLabelStudioToken } from "../src/ml/config.ts";
import { MLPlatformError } from "../src/ml/platform-types.ts";

async function temporaryProfile(): Promise<{ dir: string; dispose: () => Promise<void> }> {
	const dir = await mkdtemp(join(tmpdir(), "label-studio-config-"));
	return { dir, dispose: () => rm(dir, { recursive: true, force: true }) };
}

async function writeConfig(dir: string, value: unknown): Promise<void> {
	await writeFile(join(dir, "platforms.json"), JSON.stringify(value));
}

test("Label Studio remains disabled when the profile file or setting is absent", async () => {
	const profile = await temporaryProfile();
	try {
		assert.equal(await readLabelStudioConfig(profile.dir), null);
		await writeConfig(profile.dir, { opik: { url: "http://127.0.0.1", projectName: "p", datasetName: "d" } });
		assert.equal(await readLabelStudioConfig(profile.dir), null);
	} finally {
		await profile.dispose();
	}
});

test("configuration stores only a credential reference and reads a trimmed file token on demand", async () => {
	const profile = await temporaryProfile();
	const file = join(profile.dir, "label-studio-token");
	try {
		await writeFile(file, "  pat_file_private_value\n");
		await writeConfig(profile.dir, {
			labelStudio: { url: "http://localhost:8080/", tokenFile: file },
		});
		const config = await readLabelStudioConfig(profile.dir);
		assert.deepEqual(config, {
			url: "http://localhost:8080",
			credential: { kind: "file", path: file },
		});
		assert.equal(JSON.stringify(config).includes("pat_file_private_value"), false);
		assert.equal(await readLabelStudioToken(config!), "pat_file_private_value");
	} finally {
		await profile.dispose();
	}
});

test("configuration accepts one valid environment reference without returning its value", async () => {
	const profile = await temporaryProfile();
	const variable = `LABEL_STUDIO_TEST_${process.pid}_${Date.now()}`;
	const previous = process.env[variable];
	process.env[variable] = "pat_environment_private_value";
	try {
		await writeConfig(profile.dir, {
			labelStudio: { url: "http://127.0.0.1:9000", tokenEnv: variable },
		});
		const config = await readLabelStudioConfig(profile.dir);
		assert.deepEqual(config, {
			url: "http://127.0.0.1:9000",
			credential: { kind: "environment", name: variable },
		});
		assert.equal(JSON.stringify(config).includes("pat_environment_private_value"), false);
		assert.equal(await readLabelStudioToken(config!), "pat_environment_private_value");
	} finally {
		if (previous === undefined) delete process.env[variable];
		else process.env[variable] = previous;
		await profile.dispose();
	}
});

test("configuration rejects non-loopback URLs, paths, credentials, and ambiguous secret references generically", async () => {
	const profile = await temporaryProfile();
	const tokenFile = join(profile.dir, "private-token-path");
	const valid = { url: "http://127.0.0.1:8080", tokenFile };
	const invalid = [
		{ ...valid, url: "https://127.0.0.1:8080" },
		{ ...valid, url: "http://192.168.1.2:8080" },
		{ ...valid, url: "http://user:password@localhost:8080" },
		{ ...valid, url: "http://localhost:8080/api" },
		{ ...valid, url: "http://localhost:8080/?token=private" },
		{ ...valid, url: "http://127.0.0.1:8080?" },
		{ ...valid, url: "http://localhost:8080/#private" },
		{ ...valid, url: "http://localhost:8080#" },
		{ ...valid, url: "http://localhost:8080/%2e%2e" },
		{ url: "http://localhost:8080" },
		{ ...valid, tokenEnv: "OTHER_SECRET" },
		{ url: "http://localhost:8080", tokenEnv: "1INVALID" },
		{ url: "http://localhost:8080", tokenEnv: "TOKEN-NAME" },
		{ ...valid, tokenFile: "relative-token-file" },
	];
	try {
		for (const labelStudio of invalid) {
			await writeConfig(profile.dir, { labelStudio });
			await assert.rejects(readLabelStudioConfig(profile.dir), (error: unknown) => {
				assert.ok(error instanceof MLPlatformError);
				assert.equal(error.status, 400);
				assert.equal(error.kind, "rejected");
				assert.equal(error.message.includes("private-token-path"), false);
				assert.equal(error.message.includes("private"), false);
				return true;
			});
		}
	} finally {
		await profile.dispose();
	}
});

test("invalid profile JSON and unavailable credentials use generic errors without revealing values", async () => {
	const profile = await temporaryProfile();
	const variable = `LABEL_STUDIO_MISSING_${process.pid}_${Date.now()}`;
	const tokenFile = join(profile.dir, "missing-private-token-file");
	try {
		await writeFile(join(profile.dir, "platforms.json"), "{secret-profile-text");
		await assert.rejects(readLabelStudioConfig(profile.dir), (error: unknown) => {
			assert.ok(error instanceof MLPlatformError);
			assert.equal(error.status, 400);
			assert.equal(error.message.includes("secret-profile-text"), false);
			return true;
		});
		await writeConfig(profile.dir, { labelStudio: { url: "http://127.0.0.1", tokenEnv: variable } });
		const envConfig = await readLabelStudioConfig(profile.dir);
		await assert.rejects(readLabelStudioToken(envConfig!), (error: unknown) => {
			assert.ok(error instanceof MLPlatformError);
			assert.equal(error.message.includes(variable), false);
			return true;
		});
		await writeConfig(profile.dir, { labelStudio: { url: "http://127.0.0.1", tokenFile } });
		const fileConfig = await readLabelStudioConfig(profile.dir);
		await assert.rejects(readLabelStudioToken(fileConfig!), (error: unknown) => {
			assert.ok(error instanceof MLPlatformError);
			assert.equal(error.message.includes(tokenFile), false);
			return true;
		});
	} finally {
		await profile.dispose();
	}
});
