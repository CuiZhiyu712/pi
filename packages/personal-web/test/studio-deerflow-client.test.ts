// A user must view and opt into the exact run before attaching a reference.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeerflowDetail } from "../src/studio/deerflow.ts";
import { association, patchPreview, verification } from "../src/studio/deerflow-client.ts";

test("include only the confirmed run ID, never a stale selection", () => {
	assert.deepEqual(association("abc", "abc", true), { externalRunId: "abc" });
	assert.deepEqual(association("abc", "abc", false), {});
	assert.deepEqual(association("abc", "", true), {});
	assert.deepEqual(association("new", "old", true), {});
	assert.deepEqual(association("", "", true), {});
});

test("verification lists attempts, distinguishes exit zero from unknown, and keeps the patch separate", () => {
	const detail: DeerflowDetail = {
		runId: "abc",
		repositoryId: "demo",
		mode: "test",
		stage: "verify",
		status: "finished",
		startedAt: null,
		patch: "diff --git",
		patchInfo: null,
		verification: [],
	};
	assert.match(verification(detail), /暂无/);
	const entry = {
		attempt: 1,
		phaseIndex: 0,
		phase: "build",
		processOutcome: "completed",
		exitCode: 0,
		tests: 8,
		failures: 1,
		errors: 2,
		skipped: 3,
	};
	detail.verification = [entry, { ...entry, attempt: 2, exitCode: null }];
	const text = verification(detail);
	assert.match(text, /尝试 1 .*退出码 0/);
	assert.match(text, /尝试 2 .*退出码 未知/);
	assert.match(text, /测试 8 · 失败 1 · 错误 2 · 跳过 3/);
	assert.doesNotMatch(text, /diff --git/);
	const patchInfo = { version: 2, contentBytes: 100, sha256: "abc", reason: null };
	assert.match(patchPreview({ ...detail, patchInfo }), /diff --git/);
	const denied = patchPreview({ ...detail, patchInfo: { ...patchInfo, reason: "校验失败" } });
	assert.match(denied, /校验失败/);
	assert.doesNotMatch(denied, /diff --git/);
});
