import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { ProjectConfigError, ProjectStore } from "../src/project-store.ts";

async function fixture(t: TestContext) {
	const root = await mkdtemp(join(tmpdir(), "project-settings-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const agentDir = join(root, "profile");
	const directory = join(agentDir, "projects");
	const cwd = join(root, "workspace");
	await mkdir(cwd);
	const workspace = await realpath(cwd);
	const path = join(directory, `${createHash("sha256").update(workspace).digest("hex")}.json`);
	return { root, agentDir, directory, path, workspace, store: new ProjectStore(agentDir, cwd) };
}

function rejects(status: number) {
	return (error: unknown) => error instanceof ProjectConfigError && error.status === status;
}

test("stores only project settings in the profile, isolated by canonical workspace and profile", async (t) => {
	const { root, agentDir, workspace, store, path } = await fixture(t);
	const initial = await store.read();
	assert.deepEqual(initial, { workspace, revision: "0", model: null, conventions: "", checks: [] });
	assert.deepEqual(await readdir(root), ["workspace"]);
	const config = {
		...initial,
		model: { provider: "local", id: "model/1" },
		conventions: "代码约定\n第二行",
		checks: ["npm run check", "npm run build"],
	};
	const saved = await store.save(config);
	assert.notEqual(saved.revision, "0");
	assert.deepEqual(saved, { ...config, revision: saved.revision });
	assert.deepEqual(JSON.parse(await readFile(path, "utf8")), saved);
	assert.deepEqual(await readdir(workspace), []);
	const alias = join(root, "alias");
	await symlink(workspace, alias, "junction");
	assert.deepEqual(await new ProjectStore(agentDir, alias).read(), saved);
	assert.deepEqual(await new ProjectStore(join(root, "other-profile"), workspace).read(), initial);
	const other = new ProjectStore(agentDir, root);
	const otherInitial = await other.read();
	assert.equal(otherInitial.revision, "0");
	await assert.rejects(other.save(config), rejects(409));
	await other.save({ ...otherInitial, checks: ["make"] });
	assert.deepEqual(await store.read(), saved);
});

test("a stale or concurrent editor cannot overwrite another writer's revision", async (t) => {
	const { agentDir, workspace, store, directory, path } = await fixture(t);
	const other = new ProjectStore(agentDir, workspace);
	const initial = await store.read();
	const attempts = await Promise.allSettled([store.save(initial), other.save({ ...initial, checks: ["make"] })]);
	assert.equal(attempts.filter((attempt) => attempt.status === "fulfilled").length, 1);
	for (const attempt of attempts) {
		if (attempt.status === "rejected") assert.ok(rejects(409)(attempt.reason));
		else assert.deepEqual(await store.read(), attempt.value);
	}
	await assert.rejects(other.save(initial), rejects(409));
	assert.equal((await readdir(directory)).length, 1);
	await writeFile(`${path}.tmp`, "pending");
	await assert.rejects(store.save(await store.read()), rejects(409));
	assert.equal(await readFile(`${path}.tmp`, "utf8"), "pending");
});

test("rejects malformed fields and credentials and accepts the documented size limits", async (t) => {
	const { store } = await fixture(t);
	const initial = await store.read();
	for (const invalid of [
		null,
		[],
		{},
		{ ...initial, apiKey: "example" },
		{ ...initial, revision: 0 },
		{ ...initial, workspace: null },
		{ ...initial, model: { provider: "x", id: "z", token: "example" } },
		{ ...initial, model: { provider: " ", id: "id" } },
		{ ...initial, model: { provider: "x", id: "x".repeat(257) } },
		{ ...initial, conventions: "x".repeat(8001) },
		...[["  "], ["a\nb"], ["a\rb"], ["a\0b"], [1], ["x".repeat(501)], Array(21).fill("x"), "make"].map((checks) => ({
			...initial,
			checks,
		})),
	])
		await assert.rejects(store.save(invalid), rejects(400));
	assert.deepEqual(await store.read(), initial);
	const saved = await store.save({
		...initial,
		model: { provider: "x".repeat(256), id: "a".repeat(256) },
		conventions: "字".repeat(8000),
		checks: Array(20).fill("a".repeat(500)),
	});
	assert.deepEqual(await store.read(), saved);
});

test("new model references must match the catalog but unavailable old selections can be kept or cleared", async (t) => {
	const { store } = await fixture(t);
	const model = { provider: "local", id: "model" };
	const input = { ...(await store.read()), model };
	await assert.rejects(store.save(input, []), rejects(400));
	const saved = await store.save(input, [{ ...model, name: "Local" }]);
	await assert.rejects(store.save({ ...saved, model: { ...model, provider: "other" } }, []), rejects(400));
	const kept = await store.save({ ...saved, conventions: "updated" }, []);
	assert.deepEqual(kept.model, model);
	const cleared = await store.save({ ...kept, model: null }, []);
	assert.equal(cleared.model, null);
});

test("invalid or foreign records block both reads and writes without overwriting the file", async (t) => {
	const { store, path } = await fixture(t);
	const initial = await store.read();
	const saved = await store.save(initial);
	for (const raw of [
		"broken",
		JSON.stringify(initial),
		JSON.stringify({ ...saved, workspace: "other" }),
		JSON.stringify({ ...saved, apiKey: "example" }),
		" ".repeat(128 * 1024) + JSON.stringify(saved),
	]) {
		await writeFile(path, raw);
		await assert.rejects(store.read(), rejects(500));
		await assert.rejects(store.save(saved), rejects(500));
		assert.equal(await readFile(path, "utf8"), raw);
	}
});

test("profile projects junctions cannot redirect project writes", async (t) => {
	const { agentDir, directory, workspace, store } = await fixture(t);
	const input = await store.read();
	await mkdir(agentDir);
	await symlink(workspace, directory, "junction");
	await assert.rejects(store.read(), rejects(500));
	await assert.rejects(store.save(input), rejects(500));
	assert.deepEqual(await readdir(workspace), []);
});
