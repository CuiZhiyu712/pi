import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { type TestContext, test } from "node:test";
import { listDeerflow, readDeerflow } from "../src/studio/deerflow.ts";
import { StudioError } from "../src/studio/store.ts";

const run = {
	runId: "run-1",
	repositoryId: "repo-1",
	status: "COMPLETED",
	stage: "COMPLETED",
	mode: "INTERACTIVE",
	startedAt: "2026-12-19T12:34:00.000Z",
};
const phase = {
	attempt: 1,
	phaseIndex: 0,
	phase: "COMPILE",
	exitCode: 0,
	processOutcome: "EXITED",
	tests: 0,
	failures: 0,
	errors: 0,
	skipped: 0,
};
const content =
	"--- a/A.java\n+++ b/A.java\n@@ -1 +1 @@\n-return 2;\n+return 4;\n+password=PRIVATE\n+// /home/PRIVATE\n";
const metadata = {
	artifactId: "artifact-1",
	runId: run.runId,
	repositoryId: run.repositoryId,
	kind: "PATCH_DIFF",
	version: 2,
	contentBytes: Buffer.byteLength(content),
	sha256: createHash("sha256").update(content).digest("hex"),
	mediaType: "text/x-diff; charset=utf-8",
	downloadUrl: "http://example.invalid/PRIVATE",
};
const config = "PERSONAL_AGENT_DEERFLOW_URL";
async function fixture(t: TestContext) {
	const original = process.env[config];
	const calls: string[] = [];
	const replies: ((res: ServerResponse) => void)[] = [];
	const host = createServer((req, res) => {
		calls.push(`${req.method} ${req.url}`);
		res.setHeader("Content-Type", "application/json;charset=UTF-8");
		const reply = replies.shift();
		if (reply) reply(res);
		else res.writeHead(500).end("PRIVATE");
	});
	await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		if (original === undefined) delete process.env[config];
		else process.env[config] = original;
		host.closeAllConnections();
		await new Promise<void>((resolve) => host.close(() => resolve()));
	});
	const address = host.address();
	assert.ok(address && typeof address !== "string");
	process.env[config] = `http://127.0.0.1:${address.port}`;
	const json = (...items: unknown[]) => {
		for (const item of items) replies.push((res) => res.end(JSON.stringify(item)));
	};
	return { calls, replies, json };
}

test("explicit local target and bounded identifiers only", async (t) => {
	const { calls } = await fixture(t);
	for (const id of ["", "..", "a/b", "%2e", "a?x", "a#foo", "a".repeat(65)])
		await assert.rejects(readDeerflow(id), StudioError);
	for (const origin of [
		"http://127.0.0.1:0",
		"http://127.0.0.1:65536",
		"https://127.0.0.1:80",
		"http://localhost:80",
		"http://127.0.0.1:123@evil",
		"http://127.0.0.1:123/api",
	]) {
		process.env[config] = origin;
		await assert.rejects(listDeerflow(), StudioError);
	}
	delete process.env[config];
	assert.deepEqual(await listDeerflow(), { enabled: false, runs: [] });
	await assert.rejects(readDeerflow(run.runId), StudioError);
	assert.deepEqual(calls, []);
});

test("only fixed GET routes, allowlisted records and verified redacted cumulative diff", async (t) => {
	const { calls, json } = await fixture(t);
	json(
		{ items: [{ ...run, requestSummary: "PRIVATE" }] },
		{ ...run, links: { details: "PRIVATE" }, latestArtifacts: [metadata] },
		[{ ...phase, outputExcerpt: "PRIVATE" }],
		{ metadata, content },
	);
	assert.deepEqual(await listDeerflow(), { enabled: true, runs: [run] });
	const result = await readDeerflow(run.runId);
	assert.deepEqual(result.verification, [phase]);
	assert.match(result.patch ?? "", /return 4/);
	assert.equal(result.patchInfo?.reason, null);
	assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
	assert.deepEqual(calls, [
		"GET /api/engineering-runs?page=0&size=100",
		"GET /api/engineering-runs/run-1/workbench",
		"GET /api/engineering-runs/run-1/verification",
		"GET /api/artifacts/artifact-1/versions/2",
	]);
});

test("absent, oversized, substituted and corrupt patches never return unverified content", async (t) => {
	const { json, calls } = await fixture(t);
	json({ ...run, latestArtifacts: [] }, [], { ...run, latestArtifacts: [{ ...metadata, contentBytes: 4194305 }] }, []);
	assert.equal((await readDeerflow(run.runId)).patchInfo, null);
	assert.match((await readDeerflow(run.runId)).patchInfo?.reason ?? "", /4 MiB/);
	assert.equal(calls.length, 4);
	for (const artifact of [
		{ metadata: { ...metadata, version: 3 }, content },
		{ metadata, content: content.replace("4", "5") },
	]) {
		json({ ...run, latestArtifacts: [metadata] }, [], artifact);
		const result = await readDeerflow(run.runId);
		assert.equal(result.patch, null);
		assert.ok(result.patchInfo?.reason);
	}
});

test("reject mismatched identities, malformed metrics, redirects, streamed overflow and interrupted reads", async (t) => {
	const { json, replies, calls } = await fixture(t);
	json(
		{ ...run, runId: "another", latestArtifacts: [] },
		{ ...run, latestArtifacts: [] },
		[{ ...phase, failures: -1 }],
		{ ...run, latestArtifacts: [{ ...metadata, runId: "another" }] },
		[],
	);
	for (let i = 0; i < 3; i++) await assert.rejects(readDeerflow(run.runId), StudioError);
	replies.push(
		(res) => res.writeHead(302, { location: "/PRIVATE" }).end(),
		(res) => {
			res.write(" ".repeat(1024 * 1024));
			res.end('{"items":[]}');
		},
		(res) => res.end("PRIVATE"),
	);
	for (let i = 0; i < 3; i++)
		await assert.rejects(
			listDeerflow(),
			(error) => error instanceof StudioError && !error.message.includes("PRIVATE"),
		);
	assert.equal(calls.length, 8);
	const pending = Promise.withResolvers<void>();
	replies.push((res) => {
		res.write("{");
		pending.resolve();
	});
	const stop = new AbortController();
	const request = listDeerflow(stop.signal);
	await pending.promise;
	stop.abort();
	await assert.rejects(request, { name: "AbortError" });
});
