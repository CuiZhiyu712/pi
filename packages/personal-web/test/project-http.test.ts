// Real loopback host, isolated profile and a local provider for project lifecycle tests.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { parseProjectConfig } from "../src/project-config.ts";
import { startServer } from "../src/server.ts";
import { WorkbenchService } from "../src/service.ts";

async function fixture(t: TestContext, workspace: "direct" | "junction" = "direct") {
	const root = await mkdtemp(join(tmpdir(), "project-api-"));
	const agentDir = join(root, "profile");
	const cwd = join(root, "work");
	const requests: string[] = [];
	const provider = createServer(async (request, response) => {
		let body = "";
		for await (const chunk of request) body += chunk;
		requests.push(body);
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end(
			'data: {"id":"fake","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
		);
	});
	await new Promise<void>((done) => provider.listen(0, "127.0.0.1", done));
	const address = provider.address();
	assert.ok(address && typeof address !== "string");
	await Promise.all([mkdir(agentDir), mkdir(cwd)]);
	const settings = join(agentDir, "settings.json");
	await writeFile(settings, JSON.stringify({ defaultProvider: "test-project", defaultModel: "first" }));
	await writeFile(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				"test-project": {
					baseUrl: `http://127.0.0.1:${address.port}/v1`,
					api: "openai-completions",
					apiKey: "private-example",
					models: [{ id: "first" }, { id: "second" }],
				},
			},
		}),
	);
	const alias = join(root, "alias");
	if (workspace === "junction") await symlink(cwd, alias, "junction");
	const service = await WorkbenchService.create({ agentDir, cwd: workspace === "junction" ? alias : cwd });
	const host = await startServer({ service, port: 0 });
	t.after(async () => {
		await host.close();
		provider.closeAllConnections();
		await new Promise<void>((done) => provider.close(() => done()));
		await rm(root, { recursive: true, force: true });
	});
	const url = `${host.url}/api/project`;
	const post = (input: unknown, origin = host.url) =>
		fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json", origin },
			body: JSON.stringify(input),
		});
	const read = async () => {
		const result = await fetch(url);
		assert.equal(result.status, 200);
		assert.equal(result.headers.get("cache-control"), "no-store");
		const config = parseProjectConfig(await result.json());
		assert.ok(config);
		return config;
	};
	const send = async () => {
		assert.equal(service.snapshot().selectedModel?.provider, "test-project");
		service.prompt("hello");
		await new Promise<void>((done) => {
			const unsubscribe = service.subscribe(() => {
				if (service.snapshot().isStreaming) return;
				unsubscribe();
				done();
			});
		});
		assert.equal(service.snapshot().run.kind, "succeeded");
		const body = requests.at(-1);
		assert.ok(body);
		return body;
	};
	return { service, read, post, requests, send, settings, origin: host.url };
}

test(
	"saved checks require separate same-origin approvals and stop on refusal or abort",
	{ timeout: 30000 },
	async (t) => {
		const { service, requests, origin, read } = await fixture(t, "junction");
		const initial = await read();
		const { revision } = await service.projects.save({ ...initial, checks: ["node -v", "node -v", "echo skipped"] });
		const submit = async (path: string, body: unknown, site = "same-origin") => {
			const response = await fetch(origin + path, {
				method: "POST",
				headers: { origin, "content-type": "application/json", "sec-fetch-site": site },
				body: JSON.stringify(body),
			});
			await response.text();
			return response.status;
		};
		const waitFor = async (ready: () => boolean) => {
			if (ready()) return;
			await new Promise<void>((resolve) => {
				const unsubscribe = service.subscribe(() => {
					if (!ready()) return;
					unsubscribe();
					resolve();
				});
			});
		};
		const pending = async () => {
			await waitFor(() => !!service.snapshot().approval || !service.snapshot().isStreaming);
			const request = service.snapshot().approval;
			assert.ok(request, service.snapshot().error ?? "Missing approval");
			assert.equal(request.cwd, initial.workspace);
			return request.id;
		};
		const path = "/api/project/checks";
		assert.equal(
			(
				await fetch(origin + path, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ revision }),
				})
			).status,
			403,
		);
		assert.equal(await submit(path, { revision: initial.revision }), 409);
		assert.equal(await submit(path, { revision }), 200);
		const first = { id: await pending(), decision: "approved" };
		assert.equal(await submit("/api/approval", first, "cross-site"), 403);
		assert.equal(await submit("/api/approval", first), 200);
		assert.equal(await submit("/api/approval", first), 409);
		const second = await pending();
		assert.notEqual(second, first.id);
		assert.equal(await submit("/api/approval", { id: second, decision: "denied" }), 200);
		await waitFor(() => !service.snapshot().isStreaming);
		assert.deepEqual(
			service.snapshot().delivery?.checks.map((check) => check.status),
			["passed", "denied", "not_run"],
		);
		assert.equal(await submit(path, { revision }), 200);
		const id = await pending();
		await service.abort();
		assert.equal(await submit("/api/approval", { id, decision: "approved" }), 409);
		assert.deepEqual(
			service.snapshot().delivery?.checks.map((check) => check.status),
			["cancelled", "not_run", "not_run"],
		);
		assert.equal(requests.length, 0);
	},
);

