import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readProfileCredentialValues } from "../src/platforms/credentials.ts";

test("profile credential collection reads literals and environment values without executing command references", async () => {
	const dir = await mkdtemp(join(tmpdir(), "export-credentials-"));
	const marker = join(dir, "command-executed");
	const command = `!echo executed > "${marker}"`;
	process.env.PERSONAL_PROFILE_TEST_ENV = "opaque-env-value";
	try {
		await writeFile(
			join(dir, "auth.json"),
			JSON.stringify({
				literal: { type: "api_key", key: "opaque-auth-value" },
				environment: { type: "api_key", key: "$PERSONAL_PROFILE_TEST_ENV" },
				scoped: { type: "api_key", key: `\${SCOPED_KEY}`, env: { SCOPED_KEY: "opaque-scoped-value" } },
				oauth: { type: "oauth", access: "opaque-access-value", refresh: "opaque-refresh-value", expires: 0 },
				command: { type: "api_key", key: command },
			}),
		);
		await writeFile(
			join(dir, "models.json"),
			`// permitted SDK JSON comments\n${JSON.stringify({
				providers: {
					literal: {
						apiKey: "opaque-model-value",
						headers: { "x-api-key": "opaque-header-value" },
						models: [{ id: "faux", headers: { Authorization: "Basic opaque-model-header" } }],
						modelOverrides: { faux: { headers: { "x-token": "opaque-override-value" } } },
					},
					command: { apiKey: command },
				},
			})}`,
		);
		const values = readProfileCredentialValues(dir);
		for (const expected of [
			"opaque-auth-value",
			"opaque-env-value",
			"opaque-scoped-value",
			"opaque-access-value",
			"opaque-refresh-value",
			"opaque-model-value",
			"opaque-header-value",
			"opaque-model-header",
			"opaque-override-value",
		])
			assert.ok(values.includes(expected), expected);
		assert.ok(!values.includes("$PERSONAL_PROFILE_TEST_ENV"));
		assert.ok(!values.includes(`\${SCOPED_KEY}`));
		assert.ok(!values.includes(command));
		await assert.rejects(access(marker), { code: "ENOENT" });
	} finally {
		delete process.env.PERSONAL_PROFILE_TEST_ENV;
		await rm(dir, { recursive: true, force: true });
	}
});

test("missing profile files are empty and unreadable or invalid profile data stops export without dumping content", async () => {
	const dir = await mkdtemp(join(tmpdir(), "export-credentials-"));
	try {
		assert.deepEqual(readProfileCredentialValues(dir), []);
		await writeFile(join(dir, "auth.json"), 'invalid "opaque-value"');
		assert.throws(() => readProfileCredentialValues(dir), /^Error: Unable to read export credential configuration$/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("Label Studio PAT and account secrets are collected for redaction without returning paths", async () => {
	const dir = await mkdtemp(join(tmpdir(), "export-ml-credentials-"));
	const variable = `PERSONAL_LABEL_STUDIO_TEST_${process.pid}_${Date.now()}`;
	const tokenFile = join(dir, "pat-file");
	const accountFile = join(dir, "platforms", "label-studio", "account.json");
	const previous = process.env[variable];
	process.env[variable] = "opaque-label-studio-env-pat";
	try {
		await writeFile(
			join(dir, "platforms.json"),
			JSON.stringify({ labelStudio: { url: "http://127.0.0.1:8080", tokenEnv: variable } }),
		);
		await writeFile(tokenFile, "opaque-label-studio-file-pat\n");
		await mkdir(join(dir, "platforms", "label-studio"), { recursive: true });
		await writeFile(
			accountFile,
			JSON.stringify({ password: "opaque-account-password", bootstrapToken: "opaque-bootstrap-token" }),
		);
		const environmentValues = readProfileCredentialValues(dir);
		await writeFile(
			join(dir, "platforms.json"),
			JSON.stringify({ labelStudio: { url: "http://127.0.0.1:8080", tokenFile } }),
		);
		const values = [...environmentValues, ...readProfileCredentialValues(dir)];
		for (const expected of [
			"opaque-label-studio-env-pat",
			"opaque-label-studio-file-pat",
			"opaque-account-password",
			"opaque-bootstrap-token",
		])
			assert.ok(values.includes(expected), expected);
		assert.ok(!values.includes(variable));
		assert.ok(!values.includes(tokenFile));
		assert.ok(!values.includes(accountFile));
	} finally {
		if (previous === undefined) delete process.env[variable];
		else process.env[variable] = previous;
		await rm(dir, { recursive: true, force: true });
	}
});

test("configured ML secrets that cannot be collected fail export closed", async () => {
	const dir = await mkdtemp(join(tmpdir(), "export-ml-credentials-"));
	const missingVariable = `PERSONAL_LABEL_STUDIO_MISSING_${process.pid}_${Date.now()}`;
	const presentVariable = `PERSONAL_LABEL_STUDIO_BAD_URL_${process.pid}_${Date.now()}`;
	const missingTokenFile = join(dir, "missing-pat-file");
	const previous = process.env[presentVariable];
	process.env[presentVariable] = "opaque-present-ml-token";
	try {
		await writeFile(
			join(dir, "platforms.json"),
			JSON.stringify({
				labelStudio: { url: "http://127.0.0.1:8080", tokenEnv: missingVariable },
			}),
		);
		assert.throws(() => readProfileCredentialValues(dir), /^Error: Unable to read export credential configuration$/);
		await writeFile(
			join(dir, "platforms.json"),
			JSON.stringify({
				labelStudio: { url: "http://127.0.0.1:8080", tokenFile: missingTokenFile },
			}),
		);
		assert.throws(() => readProfileCredentialValues(dir), /^Error: Unable to read export credential configuration$/);
		await writeFile(
			join(dir, "platforms.json"),
			JSON.stringify({ labelStudio: { url: "https://remote.invalid", tokenEnv: presentVariable } }),
		);
		assert.throws(() => readProfileCredentialValues(dir), /^Error: Unable to read export credential configuration$/);
		await writeFile(join(dir, "platforms.json"), "{}");
		await mkdir(join(dir, "platforms", "label-studio"), { recursive: true });
		await writeFile(join(dir, "platforms", "label-studio", "account.json"), "{invalid opaque-secret");
		assert.throws(() => readProfileCredentialValues(dir), /^Error: Unable to read export credential configuration$/);
	} finally {
		if (previous === undefined) delete process.env[presentVariable];
		else process.env[presentVariable] = previous;
		await rm(dir, { recursive: true, force: true });
	}
});
