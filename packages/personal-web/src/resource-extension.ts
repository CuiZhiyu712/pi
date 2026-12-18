// Trusted CommonJS factories execute with full Node privileges. This adapter limits Pi integration, not OS access.
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { compile } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import type { ResourceConnection, ResourceTool } from "./resource-types.ts";

type Call = (args: Record<string, unknown>, signal: AbortSignal) => Promise<string>;
type Shutdown = (event: { type: "session_shutdown"; reason: "reload" }, context: { cwd: string }) => unknown;

/** Load only a user-selected tool factory, without exposing Pi session, shell or nested tool capabilities. */
export async function connectExtension(path: string, cwd: string): Promise<ResourceConnection> {
	const load = createRequire(import.meta.url);
	const id = load.resolve(path);
	const tools: ResourceTool[] = [];
	const calls = new Map<string, Call>();
	const handlers = new Set<Shutdown>();
	const lifetime = new AbortController();
	let registering = true;
	let closing: Promise<void> | undefined;
	function close(): Promise<void> {
		if (closing) return closing;
		lifetime.abort();
		calls.clear();
		delete load.cache[id];
		closing = Promise.resolve().then(async () => {
			const cleanup = [...handlers].reverse();
			handlers.clear();
			let failed = false;
			for (const handler of cleanup) {
				try {
					await handler({ type: "session_shutdown", reason: "reload" }, { cwd });
				} catch {
					failed = true;
				}
			}
			if (failed) throw new Error("扩展清理失败，请检查本地扩展。");
		});
		return closing;
	}
	try {
		delete load.cache[id];
		const factory: unknown = load(id);
		if (typeof factory !== "function") throw new Error("扩展必须导出 CommonJS 工厂函数。");
		await factory({
			registerTool(tool: unknown) {
				if (!registering) throw new Error("扩展初始化结束后不能注册工具。");
				register(tool, cwd, tools, calls);
			},
			on(event: unknown, handler: unknown) {
				if (!registering || event !== "session_shutdown" || typeof handler !== "function")
					throw new Error("仅支持 session_shutdown 清理事件。");
				const cleanup: Shutdown = (event, ctx) => handler(event, ctx);
				handlers.add(cleanup);
				return () => handlers.delete(cleanup);
			},
		});
		if (!tools.length) throw new Error("扩展未注册任何工具。");
	} catch (error) {
		registering = false;
		await close();
		throw error;
	}
	registering = false;
	return {
		tools,
		async call(name, args, signal) {
			const run = calls.get(name);
			if (!run) throw new Error("扩展工具不可用。");
			const combined = AbortSignal.any([signal, lifetime.signal]);
			combined.throwIfAborted();
			const result = await run(args, combined);
			combined.throwIfAborted();
			return result;
		},
		close,
	};
}

function register(tool: unknown, cwd: string, tools: ResourceTool[], calls: Map<string, Call>) {
	// The JS registration boundary accepts the direct, text-returning subset of Pi ToolDefinition.
	if (
		!tool ||
		typeof tool !== "object" ||
		!("name" in tool) ||
		typeof tool.name !== "string" ||
		!/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name) ||
		!("description" in tool) ||
		typeof tool.description !== "string" ||
		!("parameters" in tool) ||
		!tool.parameters ||
		typeof tool.parameters !== "object" ||
		!("execute" in tool) ||
		typeof tool.execute !== "function"
	)
		throw new Error("扩展工具定义无效。");
	if ("reachesTools" in tool || "prepareArguments" in tool || ("exposure" in tool && tool.exposure !== "direct"))
		throw new Error("不支持嵌套工具、间接调用或参数改写。");
	const { name, description, parameters, execute } = tool;
	if (calls.has(name)) throw new Error("扩展工具名称重复。");
	const validator = compile(parameters, { formats });
	tools.push({ name, description, inputSchema: parameters });
	calls.set(name, async (args, signal) => {
		if (!validator.check(args)) throw new Error("扩展工具参数不符合声明。");
		const result: unknown = await execute.call(tool, randomUUID(), args, signal, undefined, {
			cwd,
			hasUI: false,
			tools: [],
			async executeTool() {
				throw new Error("不允许嵌套调用工具。");
			},
		});
		if (!result || typeof result !== "object" || !("content" in result) || !Array.isArray(result.content))
			throw new Error("扩展未返回 Pi 工具结果。");
		const text: string[] = [];
		for (const part of result.content as unknown[]) {
			if (
				part &&
				typeof part === "object" &&
				"type" in part &&
				part.type === "text" &&
				"text" in part &&
				typeof part.text === "string"
			)
				text.push(part.text);
		}
		if (!text.length) throw new Error("扩展未返回文本内容。");
		return text.join("\n");
	});
}
