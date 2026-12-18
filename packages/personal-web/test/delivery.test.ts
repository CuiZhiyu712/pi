// Verify working-tree evidence against a real throwaway Git repository and synthetic tool outcomes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { ToolOutcome } from "personal-agent/dist/control-types.js";
import { DeliveryTracker } from "../src/delivery.ts";

async function directory(t: TestContext) {
	const cwd = await mkdtemp(join(tmpdir(), "delivery-test-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	return cwd;
}

async function repository(t: TestContext) {
	const cwd = await directory(t);
	const git = (...args: string[]) => execFileSync("git", args, { cwd, windowsHide: true });
	git("init", "-q");
	git("config", "core.autocrlf", "false");
	await writeFile(join(cwd, "code.txt"), "original\n");
	git("add", "code.txt");
	return { cwd, git };
}

function write(
	cwd: string,
	toolCallId: string,
	target: string,
	before: string | undefined,
	after: string,
): ToolOutcome {
	return {
		proposal: { toolCallId, kind: "write", target, cwd, preview: "" },
		status: "passed",
		output: "saved",
		before,
		after,
	};
}

test("the baseline preserves staged, unstaged and untracked changes while the diff only spans this turn", async (t) => {
	const { cwd, git } = await repository(t);
	const file = join(cwd, "code.txt");
	await writeFile(file, "user change\n");
	await writeFile(join(cwd, "user.txt"), "user only");
	const index = await readFile(join(cwd, ".git", "index"));
	const tracker = await DeliveryTracker.start(cwd, "run-one", ["check", "lint", "other"]);
	const writeOne = write(cwd, "write-1", "code.txt", "user change\n", "new\n");
	await writeFile(file, "new\n");
	tracker.record(writeOne);
	await writeFile(file, "fixed\n");
	tracker.record(write(cwd, "write-2", "code.txt", "new\n", "fixed\n"));
	for (const [command, exitCode] of [
		["check", 0],
		["lint", 1],
	] as const) {
		tracker.record({
			proposal: { toolCallId: command, kind: "command", target: command, cwd, preview: "" },
			output: "actual output",
			status: exitCode ? "failed" : "passed",
			exitCode,
		});
	}
	const report = await tracker.finish("succeeded");
	assert.deepEqual(report.baseline.sort(), ["code.txt", "user.txt"]);
	assert.equal(report.files.length, 1);
	const [change] = report.files;
	assert.equal(change.source, "tool");
	assert.deepEqual(change.toolCallIds, ["write-1", "write-2"]);
	assert.match(change.diff, /diff --git/);
	assert.match(change.diff, /-user change/);
	assert.match(change.diff, /\+fixed/);
	assert.doesNotMatch(change.diff, /original/);
	assert.equal(change.preview, "fixed\n");
	assert.deepEqual(
		report.checks.map((c) => c.status),
		["passed", "failed", "not_run"],
	);
	assert.equal(report.checks[1].exitCode, 1);
	assert.equal(report.checks[1].output, "actual output");
	assert.equal(report.actions.length, 4);
	assert.deepEqual(await readFile(join(cwd, ".git", "index")), index);
	assert.equal(git("show", ":code.txt").toString(), "original\n");
	assert.equal(await readFile(join(cwd, "user.txt"), "utf8"), "user only");
});

test("external edits between tool writes and command-created files are never silently attributed", async (t) => {
	const { cwd } = await repository(t);
	const tracker = await DeliveryTracker.start(cwd, "two", []);
	tracker.record(write(cwd, "one", "code.txt", "original\n", "first"));
	tracker.record(write(cwd, "two", "code.txt", "user intervened", "final"));
	await writeFile(join(cwd, "code.txt"), "final");
	await writeFile(join(cwd, "another.txt"), "external");
	const report = await tracker.finish("failed");
	assert.deepEqual(
		report.files.map((file) => file.source),
		["unknown", "unknown"],
	);
	assert.deepEqual(report.files[0].toolCallIds, ["one", "two"]);
	assert.match(report.files[1].diff, /\+external/);
	assert.ok(report.notes.some((note) => note.includes("归属不明")));
});

test("snapshot and diff neither invoke repository filters nor include ignored files", async (t) => {
	const { cwd, git } = await repository(t);
	await writeFile(join(cwd, ".gitattributes"), "code.txt filter=fixture diff=fixture\n");
	await writeFile(join(cwd, ".gitignore"), "private.txt\n");
	git("config", "filter.fixture.clean", "echo filter > filter-marker");
	git("config", "diff.fixture.textconv", "echo conversion > conversion-marker");
	const tracker = await DeliveryTracker.start(cwd, "filters", []);
	await writeFile(join(cwd, "private.txt"), "secret");
	await writeFile(join(cwd, "code.txt"), "new code\n");
	const report = await tracker.finish("succeeded");
	assert.equal(existsSync(join(cwd, "filter-marker")), false);
	assert.equal(existsSync(join(cwd, "conversion-marker")), false);
	assert.deepEqual(
		report.files.map((file) => file.path),
		["code.txt"],
	);
	assert.match(report.files[0].diff, /\+new code/);
});

test("external edits before a new file's first write or after a recorded write remain unknown", async (t) => {
	const { cwd } = await repository(t);
	const tracker = await DeliveryTracker.start(cwd, "three", []);
	tracker.record(write(cwd, "one", "code.txt", "original\n", "first"));
	await writeFile(join(cwd, "code.txt"), "later");
	tracker.record(write(cwd, "two", "new.txt", "unrecorded content", "final"));
	await writeFile(join(cwd, "new.txt"), "final");
	const report = await tracker.finish("succeeded");
	assert.deepEqual(
		report.files.map((file) => file.source),
		["unknown", "unknown"],
	);
});

test("non-repository evidence covers direct writes and records denied and cancelled checks without inventing exit codes", async (t) => {
	const cwd = await directory(t);
	const tracker = await DeliveryTracker.start(cwd, "four", ["denied", "timeout", "cancelled", "expired"]);
	for (const status of ["denied", "timeout", "cancelled", "expired"] as const) {
		tracker.record({
			proposal: { toolCallId: status, kind: "command", target: status, cwd, preview: "" },
			status,
			output: "Bearer secret-value",
		});
	}
	tracker.record(write(cwd, "new", "hello.txt", undefined, "created"));
	await writeFile(join(cwd, "hello.txt"), "created");
	const report = await tracker.finish("cancelled");
	assert.ok(report.notes.some((note) => note.includes("Git")));
	assert.equal(report.files[0].source, "tool");
	assert.match(report.files[0].diff, /\+created/);
	assert.deepEqual(
		report.checks.map((check) => check.status),
		["denied", "timeout", "cancelled", "expired"],
	);
	assert.ok(report.checks.every((check) => check.exitCode === undefined && !check.output.includes("secret-value")));
});

test("previews omit linked and binary data, keep other external changes, and stay within the report budget", async (t) => {
	const { cwd } = await repository(t);
	const outside = await directory(t);
	await writeFile(join(outside, "file.txt"), "outside content");
	await symlink(outside, join(cwd, "alias"), "junction");
	await writeFile(join(cwd, "bytes"), Buffer.from([0, 1, 2]));
	const tracker = await DeliveryTracker.start(cwd, "five", []);
	await writeFile(join(cwd, "new.txt"), "outside editor");
	await writeFile(join(cwd, "bytes"), Buffer.from([0, 2, 3, 4]));
	tracker.record(write(cwd, "linked", "alias/file.txt", undefined, "outside content"));
	const report = await tracker.finish("succeeded");
	assert.ok(!JSON.stringify(report).includes("outside content"));
	assert.ok(report.files.some((file) => file.path === "bytes" && file.preview.includes("未展示")));
	assert.ok(report.files.some((file) => file.path === "new.txt" && file.source === "unknown"));
	const capped = await DeliveryTracker.start(cwd, "six", []);
	for (let i = 0; i < 150; i++)
		capped.record({
			proposal: { toolCallId: String(i), kind: "command", target: "echo", cwd, preview: "" },
			status: "passed",
			output: "测".repeat(5000),
		});
	const result = await capped.finish("succeeded");
	assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 100 * 1024);
	assert.ok(result.notes.some((note) => note.includes("缩减")));
});
