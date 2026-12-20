// Exercise persistent chain versions, run checkpoints and retention with a shared workspace.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { retainChainRuns } from "../src/studio/chain-store.ts";
import { StudioStore } from "../src/studio/store.ts";
import type { ChainRun, ChainSpec } from "../src/studio/types.ts";

async function fixture(t: TestContext) {
	const root = await mkdtemp(join(tmpdir(), "studio-chain-store-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const profile = join(root, "profile");
	const store = new StudioStore(profile, root);
	let page = await store.change("0", {
		kind: "import",
		dataset: {
			name: "tickets",
			fields: [
				{ name: "title", role: "input" },
				{ name: "priority", role: "answer" },
			],
			rows: [{ title: "crash", priority: "P1" }],
		},
	});
	page = await store.change(page.revision, {
		kind: "save",
		agentId: null,
		draft: {
			name: "triage",
			instructions: "classify",
			model: null,
			inputFormat: "json",
			outputFormat: "text",
			tool: "none",
			maxOutputChars: 64,
			timeoutSeconds: 10,
			datasetId: page.datasets[0].id,
			mapping: [{ field: "title", alias: "issue" }],
		},
	});
	const agentId = page.agents[0].id;
	page = await store.change(page.revision, { kind: "publish", agentId });
	const spec: ChainSpec = {
		name: "工单复核",
		steps: [{ agentId, version: 1, previousAlias: "", confirmAfter: true, onFailure: "pause" }],
		rule: { kind: "classification", key: "", answer: "priority" },
	};
	page = await store.publishChain(page.revision, spec);
	const chain = page.chains?.[0];
	assert.ok(chain);
	const run: ChainRun = {
		id: randomUUID(),
		chainId: chain.id,
		startedAt: Date.now(),
		row: 0,
		status: "running",
		next: 0,
		attempts: [],
		approvals: [],
	};
	return { store, peer: new StudioStore(profile, root), spec, page, chain, run, directory: join(profile, "studio") };
}

test("templates pin versions and reject invalid step, score and sample references", async (t) => {
	const { store, spec, page, chain, run } = await fixture(t);
	const step = spec.steps[0];
	for (const steps of [
		[],
		Array.from({ length: 11 }, () => step),
		[{ ...step, version: 2 }],
		[{ ...step, previousAlias: "issue" }],
		[step, { ...step, previousAlias: "unknown" }],
	]) {
		await assert.rejects(store.publishChain(page.revision, { ...spec, steps }), { status: 400 });
	}
	await assert.rejects(
		store.publishChain(page.revision, { ...spec, rule: { kind: "classification", key: "", answer: "title" } }),
		{ status: 400 },
	);
	for (const invalid of [
		{ row: 1 },
		{ next: 2 },
		{ chainId: randomUUID() },
		{ approvals: [1] },
		{ approvals: [0, 0] },
	]) {
		await assert.rejects(store.saveChainRun(page.revision, { ...run, ...invalid }), { status: 400 });
	}
	assert.deepEqual(await store.read(), page);
	const second = await store.publishChain(page.revision, {
		...spec,
		steps: [step, { ...step, previousAlias: "issue" }],
	});
	assert.equal(second.chains?.[0].version, 2);
	assert.notEqual(second.chains?.[0].id, chain.id);
	assert.deepEqual(second.chains?.[1], chain);
	const started = await store.saveChainRun(second.revision, run);
	assert.equal(started.chainRuns?.[0].chainId, chain.id);
});

test("one peer can approve a waiting run and its terminal record cannot be replaced", async (t) => {
	const { store, peer, page, run } = await fixture(t);
	const started = await store.saveChainRun(page.revision, run);
	await assert.rejects(peer.saveChainRun(page.revision, run), { status: 409 });
	await assert.rejects(store.saveChainRun(started.revision, { ...run, startedAt: run.startedAt + 1 }), {
		status: 409,
	});
	const waiting: ChainRun = {
		...run,
		status: "waiting",
		next: 1,
		attempts: [{ step: 0, startedAt: Date.now(), durationMs: 2, status: "succeeded", output: "P1" }],
	};
	const checkpoint = await store.saveChainRun(started.revision, waiting);
	assert.deepEqual((await peer.read()).chainRuns, [waiting]);
	const approved: ChainRun = { ...waiting, status: "running", approvals: [0] };
	const writes = await Promise.allSettled([
		store.saveChainRun(checkpoint.revision, approved),
		peer.saveChainRun(checkpoint.revision, approved),
	]);
	assert.equal(writes.filter((result) => result.status === "fulfilled").length, 1);
	for (const result of writes) if (result.status === "rejected") assert.equal(result.reason.status, 409);
	const finished: ChainRun = {
		...approved,
		status: "succeeded",
		result: "P1",
		score: { kind: "correct", expected: "P1", actual: "P1" },
	};
	const saved = await store.saveChainRun((await peer.read()).revision, finished);
	await assert.rejects(peer.saveChainRun(saved.revision, run), { status: 409 });
	assert.deepEqual((await peer.read()).chainRuns, [finished]);
});

test("reopening rejects skipped gates, fabricated results and inconsistent retry checkpoints", async (t) => {
	const { store, peer, page, spec, run, directory } = await fixture(t);
	const published = await store.publishChain(page.revision, { ...spec, steps: [spec.steps[0], spec.steps[0]] });
	const chainId = published.chains?.[0].id;
	assert.ok(chainId);
	const started = await store.saveChainRun(published.revision, { ...run, chainId });
	const success = { step: 0, startedAt: Date.now(), durationMs: 1, status: "succeeded" as const, output: "P1" };
	const waiting: ChainRun = { ...run, chainId, status: "waiting", next: 1, attempts: [success] };
	const saved = await store.saveChainRun(started.revision, waiting);
	const path = join(directory, (await readdir(directory))[0]);
	const raw = await readFile(path, "utf8");
	const envelope: { format: number; workspace: string } = JSON.parse(raw);
	const completed = {
		...waiting,
		status: "succeeded",
		next: 2,
		approvals: [0, 1],
		attempts: [success, { ...success, step: 1 }],
		result: "P1",
		score: { kind: "correct", actual: "P1", expected: "P1" },
	};
	for (const change of [
		{ ...waiting, status: "paused" },
		{ ...waiting, status: "retry" },
		{ ...waiting, approvals: [0] },
		{ ...waiting, attempts: [] },
		{ ...waiting, result: "P1" },
		{ ...completed, approvals: [1] },
		{ ...completed, approvals: [1, 0] },
		{ ...completed, attempts: [success, success] },
		{ ...completed, result: "P0" },
		{ ...completed, score: undefined },
		{ ...completed, score: { ...completed.score, kind: "wrong" } },
	]) {
		await writeFile(path, JSON.stringify({ ...envelope, page: { ...saved, chainRuns: [change] } }));
		await assert.rejects(peer.read(), { status: 500 });
	}
	await writeFile(path, raw);
	assert.deepEqual(await peer.read(), saved);
	await assert.rejects(
		store.saveChainRun(saved.revision, {
			...waiting,
			status: "running",
			approvals: [0],
			attempts: [{ ...success, output: "changed" }],
		}),
		{ status: 409 },
	);
	await assert.rejects(store.saveChainRun(saved.revision, { ...run, chainId }), { status: 409 });
	const cancelled = await store.saveChainRun(saved.revision, { ...waiting, status: "cancelled" });
	assert.deepEqual(await peer.read(), cancelled);
});

test("a retry must leave enough attempts to finish the remaining steps", async (t) => {
	const { store, peer, page, spec, run } = await fixture(t);
	const published = await store.publishChain(page.revision, { ...spec, steps: [spec.steps[0], spec.steps[0]] });
	const chainId = published.chains?.[0].id;
	assert.ok(chainId);
	const failure = {
		step: 0,
		startedAt: Date.now(),
		durationMs: 1,
		status: "failed" as const,
		output: "",
		error: "timeout",
	};
	const retries: ChainRun = { ...run, chainId, status: "retry", attempts: Array.from({ length: 28 }, () => failure) };
	const checkpoint = await store.saveChainRun(published.revision, retries);
	const exhausted = { ...retries, attempts: [...retries.attempts, failure] };
	await assert.rejects(peer.saveChainRun(checkpoint.revision, exhausted), { status: 400 });
	const final = await store.saveChainRun(checkpoint.revision, { ...exhausted, status: "failed" });
	assert.deepEqual(await peer.read(), final);
});

test("history keeps resumable runs ahead of older completed records under both limits", async (t) => {
	const { run } = await fixture(t);
	const active: ChainRun[] = [
		run,
		{ ...run, id: randomUUID(), status: "waiting" },
		{ ...run, id: randomUUID(), status: "retry" },
		{ ...run, id: randomUUID(), status: "paused" },
	];
	const history = Array.from({ length: 100 }, (): ChainRun => ({ ...run, id: randomUUID(), status: "cancelled" }));
	assert.deepEqual(retainChainRuns([...history, ...active], 1024 * 1024), [...history.slice(0, 96), ...active]);
	const bytes = Buffer.byteLength(JSON.stringify([history[0], ...active]));
	assert.deepEqual(retainChainRuns([...history, ...active], bytes), [history[0], ...active]);
	assert.equal(retainChainRuns([...history, ...active], bytes - 1), undefined);
});
