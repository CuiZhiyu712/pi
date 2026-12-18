import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runChild } from "../src/cli.ts";

test("print sessions use the personal tool overrides even with discovery disabled", (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "personal print "));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const probe = join(cwd, "probe.mjs");
	writeFileSync(
		probe,
		`import {writeFileSync} from "node:fs";
		export default function probe(pi) {
			pi.on("session_start", () => {
				writeFileSync("tools.json", JSON.stringify(pi.getAllTools().map(t => [t.name, t.sourceInfo])));
				process.exit(0);
			});
		}`,
	);
	const executable = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
	const result = spawnSync(
		process.execPath,
		[executable, "--agent-dir", join(cwd, "profile"), "--no-extensions", "-e", probe, "-p", "probe"],
		{
			cwd,
			env: {
				SystemRoot: process.env.SystemRoot,
				PATH: process.env.PATH,
				HOME: cwd,
				USERPROFILE: cwd,
				PI_OFFLINE: "1",
			},
			encoding: "utf8",
			timeout: 20000,
		},
	);
	assert.equal(result.status, 0, result.stderr);
	const tools = new Map<string, { path: string }>(JSON.parse(readFileSync(join(cwd, "tools.json"), "utf8")));
	const brand = fileURLToPath(new URL("../dist/brand.js", import.meta.url));
	for (const name of ["read", "grep", "ls", "find", "write", "edit", "bash", "powershell"]) {
		assert.equal(tools.get(name)?.path, brand, name);
	}
});

test("child inherits working directory and exact space arguments and returns its exit status", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "personal child "));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const script = join(cwd, "fixture.cjs");
	writeFileSync(
		script,
		'require("node:fs").writeFileSync("result.json", JSON.stringify({cwd:process.cwd(),args:process.argv.slice(2)}));process.exitCode=7;',
	);
	assert.deepEqual(
		await runChild({
			executable: process.execPath,
			args: [script, "a  b", "x&y", "--", "--flag"],
			cwd,
			env: {},
		}),
		{ kind: "exit", code: 7 },
	);
	assert.deepEqual(JSON.parse(readFileSync(join(cwd, "result.json"), "utf8")), {
		cwd,
		args: ["a  b", "x&y", "--", "--flag"],
	});
});

test("child spawn errors are returned without an uncaught exception", async () => {
	const result = await runChild({
		executable: join(tmpdir(), "absent-personal-node.exe"),
		args: [],
		cwd: tmpdir(),
		env: {},
	});
	assert.equal(result.kind, "error");
});

test("termination reaches the child and signal handlers are removed", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "personal signal "));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const script = join(cwd, "wait.cjs");
	writeFileSync(script, 'require("node:fs").writeFileSync("ready", "");setInterval(()=>{},100);');
	const listeners = process.listenerCount("SIGTERM");
	const child = runChild({ executable: process.execPath, args: [script], cwd, env: {} });
	const deadline = Date.now() + 5000;
	while (!existsSync(join(cwd, "ready")) && Date.now() < deadline) await setTimeout(10);
	process.emit("SIGTERM");
	assert.deepEqual(await child, { kind: "signal", signal: "SIGTERM" });
	assert.ok(existsSync(join(cwd, "ready")), "child became ready before termination");
	assert.equal(process.listenerCount("SIGTERM"), listeners);
});

test("real launcher uses its checkout bundle and reports its own version", (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "personal entry "));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const source = join(cwd, "packages/personal-agent/src");
	const bundle = join(cwd, "packages/coding-agent/dist/bundle");
	mkdirSync(source, { recursive: true });
	mkdirSync(bundle, { recursive: true });
	writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
	for (const name of ["cli.ts", "config.ts"])
		copyFileSync(new URL(`../src/${name}`, import.meta.url), join(source, name));
	writeFileSync(
		join(bundle, "cli.js"),
		'import {writeFileSync} from "node:fs";writeFileSync("entry.json",JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),profile:process.env["PERSONAL-AGENT_CODING_AGENT_DIR"],sessions:process.env["PERSONAL-AGENT_CODING_AGENT_SESSION_DIR"],legacyProfile:process.env.PI_CODING_AGENT_DIR,legacySessions:process.env.PI_CODING_AGENT_SESSION_DIR,packageDir:process.env.PI_PACKAGE_DIR}));process.exitCode=9;',
	);
	const executable = join(source, "cli.ts");
	const env = {
		SystemRoot: process.env.SystemRoot,
		PI_CODING_AGENT_DIR: "global profile",
		PI_CODING_AGENT_SESSION_DIR: "global sessions",
		PI_PACKAGE_DIR: "global package",
	};
	const version = spawnSync(process.execPath, [executable, "--version"], { cwd, env, encoding: "utf8" });
	assert.equal(version.status, 0);
	assert.equal(version.stdout.trim(), "personal-agent 0.1.0 (powered by pinned Pi 1.7.0)");
	const linkedSource = join(cwd, "linked launcher");
	symlinkSync(source, linkedSource, "junction");
	const linkedVersion = spawnSync(process.execPath, [join(linkedSource, "cli.ts"), "--version"], {
		cwd,
		env,
		encoding: "utf8",
	});
	assert.equal(linkedVersion.stdout.trim(), version.stdout.trim());
	const result = spawnSync(process.execPath, [executable, "--agent-dir", "local profile", "--", "a  b", "x&y"], {
		cwd,
		env,
		encoding: "utf8",
	});
	assert.equal(result.status, 9, result.stderr);
	const entry = JSON.parse(readFileSync(join(cwd, "entry.json"), "utf8"));
	assert.deepEqual(entry.args.slice(2), [
		"-e",
		join(source, "brand.ts"),
		"--agent-dir",
		"local profile",
		"--",
		"a  b",
		"x&y",
	]);
	assert.equal(entry.cwd, cwd);
	assert.equal(entry.profile, join(cwd, "local profile"));
	assert.equal(entry.sessions, undefined);
	assert.equal(entry.legacyProfile, undefined);
	assert.equal(entry.legacySessions, undefined);
	assert.equal(entry.packageDir, undefined);
});
