// Browser-side dataset intake and grant previews.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parseRows, preview, ticketTemplate } from "../src/studio/client.ts";
import type { DatasetVersion } from "../src/studio/types.ts";

test("studio controls have matching HTML tags and unique IDs", async () => {
	const markup = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
	const script = await readFile(new URL("../src/studio/client.ts", import.meta.url), "utf8");
	for (const [, id, tag] of script.matchAll(/\bget\("([^"]+)",\s*"([^"]+)"\)/g)) {
		assert.equal(markup.match(new RegExp(`<${tag}\\b[^>]*\\bid="studio-${id}"`, "g"))?.length, 1, id);
	}
});

test("imports allow varying key order but require bounded rectangular string samples", () => {
	const valid = [
		{ title: "故障", answer: "P1" },
		{ answer: "P2", title: "请求" },
	];
	assert.deepEqual(parseRows(JSON.stringify(valid)), valid);
	for (const bad of [
		null,
		[],
		[null],
		[[]],
		[{}],
		[{ a: "" }, { b: "" }],
		[{ a: 4 }],
		[{ a: "x".repeat(2001) }],
		Array(101).fill({ a: "x" }),
		[Object.fromEntries(Array.from({ length: 21 }, (_, i) => [i, "x"]))],
	]) {
		assert.throws(() => parseRows(JSON.stringify(bad)));
	}
});

test("preview selects one row, uses aliases, and excludes answer and ungranted fields", () => {
	const data: DatasetVersion = {
		id: "set",
		version: 2,
		name: "工单",
		fields: [
			{ name: "title", role: "input" },
			{ name: "answer", role: "answer" },
			{ name: "notes", role: "knowledge" },
		],
		rows: [
			{ title: "故障", answer: "P1", notes: "A" },
			{ title: "请求", answer: "P2", notes: "B" },
		],
	};
	assert.deepEqual(
		preview(
			data,
			[
				{ field: "title", alias: "需求" },
				{ field: "answer", alias: "评分" },
			],
			1,
		),
		{ 需求: "请求" },
	);
});

test("copies of the ticket template share no grants and need no remote provider", () => {
	const a = ticketTemplate();
	a.mapping.push({ field: "title", alias: "title" });
	const b = ticketTemplate();
	assert.deepEqual(b.mapping, []);
	assert.equal(b.model, null);
	assert.equal(b.tool, "none");
});
