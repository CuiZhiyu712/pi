// Verify offline profile transfers with real files and isolated credentials.
import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { transferProfile } from "../src/profile-backup.ts";

async function fixture(t: TestContext) {
	const root = await mkdtemp(join(tmpdir(), "profile-transfer-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const source = join(root, "profile");
	const backup = join(root, "backup");
	const target = join(root, "restored");
	const put = async (file: string, value: string) => {
		const path = join(source, file);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, value);
	};
	await put("sessions/示例/task.jsonl", "message");
	return { source, backup, target, put };
}

test("data, history and remote write claims round trip without executable code or profile secrets", async (t) => {
	const { source, backup, target, put } = await fixture(t);
	const data = [
		"workbench/id.json",
		"history/key/run.json",
		"studio/project.json",
		"projects/preferences.json",
		"snapshots/task.json",
		"ml/evaluation/runs/one.json",
		"ml/label-studio/operations/id/tasks.claim",
		"platforms/opik/evaluations/one.json",
	];
	for (const name of data) await put(name, name);
	const excluded = [
		"auth.json",
		"settings.json",
		"trusted-resources.json",
		"extensions/file.cjs",
		"platforms/label-studio/account.json",
		"history/file.js",
		"ml/datasets/auth.json",
	];
	for (const name of excluded) await put(name, "secret");
	assert.equal(await transferProfile("backup", source, backup), data.length + 1);
	assert.equal(await transferProfile("restore", backup, target), data.length + 1);
	for (const name of data) assert.equal(await readFile(join(target, name), "utf8"), name);
	assert.equal(await readFile(join(target, "sessions/示例/task.jsonl"), "utf8"), "message");
	for (const name of excluded) await assert.rejects(readFile(join(target, name)), { code: "ENOENT" });
	await assert.rejects(transferProfile("restore", backup, target), { code: "EEXIST" });
	await assert.rejects(transferProfile("backup", source, backup), { code: "EEXIST" });
});

test("reject tampering and escaping paths before creating a recovery directory", async (t) => {
	const { source, backup, target } = await fixture(t);
	await transferProfile("backup", source, backup);
	const file = join(backup, "sessions/示例/task.jsonl");
	await writeFile(file, "changed");
	await assert.rejects(transferProfile("restore", backup, target), /verification/);
	await writeFile(file, "message");
	const path = join(backup, "profile-backup.json");
	const original = await readFile(path, "utf8");
	await writeFile(path, original.replace("sessions/示例/task.jsonl", "../outside.json"));
	await assert.rejects(transferProfile("restore", backup, target), /verification/);
	await writeFile(path, original);
	await writeFile(join(backup, "auth.json"), "injected");
	await assert.rejects(transferProfile("restore", backup, target), /Unexpected/);
	await rm(join(backup, "auth.json"));
	await transferProfile("restore", backup, target);
});

test("reject links and nested destinations", async (t) => {
	const { source, backup, target } = await fixture(t);
	await assert.rejects(transferProfile("backup", source, join(source, "nested")), /separate/);
	await mkdir(target);
	await symlink(target, join(source, "history"), "junction");
	await assert.rejects(transferProfile("backup", source, backup), /Unsafe/);
	await rm(join(source, "history"), { recursive: true });
	await link(join(source, "sessions/示例/task.jsonl"), join(target, "outside"));
	await assert.rejects(transferProfile("backup", source, backup), /Unsafe/);
});
