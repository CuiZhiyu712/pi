// Run the offline CLI in isolated directories with no live credentials.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/doctor.ts", import.meta.url));

async function setup(t: TestContext) {
	const cwd = await mkdtemp(join(tmpdir(), "doctor-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const server = createServer();
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	t.after(() => {
		if (server.listening) server.close();
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const port = String(address.port);
	const run = (script: string, ...args: string[]) => {
		const result = spawnSync(
			process.execPath,
			[script, "--port", port, "--agent-dir", join(cwd, "profile"), ...args],
			{
				cwd,
				encoding: "utf8",
				timeout: 10000,
				windowsHide: true,
				env: { PATH: cwd, SystemRoot: process.env.SystemRoot, EXAMPLE_SECRET: "private-value" },
			},
		);
		assert.ifError(result.error);
		const output = result.stdout + result.stderr;
		assert.doesNotMatch(output, /private-value/);
		return { status: result.status, output };
	};
	return { cwd, server, run };
}

test("healthy checkout finds local versions and leaves the profile and port untouched", async (t) => {
	const { cwd, server, run } = await setup(t);
	await new Promise<void>((done) => server.close(() => done()));
	await writeFile(join(cwd, "git"), "#!/bin/sh\necho executed > ran\n", { mode: 0o700 });
	const result = run(cli);
	assert.equal(result.status, 0, result.output);
	assert.match(result.output, /新配置目录/);
	assert.match(result.output, /personal-web 0\.1\.0/);
	assert.match(result.output, /可绑定/);
	assert.deepEqual(await readdir(cwd), ["git"]);
});

test("busy port, bad directories and invalid parameters return nonzero without disclosing arguments", async (t) => {
	const { cwd, run } = await setup(t);
	const file = join(cwd, "private-value");
	await writeFile(file, "private-value");
	const result = run(cli, "--cwd", file, "--agent-dir", file);
	assert.equal(result.status, 1);
	assert.match(result.output, /检查端口占用/);
	assert.match(result.output, /核对 --cwd/);
	assert.match(result.output, /核对 --agent-dir/);
	for (const args of [["--port", "0"], ["--port", "65536"], ["--unknown", "private-value"], ["--cwd"]]) {
		const invalid = run(cli, ...args);
		assert.equal(invalid.status, 1);
		assert.match(invalid.output, /用法/);
	}
});

test("missing builds and malformed versions are diagnosed without loading application code", async (t) => {
	const { cwd, run } = await setup(t);
	const web = join(cwd, "personal-web");
	const src = join(web, "src");
	await mkdir(src, { recursive: true });
	const script = join(src, "doctor.mts");
	await copyFile(cli, script);
	await writeFile(join(web, "package.json"), '{"version":"private-value"}');
	await mkdir(join(cwd, "coding-agent"));
	await writeFile(join(cwd, "coding-agent", "package.json"), "private-value");
	const result = run(script);
	assert.equal(result.status, 1);
	assert.match(result.output, /\[失败\] personal-web 0\.1\.0/);
	assert.match(result.output, /npm run build:offline/);
	assert.match(result.output, /npm run build --workspace personal-web/);
});