test("project writes reject cross-origin, unknown models, stale drafts and credentials", async (t) => {
	const { read, post, requests } = await fixture(t);
	const initial = await read();
	assert.equal((await post(initial, "https://example.org")).status, 403);
	assert.equal((await post({ ...initial, model: { provider: "missing", id: "missing" } })).status, 400);
	assert.equal((await post({ ...initial, token: "private-example" })).status, 400);
	assert.equal((await post({ ...initial, workspace: "elsewhere" })).status, 409);
	assert.equal((await post({ ...initial, checks: ["npm run check"] })).status, 200);
	assert.equal((await post(initial)).status, 409);
	assert.deepEqual((await read()).checks, ["npm run check"]);
	assert.equal(requests.length, 0);
});

test("defaults apply to new sessions only and conventions survive resume and fork", async (t) => {
	const { service, read, post, requests, send, settings } = await fixture(t);
	const original = await readFile(settings, "utf8");
	const before = service.snapshot();
	const model = { provider: "test-project", id: "second" };
	const response = await post({ ...(await read()), model, conventions: "RULE_ONE", checks: ["DO_NOT_RUN"] });
	assert.equal(response.status, 200);
	assert.ok(!(await response.text()).includes("private-example"));
	assert.equal(service.snapshot(), before);
	assert.equal(requests.length, 0);
	await service.newSession();
	const first = service.snapshot().activeSessionId;
	assert.equal(service.snapshot().selectedModel?.id, "second");
	const prompt = await send();
	assert.ok(prompt.includes("RULE_ONE"));
	assert.ok(!prompt.includes("DO_NOT_RUN"));
	const leaf = service.snapshot().branch.leafId;
	assert.ok(leaf);
	assert.equal((await post({ ...(await read()), model: null, conventions: "RULE_TWO" })).status, 200);
	await service.newSession();
	assert.ok((await send()).includes("RULE_TWO"));
	await service.selectSession(first);
	assert.equal(service.snapshot().selectedModel?.id, "second");
	assert.ok((await send()).includes("RULE_ONE"));
	await service.fork(leaf);
	const fork = await send();
	assert.ok(fork.includes("RULE_ONE"));
	assert.ok(!fork.includes("RULE_TWO"));
	assert.equal(await readFile(settings, "utf8"), original);
});

test("a missing project model requires an explicit selection even after switching sessions", async (t) => {
	const { service, read } = await fixture(t);
	await service.projects.save({ ...(await read()), model: { provider: "test-project", id: "removed" } });
	await service.newSession();
	const session = service.snapshot().activeSessionId;
	assert.equal(service.snapshot().selectedModel, null);
	assert.throws(() => service.prompt("blocked"), /No model/);
	await service.newSession();
	await service.selectSession(session);
	assert.equal(service.snapshot().selectedModel, null);
	await service.setModel("test-project", "first");
	assert.equal(service.snapshot().selectedModel?.id, "first");
});
