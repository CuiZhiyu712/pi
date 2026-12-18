import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { prepareLaunch, resolvePaths } from "../src/config.ts";

test("source and built layouts resolve this checkout and their own brand extension", () => {
	const root = join(tmpdir(), "checkout with spaces");
	for (const [folder, ext] of [
		["src", "ts"],
		["dist", "js"],
	]) {
		const paths = resolvePaths(pathToFileURL(join(root, "packages/personal-agent", folder, `config.${ext}`)).href);
		assert.equal(paths.repositoryRoot, root);
		assert.equal(paths.cliPath, join(root, "packages/coding-agent/dist/bundle/cli.js"));
		assert.equal(paths.brandPath, join(root, "packages/personal-agent", folder, `brand.${ext}`));
	}
});

test("profile isolation preserves explicit arguments, boundaries, and provider credentials", (t) => {
	const root = mkdtempSync(join(tmpdir(), "personal config "));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cliPath = join(root, "cli.js");
	writeFileSync(cliPath, "");
	const context = {
		paths: { repositoryRoot: root, cliPath, brandPath: join(root, "brand.ts") },
		home: root,
		cwd: root,
		env: {
			"PERSONAL-AGENT_CODING_AGENT_DIR": "old branded profile",
			"PERSONAL-AGENT_CODING_AGENT_SESSION_DIR": "old branded sessions",
			"personal-agent_coding_agent_session_dir": "old lowercase branded sessions",
			pi_coding_agent_session_dir: "old lowercase sessions",
			pi_package_dir: "old lowercase package",
			PI_CODING_AGENT_DIR: "old",
			PI_CODING_AGENT_SESSION_DIR: "old sessions",
			PI_PACKAGE_DIR: "global",
			OPENAI_API_KEY: "fixture",
		},
	};
	const args = [
		"--model",
		"provider/model",
		"--agent-dir",
		"profile space",
		"hello  world",
		"--",
		"--agent-dir",
		"literal",
	];
	const plan = prepareLaunch(args, context);
	assert.deepEqual(plan.args, [
		cliPath,
		"--agent-dir",
		join(root, ".personal-agent/agent"),
		"-e",
		context.paths.brandPath,
		...args,
	]);
	assert.equal(plan.env["PERSONAL-AGENT_CODING_AGENT_DIR"], join(root, "profile space"));
	assert.equal(plan.env["PERSONAL-AGENT_CODING_AGENT_SESSION_DIR"], undefined);
	assert.equal(plan.env["personal-agent_coding_agent_session_dir"], undefined);
	assert.equal(plan.env.pi_coding_agent_session_dir, undefined);
	assert.equal(plan.env.pi_package_dir, undefined);
	assert.equal(plan.env.PI_CODING_AGENT_DIR, undefined);
	assert.equal(plan.env.PI_CODING_AGENT_SESSION_DIR, undefined);
	assert.equal(plan.env.PI_PACKAGE_DIR, undefined);
	assert.equal(plan.env.OPENAI_API_KEY, "fixture");
	assert.equal(context.env.PI_CODING_AGENT_DIR, "old");
	assert.equal(
		prepareLaunch(["--", "--agent-dir", "literal"], context).env["PERSONAL-AGENT_CODING_AGENT_DIR"],
		join(root, ".personal-agent/agent"),
	);
	assert.equal(
		prepareLaunch(["--agent-dir", "~/mine"], context).env["PERSONAL-AGENT_CODING_AGENT_DIR"],
		join(root, "mine"),
	);
	for (const command of ["auth", "mcp", "install", "remove", "uninstall", "update", "list", "config"]) {
		const subcommandArgs = ["--agent-dir", "local profile", command, "--help"];
		assert.deepEqual(prepareLaunch(subcommandArgs, context).args, [
			cliPath,
			"--agent-dir",
			join(root, ".personal-agent/agent"),
			...subcommandArgs,
		]);
	}
	for (const invalid of [["--agent-dir"], ["--agent-dir", ""], ["--agent-dir", "  "], ["--agent-dir=other"]]) {
		assert.throws(() => prepareLaunch(invalid, context), /--agent-dir/);
	}
});

test("missing local build reports the exact checkout build command", (t) => {
	const root = mkdtempSync(join(tmpdir(), "personal missing "));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, "packages"));
	const paths = resolvePaths(pathToFileURL(join(root, "packages/personal-agent/src/config.ts")).href);
	assert.throws(() => prepareLaunch([], { paths, home: root, cwd: root, env: {} }), /npm run build:offline/);
});
