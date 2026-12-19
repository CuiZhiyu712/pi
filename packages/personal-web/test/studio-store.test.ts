// Test workspace isolation, immutable snapshots and conflict protection with actual files.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { StudioError, StudioStore } from "../src/studio/store.ts";
import type { AgentDraft, Trial } from "../src/studio/types.ts";

async function fixture(t: TestContext) {
	const root = await mkdtemp(join(tmpdir(), "studio-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const profile = join(root, "profile");
	const cwd = join(root, "workspace");
	await mkdir(cwd);
	return { store: new StudioStore(profile, cwd), cwd, profile, root, dir: join(profile, "studio") };
}

const dataset = {
	name: "工单",
	fields: [
		{ name: "内容", role: "input" },
		{ name: "等级", role: "answer" },
	],
	rows: [{ 内容: "错误", 等级: "高" }],
};
const draft: AgentDraft = {
	name: "分级",
	instructions: "判定等级",
	model: null,
	inputFormat: "json",
	outputFormat: "text",
	tool: "none",
	timeoutSeconds: 10,
	maxOutputChars: 50,
	datasetId: "",
	mapping: [],
};
function rejects(status: number) {
	return (error: unknown) => error instanceof StudioError && error.status === status;
}

test("publishing, rolling back and recording trials preserve old mappings and data versions", async (t) => {
	const { store, cwd, profile } = await fixture(t);
	let page = await store.change("0", { kind: "save", agentId: null, draft });
	const agentId = page.agents[0].id;
	await assert.rejects(store.change(page.revision, { kind: "publish", agentId }), rejects(400));
	for (let i = 1; i <= 2; i++) {
		page = await store.change(page.revision, {
			kind: "import",
			dataset: { ...dataset, rows: [{ 内容: String(i), 等级: "高" }] },
		});
		assert.equal(page.datasets[0].version, i);
		const config = { ...draft, datasetId: page.datasets[0].id, mapping: [{ field: "内容", alias: "症状" }] };
		page = await store.change(page.revision, { kind: "save", agentId, draft: config });
		const trial: Trial = {
			id: randomUUID(),
			agentId,
			config,
			version: null,
			row: 0,
			startedAt: Date.now(),
			durationMs: 1.2,
			status: "succeeded",
			output: "高",
		};
		page = await store.record(page.revision, trial);
		await assert.rejects(store.record(page.revision, trial), rejects(409));
		page = await store.change(page.revision, { kind: "publish", agentId });
		assert.equal(page.agents[0].activeVersion, i);
	}
	page = await store.change(page.revision, { kind: "activate", agentId, version: 1 });
	assert.equal(page.agents[0].activeVersion, 1);
	assert.equal(page.agents[0].draft.datasetId, page.datasets[0].id);
	assert.equal(page.agents[0].versions[0].config.datasetId, page.datasets[1].id);
	assert.equal(page.trials[1].config.datasetId, page.datasets[1].id);
	assert.equal(page.datasets[1].rows[0].内容, "1");
	assert.deepEqual(await new StudioStore(profile, cwd).read(), page);
	await assert.rejects(store.record(page.revision, { ...page.trials[0], id: randomUUID(), version: 1 }), rejects(409));
	await assert.rejects(store.change(page.revision, { kind: "activate", agentId, version: 3 }), rejects(400));
});

test("rejects reserved fields, ambiguous mapping, hidden labels, unknown datasets and extra credentials", async (t) => {
	const { store } = await fixture(t);
	for (const invalid of [
		{ ...dataset, fields: [] },
		{ ...dataset, rows: [] },
		{ ...dataset, rows: [{ 内容: "test" }] },
		{ ...dataset, fields: [dataset.fields[0], dataset.fields[0]] },
		{ ...dataset, rows: [{ 内容: "a", 等级: "b", unexpected: "x" }] },
		{ ...dataset, rows: [{ 内容: "a".repeat(2001), 等级: "b" }] },
		{ ...dataset, fields: [{ name: "constructor", role: "input" }], rows: [{ constructor: "x" }] },
	])
		await assert.rejects(store.change("0", { kind: "import", dataset: invalid }), rejects(400));
	const page = await store.change("0", { kind: "import", dataset });
	const current = { ...draft, datasetId: page.datasets[0].id, mapping: [{ field: "内容", alias: "value" }] };
	for (const invalid of [
		{ ...current, datasetId: randomUUID() },
		{ ...current, model: { provider: "x", id: "y", apiKey: "fake" } },
		{ ...current, tool: "bash" },
		{ ...current, timeoutSeconds: 121 },
		{ ...current, maxOutputChars: 15 },
		{ ...current, mapping: [{ field: "等级", alias: "x" }] },
		{ ...current, mapping: [{ field: "内容", alias: "__proto__" }] },
		{
			...current,
			mapping: [
				{ field: "内容", alias: "x" },
				{ field: "内容", alias: "y" },
			],
		},
	])
		await assert.rejects(store.change(page.revision, { kind: "save", agentId: null, draft: invalid }), rejects(400));
	assert.deepEqual(await store.read(), page);
});

test("only one concurrent writer wins and foreign workspaces and profiles see no data", async (t) => {
	const { store, cwd, profile, root, dir } = await fixture(t);
	const input = { kind: "import", dataset };
	const initial = await store.read();
	const writes = await Promise.allSettled([
		store.change(initial.revision, input),
		new StudioStore(profile, cwd).change(initial.revision, input),
	]);
	assert.equal(writes.filter((item) => item.status === "fulfilled").length, 1);
	for (const result of writes) if (result.status === "rejected") assert.ok(rejects(409)(result.reason));
	await assert.rejects(store.change(initial.revision, input), rejects(409));
	assert.deepEqual(await new StudioStore(profile, root).read(), initial);
	assert.deepEqual(await new StudioStore(join(root, "other"), cwd).read(), initial);
	const alias = join(root, "alias");
	await symlink(cwd, alias, "junction");
	assert.deepEqual(await new StudioStore(profile, alias).read(), await store.read());
	const [name] = await readdir(dir);
	const path = join(dir, name);
	const revision = (await store.read()).revision;
	await writeFile(path, "{broken");
	await assert.rejects(store.read(), rejects(500));
	await assert.rejects(store.change(revision, input), rejects(500));
	assert.equal(await readFile(path, "utf8"), "{broken");
});

test("directory junctions cannot redirect profile data", async (t) => {
	const { store, profile, cwd, dir } = await fixture(t);
	await mkdir(profile);
	await symlink(cwd, dir, "junction");
	await assert.rejects(store.read(), rejects(500));
	await assert.rejects(store.change("0", { kind: "import", dataset }), rejects(500));
	assert.deepEqual(await readdir(cwd), []);
});
