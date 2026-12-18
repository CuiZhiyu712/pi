// Single-use approvals must survive concurrent tabs, delayed timers and aborted runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ApprovalGate } from "../src/approval.ts";

const command = { kind: "command", cwd: ".", target: "node -v", preview: "", toolCallId: "tool" } as const;

test("overlap, stale decisions and replay never authorize another command", async () => {
	let events = 0;
	const gate = new ApprovalGate(() => events++);
	const controller = new AbortController();
	const first = gate.request("one", command, controller.signal);
	const active = gate.pending;
	assert.ok(active);
	assert.equal(await gate.request("two", command, controller.signal), "denied");
	assert.equal(gate.pending, active);
	assert.equal(gate.decide("stale", "approved"), false);
	assert.equal(gate.decide(active.id, "approved"), true);
	assert.equal(await first, "approved");
	const second = gate.request("two", command, controller.signal);
	assert.equal(gate.decide(active.id, "approved"), false);
	controller.abort();
	assert.equal(await second, "cancelled");
	assert.equal(await gate.request("three", command, controller.signal), "cancelled");
	assert.equal(gate.pending, undefined);
	assert.equal(events, 4);
});

test("the deadline holds even if a browser decision arrives before the timer callback", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
	const gate = new ApprovalGate(() => {});
	const { signal } = new AbortController();
	const first = gate.request("one", command, signal);
	const active = gate.pending;
	assert.ok(active);
	t.mock.timers.setTime(active.expiresAt);
	assert.equal(gate.decide(active.id, "approved"), false);
	assert.equal(await first, "expired");
	const second = gate.request("two", command, signal);
	t.mock.timers.tick(120000);
	assert.equal(await second, "expired");
	assert.equal(gate.pending, undefined);
});
