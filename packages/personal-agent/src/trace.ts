// Read branch-local Pi entries on demand. Never echo arguments, tool output or prompts.
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

const pageSize = 8;

/** Show the newest branch events first, with one-based page numbers. */
export function registerTrace(pi: ExtensionAPI): void {
	pi.registerCommand("trace", {
		description: "查看当前分支的工具、审批和模型用量，使用 /trace [页码]",
		async handler(args, ctx) {
			const input = args.trim() || "1";
			if (!/^[1-9]\d*$/.test(input)) {
				ctx.ui.notify("用法 /trace [正整数页码]", "warning");
				return;
			}
			const page = Number(input);
			const branch = ctx.sessionManager.getBranch();
			const rows = events(branch);
			if (!rows.length) {
				ctx.ui.notify("当前分支暂无执行记录。", "info");
				return;
			}
			const pages = Math.ceil(rows.length / pageSize);
			if (page > pages) {
				ctx.ui.notify(`当前分支共 ${pages} 页，请输入 /trace 1 至 /trace ${pages}。`, "warning");
				return;
			}
			const start = (page - 1) * pageSize;
			const lines = [`分支 ${label(branch.at(-1)?.id)} · 第 ${page}/${pages} 页 · 从新到旧`];
			for (const render of rows.slice(start, start + pageSize)) lines.push(render());
			if (page < pages) lines.push(`更早记录 /trace ${page + 1}`);
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}

function events(branch: SessionEntry[]): (() => string)[] {
	const rows: (() => string)[] = [];
	const results = new Set<string>();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "custom" && entry.customType === "personal-agent:approval") {
			rows.push(() => approval(entry.data));
			continue;
		}
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "toolResult") {
			results.add(message.toolCallId);
			rows.push(
				() =>
					`工具 ${label(message.toolName)} #${label(message.toolCallId)} · ${message.isError ? "失败" : "成功"} · ${metrics(message.durationMs, message.usage, "工具结果")}`,
			);
			for (const child of message.nestedCalls?.calls ?? []) {
				rows.push(
					() =>
						`子工具 ${label(child.name)} #${label(child.id)} ← #${label(message.toolCallId)} · ${label(child.status)} · ${metrics(child.durationMs, undefined, "工具结果")}`,
				);
			}
		} else if (message.role === "assistant") {
			for (const call of message.content) {
				if (call.type === "toolCall" && !results.has(call.id)) {
					rows.push(() => `工具 ${label(call.name)} #${label(call.id)} · 未记录结果 · 耗时未知 · 用量未知`);
				}
			}
			results.clear();
			rows.push(
				() =>
					`模型 ${label(message.provider)}/${label(message.model)} · ${label(message.stopReason)} · ${metrics(message.durationMs, message.usage, "模型消息")}`,
			);
		} else if (message.role === "user") results.clear();
	}
	return rows;
}

function label(value: string | undefined): string {
	return truncateToWidth((value || "未知").replace(/[\p{Cc}\p{Cf}]/gu, " "), 64);
}

function metrics(ms: number | undefined, usage: { input: number; output: number } | undefined, source: string): string {
	const duration = ms === undefined ? "耗时未知" : `${ms} ms`;
	const tokens = usage ? `${source}用量 输入 ${usage.input} / 输出 ${usage.output}` : "用量未知";
	return `${duration} · ${tokens}`;
}

function approval(data: unknown): string {
	// Custom entries can be written by other extensions or older versions of the launcher.
	if (!data || typeof data !== "object") return "审批记录不可读";
	const id = "toolCallId" in data && typeof data.toolCallId === "string" ? data.toolCallId : undefined;
	const status = "status" in data && typeof data.status === "string" ? data.status : undefined;
	const decision = "decision" in data && typeof data.decision === "string" ? data.decision : undefined;
	return `审批 #${label(id)} · 决定 ${label(decision)} · 执行 ${label(status)}`;
}
