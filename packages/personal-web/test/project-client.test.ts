// Saving project defaults and requesting checks are independent, revision-bound operations.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ProjectPanelController } from "../src/project-client.ts";
import type { ProjectConfig } from "../src/project-config.ts";

const initial: ProjectConfig = {
	workspace: "/project",
	revision: "0",
	model: null,
	conventions: "",
	checks: [],
};
const draft = {
	model: { provider: "local", id: "group/model" },
	conventions: "使用中文\n保留原格式",
	checks: "  npm run check  \r\n\n node --version\n",
};

test("sends only project settings, preserves a qualified model ID and adopts the saved revision", async () => {
	const calls: string[] = [];
	const writes: ProjectConfig[] = [];
	const controller = new ProjectPanelController(
		() => {},
		async (input, init) => {
			calls.push([init?.method, String(input)].join(" "));
			if (init?.method === "GET") return Response.json(initial);
			const request = JSON.parse(String(init?.body));
			writes.push(request);
			return Response.json({ ...request, revision: "saved" });
		},
	);
	await controller.reload();
	controller.edit(draft);
	await controller.save();
	assert.deepEqual(writes, [{ ...initial, ...draft, checks: ["npm run check", "node --version"] }]);
	assert.equal(controller.config?.revision, "saved");
	assert.equal(controller.draft, undefined);
	assert.match(controller.status, /已保存/);
	assert.deepEqual(calls, ["GET /api/project", "POST /api/project"]);
});

test("navigation, stale writes and failed reloads preserve the draft until a successful explicit reload", async () => {
	let calls = 0;
	const controller = new ProjectPanelController(
		() => {},
		async () => {
			switch (++calls) {
				case 1:
					return Response.json(initial);
				case 2:
					return Response.json({ error: "changed" }, { status: 409 });
				case 3:
					throw new Error("offline");
				default:
					return Response.json({ ...initial, revision: "new" });
			}
		},
	);
	await controller.reload();
	controller.edit(draft);
	controller.activate();
	assert.equal(calls, 1);
	await controller.save();
	assert.ok(controller.conflict);
	assert.equal(controller.draft, draft);
	assert.match(controller.error, /已更改/);
	await controller.save();
	assert.equal(calls, 2);
	await controller.reload();
	assert.equal(controller.draft, draft);
	assert.ok(controller.conflict);
	await controller.reload();
	assert.equal(controller.config?.revision, "new");
	assert.equal(controller.draft, undefined);
	assert.equal(controller.conflict, false);
});

test("rejects excessive lines, command lengths or convention length before sending", async () => {
	let calls = 0;
	const controller = new ProjectPanelController(
		() => {},
		async () => {
			calls++;
			return Response.json(initial);
		},
	);
	await controller.reload();
	for (const invalid of [
		{ checks: "x\n".repeat(21) },
		{ checks: "x".repeat(501) },
		{ conventions: "x".repeat(8001) },
	]) {
		controller.edit({ ...draft, ...invalid });
		await controller.save();
		assert.match(controller.error, /最多/);
	}
	assert.equal(calls, 1);
});

test("a workspace change blocks the prior draft and ignores a late response from the old project", async () => {
	const late = Promise.withResolvers<Response>();
	let calls = 0;
	const controller = new ProjectPanelController(
		() => {},
		async () => {
			if (++calls === 1) return Response.json(initial);
			if (calls === 2) return late.promise;
			return Response.json({ ...initial, workspace: "/next" });
		},
	);
	controller.updateWorkspace(initial.workspace);
	await controller.reload();
	controller.edit(draft);
	controller.updateWorkspace(initial.workspace);
	assert.equal(controller.conflict, false);
	const saving = controller.save();
	controller.updateWorkspace("/next");
	assert.match(controller.error, /工作目录已变化/);
	assert.equal(controller.draft, draft);
	await controller.save();
	assert.equal(calls, 2);
	await controller.reload();
	late.resolve(Response.json({ ...initial, revision: "old" }));
	await saving;
	assert.equal(controller.config?.workspace, "/next");
	assert.equal(controller.conflict, false);
	assert.equal(controller.draft, undefined);
});

test("a pending save excludes duplicate operations and malformed replies do not replace the project", async () => {
	const pending = Promise.withResolvers<Response>();
	let calls = 0;
	const controller = new ProjectPanelController(
		() => {},
		async () => {
			if (++calls === 1) return Response.json(initial);
			return pending.promise;
		},
	);
	await controller.reload();
	controller.edit(draft);
	const saving = controller.save();
	await controller.save();
	await controller.reload();
	assert.equal(calls, 2);
	pending.resolve(Response.json({ ...initial, checks: [12] }));
	await saving;
	assert.match(controller.error, /无法确认/);
	assert.equal(controller.config?.revision, "0");
	assert.equal(controller.draft, draft);
	assert.equal(controller.busy, false);
});

test("only clean saved checks can be requested and only the revision is submitted", async () => {
	const checks = Promise.withResolvers<Response>();
	const requests: unknown[] = [];
	const controller = new ProjectPanelController(
		() => {},
		async (url, init) => {
			if (init?.method === "GET") return Response.json(initial);
			if (url === "/api/project")
				return Response.json({ ...initial, revision: "saved", checks: ["node --version"] });
			requests.push([url, init?.method, JSON.parse(String(init?.body))]);
			return checks.promise;
		},
	);
	await controller.reload();
	assert.equal(controller.canRunChecks, false);
	controller.edit(draft);
	await controller.save();
	assert.equal(controller.canRunChecks, true);
	controller.edit(draft);
	await controller.runChecks();
	await controller.save();
	controller.runBusy = true;
	await controller.runChecks();
	controller.runBusy = false;
	const starting = controller.runChecks();
	await controller.runChecks();
	assert.deepEqual(requests, [["/api/project/checks", "POST", { revision: "saved" }]]);
	checks.resolve(Response.json({ ok: true }));
	await starting;
	assert.match(controller.status, /交付报告/);
});

test("check errors are visible, and switching workspaces invalidates a pending request", async () => {
	const late = Promise.withResolvers<Response>();
	let calls = 0;
	const controller = new ProjectPanelController(
		() => {},
		async (_url, init) => {
			if (init?.method === "GET") return Response.json({ ...initial, revision: "saved", checks: ["demo"] });
			if (++calls === 1) return Response.json({ error: "请重新读取配置" }, { status: 409 });
			return late.promise;
		},
	);
	controller.updateWorkspace(initial.workspace);
	await controller.reload();
	await controller.runChecks();
	assert.equal(controller.error, "请重新读取配置");
	const starting = controller.runChecks();
	controller.updateWorkspace("/next");
	late.resolve(Response.json({ ok: true }));
	await starting;
	assert.equal(controller.canRunChecks, false);
	assert.match(controller.error, /工作目录已变化/);
});
