// Client decisions are scoped to the operation the user inspected.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ApprovalController } from "../src/delivery-client.ts";
import type { PendingApproval } from "../src/delivery-types.ts";

function command(id: string): PendingApproval {
	return {
		id,
		runId: "run",
		toolCallId: "tool",
		kind: "command",
		target: "node --version",
		preview: "check",
		cwd: "/project",
		expiresAt: Date.now() + 60_000,
	};
}

test("duplicate clicks and same-id snapshots never replay an accepted decision", async () => {
	const sent: unknown[] = [];
	const controller = new ApprovalController(
		() => {},
		async (input, init) => {
			sent.push([input, init?.method, JSON.parse(String(init?.body))]);
			return Response.json({ ok: true });
		},
	);
	controller.update(command("one"));
	const first = controller.decide("approved");
	await controller.decide("denied");
	await first;
	controller.update(command("one"));
	await controller.decide("approved");
	controller.update(command("two"));
	await controller.decide("denied");
	assert.deepEqual(sent, [
		["/api/approval", "POST", { id: "one", decision: "approved" }],
		["/api/approval", "POST", { id: "two", decision: "denied" }],
	]);
});

test("late errors cannot unlock a subsequent decision", async () => {
	const first = Promise.withResolvers<Response>();
	let calls = 0;
	const controller = new ApprovalController(
		() => {},
		async () => {
			if (++calls === 1) return first.promise;
			return Response.json({ ok: true });
		},
	);
	controller.update(command("one"));
	const pending = controller.decide("denied");
	controller.update(command("two"));
	await controller.decide("approved");
	first.resolve(Response.json({ error: "expired" }, { status: 409 }));
	await pending;
	assert.equal(controller.error, "");
	assert.equal(controller.submitted, true);
	assert.equal(controller.pending?.id, "two");
});

test("expired and withdrawn operations are inert, unknown responses are never retried automatically", async () => {
	let calls = 0;
	const controller = new ApprovalController(
		() => {},
		async () => {
			calls++;
			return Response.json({});
		},
	);
	controller.update({ ...command("expired"), expiresAt: Date.now() });
	await controller.decide("approved");
	controller.update(command("withdrawn"));
	controller.update(undefined);
	await controller.decide("approved");
	assert.equal(calls, 0);
	controller.update(command("active"));
	await controller.decide("approved");
	assert.equal(calls, 1);
	assert.match(controller.error, /无法确认/);
	assert.equal(controller.submitted, false);
});
