// A decision is bound to one live tool call, never to a path, command or future run.
import { randomUUID } from "node:crypto";
import type { Decision, Proposal } from "personal-agent/dist/control-types.js";
import type { PendingApproval } from "./delivery-types.ts";

const lifetime = 120_000;

export class ApprovalGate {
	private active?: { proposal: PendingApproval; finish: (decision: Decision) => void };
	private readonly notify: () => void;

	constructor(notify: () => void) {
		this.notify = notify;
	}

	get pending(): PendingApproval | undefined {
		return this.active?.proposal;
	}

	/** Reject overlapping requests so a visible approval can never be silently replaced. */
	request(runId: string, proposal: Proposal, signal: AbortSignal): Promise<Decision> {
		if (signal.aborted) return Promise.resolve("cancelled");
		if (this.active) return Promise.resolve("denied");
		return new Promise((resolve) => {
			const finish = (decision: Decision) => {
				if (this.active?.finish !== finish) return;
				clearTimeout(timer);
				signal.removeEventListener("abort", abort);
				this.active = undefined;
				resolve(decision);
				this.notify();
			};
			const abort = () => finish("cancelled");
			const timer = setTimeout(() => finish("expired"), lifetime);
			signal.addEventListener("abort", abort, { once: true });
			this.active = {
				proposal: { ...proposal, id: randomUUID(), runId, expiresAt: Date.now() + lifetime },
				finish,
			};
			this.notify();
		});
	}

	/** Recheck the deadline even if the event loop has not dispatched the timer yet. */
	decide(id: string, decision: "approved" | "denied"): boolean {
		const request = this.active;
		if (!request || request.proposal.id !== id) return false;
		if (Date.now() >= request.proposal.expiresAt) {
			request.finish("expired");
			return false;
		}
		request.finish(decision);
		return true;
	}
}
