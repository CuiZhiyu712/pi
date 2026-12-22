// Workspace pages stay in place while their feature lifecycle follows navigation.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { WorkspaceNavigation, workspacePages } from "../src/workspace-navigation.ts";

test("static shell provides a labeled button and page for every route and only the approved dialogs", async () => {
	const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
	const client = await readFile(new URL("../src/client.ts", import.meta.url), "utf8");
	for (const page of workspacePages) {
		assert.match(html, new RegExp(`<button[^>]*data-page="${page}"[^>]*aria-label="[^"]+"`));
		assert.match(html, new RegExp(`<section[^>]*id="${page}-page"[^>]*data-workspace-page="${page}"`));
	}
	const requiredIds = new Set([...client.matchAll(/\bget\("([^"]+)",\s*"[^"]+"\)/g)].map((match) => match[1]));
	for (const id of requiredIds) assert.match(html, new RegExp(`\\bid="${id}"`), `Missing static id ${id}`);
	const dialogs = [...html.matchAll(/<dialog id="([^"]+)"/g)].map((match) => match[1]);
	assert.deepEqual(dialogs, [
		"rename-dialog",
		"branch-dialog",
		"compact-dialog",
		"delivery-dialog",
		"access-dialog",
		"approval-dialog",
	]);
	assert.doesNotMatch(html, /sidebar-scrim|class="scrim"/);
});

test("conversation is the default workspace page", () => {
	const navigation = new WorkspaceNavigation({}, () => {});

	assert.equal(navigation.currentPage, "conversation");
});

test("page changes deactivate the old feature before rendering and activating the new one", () => {
	const events: string[] = [];
	const navigation = new WorkspaceNavigation(
		{
			"agent-data": {
				activate: () => events.push("activate:agent-data"),
				deactivate: () => events.push("deactivate:agent-data"),
			},
			"ml-data": {
				activate: () => events.push("activate:ml-data"),
				deactivate: () => events.push("deactivate:ml-data"),
			},
		},
		(page) => events.push(`render:${page}`),
	);

	navigation.navigate("agent-data");
	navigation.navigate("ml-data");

	assert.deepEqual(events, [
		"render:agent-data",
		"activate:agent-data",
		"deactivate:agent-data",
		"render:ml-data",
		"activate:ml-data",
	]);
	assert.equal(navigation.currentPage, "ml-data");
});

test("navigating to the active page does not rerender or repeat lifecycle work", () => {
	const events: string[] = [];
	const navigation = new WorkspaceNavigation(
		{ "ml-evaluation": { activate: () => events.push("activate"), deactivate: () => events.push("deactivate") } },
		(page) => events.push(`render:${page}`),
	);

	navigation.navigate("ml-evaluation");
	navigation.navigate("ml-evaluation");

	assert.deepEqual(events, ["render:ml-evaluation", "activate"]);
});
