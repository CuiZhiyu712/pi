// Customize the personal TUI header while retaining Pi's provider and session footer.
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { ToolControl } from "./control-types.ts";
import { controlledShell, createControlledTools, runShell } from "./controlled-tools.ts";
import { registerTrace } from "./trace.ts";

/** Render a width-safe identity and show setup commands when no model is selected. */
export function renderBrandHeader(width: number, theme: Theme, modelId: string | undefined): string[] {
	const lines = [theme.fg("accent", "Personal Agent") + theme.fg("muted", " — powered by Pi")];
	if (!modelId) lines.push(theme.fg("dim", "No model selected: /login to sign in, /model to choose a model."));
	return lines.map((line) => truncateToWidth(line, width));
}

/** Gate the personal profile's native tools in every mode. Only a local TUI can approve. */
export default function brand(pi: ExtensionAPI): void {
	registerTrace(pi);
	const cwd = realpathSync(process.cwd());
	let context: ExtensionContext | undefined;
	const control: ToolControl = {
		async approve(proposal, signal) {
			if (context?.mode !== "tui" || !context.hasUI) return "denied";
			const title = [
				proposal.kind,
				proposal.cwd,
				proposal.kind === "command" ? "" : proposal.target,
				proposal.preview,
			]
				.filter(Boolean)
				.join("\n")
				.replace(/[\p{Cc}\p{Cf}]/gu, (char) =>
					char === "\n" ? char : `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
				);
			const deadline = Date.now() + 120000;
			const answer = await context.ui.select(title, ["拒绝", "仅允许本次"], {
				timeout: 120000,
				signal,
				blockedKind: "permission",
			});
			if (Date.now() >= deadline) return "expired";
			return answer === "仅允许本次" ? "approved" : "denied";
		},
		record({ proposal, status, exitCode, decision }) {
			const { kind, toolCallId, target } = proposal;
			pi.appendEntry("personal-agent:approval", { kind, toolCallId, target, decision, status, exitCode });
		},
	};
	for (const tool of createControlledTools(cwd, control)) pi.registerTool(tool);
	pi.registerTool(controlledShell(cwd, control, "powershell"));
	pi.on("user_bash", () => ({
		operations: {
			async exec(raw, _cwd, options) {
				const output = await runShell(cwd, raw, randomUUID(), control, options.signal, "bash");
				options.onData(Buffer.from(output));
				return { exitCode: 0 };
			},
		},
	}));
	pi.on("session_start", (_event, ctx) => {
		context = ctx;
		if (ctx.mode !== "tui") return;
		// Pi owns title updates on startup and session rename; piConfig.name supplies the persistent identity.
		ctx.ui.setHeader((_tui, theme) => ({
			render: (width) => renderBrandHeader(width, theme, ctx.model?.id),
			invalidate() {},
		}));
	});
}
