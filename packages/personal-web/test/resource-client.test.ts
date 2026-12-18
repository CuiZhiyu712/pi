// Verify per-resource confirmation and fail-closed handling of uncertain responses.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ResourcePanelController } from "../src/resource-client.ts";
import type { ResourceInfo, ResourcePage } from "../src/resource-types.ts";

const skill: ResourceInfo = {
	id: "review",
	source: "/local/review.md",
	kind: "skill",
	permissions: "发送技能指令",
	enabled: false,
	status: "disabled",
	tools: [],
};
const initial: ResourcePage = { revision: "v1", resources: [skill] };

function fixture(transport: typeof fetch) {
	const controller = new ResourcePanelController(() => {}, transport);
	controller.activate();
	return controller;
}

test("only a confirmed resource and its displayed revision can be submitted once", async () => {
	const posts: unknown[] = [];
	const pending = Promise.withResolvers<Response>();
	const controller = fixture(async (path, init) => {
		assert.equal(path, "/api/resources");
		if (init?.method === "GET") return Response.json(initial);
		posts.push(JSON.parse(String(init?.body)));
		return pending.promise;
	});
	controller.update("host", false);
	await new Promise<void>((resolve) => setImmediate(resolve));
	const item = controller.page?.resources[0];
	assert.ok(item);
	await controller.toggle(item, (message) => {
		assert.match(message, /review\.md/);
		assert.match(message, /发送技能指令/);
		assert.match(message, /所有会话/);
		return false;
	});
	controller.update("host", true);
	await controller.toggle(item, () => true);
	assert.equal(posts.length, 0);
	controller.update("host", false);
	const submission = controller.toggle(item, () => true);
	assert.ok(controller.locked);
	await controller.toggle(item, () => true);
	assert.deepEqual(posts, [{ id: "review", enabled: true, revision: "v1" }]);
	pending.resolve(Response.json({ revision: "v2", resources: [{ ...item, enabled: true, status: "active" }] }));
	await submission;
	assert.equal(controller.locked, false);
	await controller.toggle(item, () => true);
	assert.equal(posts.length, 1);
	const enabled = controller.page?.resources[0];
	assert.ok(enabled);
	await controller.toggle(enabled, () => assert.fail("unexpected enable prompt"));
	assert.deepEqual(posts[1], { id: "review", enabled: false, revision: "v2" });
});

test("disconnect and restart invalidate pending responses and never replay writes", async () => {
	let posts = 0;
	const pending = Promise.withResolvers<Response>();
	const controller = fixture(async (_, init) => {
		if (init?.method === "GET") return Response.json(initial);
		posts++;
		return pending.promise;
	});
	controller.update("first", false);
	await new Promise<void>((resolve) => setImmediate(resolve));
	const item = controller.page?.resources[0];
	assert.ok(item);
	const request = controller.toggle(item, () => true);
	controller.update(undefined, false);
	assert.equal(controller.locked, true);
	controller.update("second", false);
	pending.resolve(Response.json({ revision: "late", resources: [] }));
	await request;
	assert.equal(controller.page?.revision, "v1");
	assert.equal(posts, 1);
});

test("conflicts, invalid status and unknown mutation outcomes require a fresh read", async () => {
	let posts = 0;
	const controller = fixture(async (_, init) => {
		if (init?.method === "GET") return Response.json(initial);
		if (++posts === 1) return Response.json({ error: "stale" }, { status: 409 });
		if (posts === 2) return Response.json({ revision: "v2", resources: [{ ...skill, status: "unexpected" }] });
		throw new Error("connection lost");
	});
	controller.update("host", false);
	await new Promise<void>((resolve) => setImmediate(resolve));
	for (const attempt of [1, 2, 3]) {
		const item = controller.page?.resources[0];
		assert.ok(item);
		await controller.toggle(item, () => true);
		assert.equal(controller.page, undefined);
		assert.match(controller.error, /刷新/);
		await controller.toggle(item, () => true);
		assert.equal(posts, attempt);
		await controller.reload();
	}
});
