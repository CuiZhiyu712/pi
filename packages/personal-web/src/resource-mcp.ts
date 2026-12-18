// One explicitly enabled stdio process. Never reconnect or replay a tool request.

import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { McpClient, STATELESS_PROTOCOL_VERSION, StdioTransport, toLlmContent } from "@earendil-works/pi-mcp";
import type { ResourceConnection } from "./resource-types.ts";

/** Start a trusted executable and freeze discovery to the tools available at enable time. */
export async function connectMcp(
	config: { command: string; args: string[] },
	cwd: string,
): Promise<ResourceConnection> {
	const { command, args } = config;
	if (!isAbsolute(command) || (process.platform === "win32" && !/^[a-z]:[\\/].*\.exe$/i.test(command)))
		throw new Error("MCP 需要可执行文件的绝对路径，Windows 仅支持 .exe。");
	if (!(await stat(command)).isFile()) throw new Error("MCP 程序不是文件。");
	await access(command, constants.X_OK);

	const env: Record<string, string> = {};
	for (const name of ["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL"]) {
		const value = process.env[name];
		if (value) env[name] = value;
	}
	const transport = new StdioTransport({
		command,
		args,
		cwd,
		env,
		inheritEnv: false,
		stderr: "pipe",
		maxMessageBytes: 1024 * 1024,
		maxStderrBytes: 4096,
	});
	const client = new McpClient({
		name: "personal-web",
		version: "0.1.0",
		connectTimeoutMs: 10000,
		requestTimeoutMs: 30000,
	});
	let closing: Promise<void> | undefined;
	function close() {
		closing ??= client.close();
		return closing;
	}
	try {
		const server = await client.connect(transport);
		// Stateless MCP can transparently resubmit tools/call. One approval permits one dispatch.
		if (server.protocolVersion === STATELESS_PROTOCOL_VERSION)
			throw new Error("不支持可能自动重试调用的无状态 MCP。");
		if (!server.capabilities.tools) throw new Error("MCP 未提供工具。");
		const listed = await client.listTools({ signal: AbortSignal.timeout(10000) });
		if (client.connectionState !== "connected") throw new Error("MCP 连接已关闭。");
		const names = new Set(listed.map((tool) => tool.name));
		if (!names.size || names.size !== listed.length) throw new Error("MCP 工具列表为空或包含重名项。");
		return {
			tools: listed.map(({ name, description, inputSchema }) => ({
				name,
				description: description ?? "",
				inputSchema,
			})),
			get connected() {
				return client.connectionState === "connected";
			},
			async call(name, input, signal) {
				if (!names.has(name)) throw new Error("未知的 MCP 工具。");
				signal.throwIfAborted();
				const result = await client.callTool(name, input, { signal }).catch(async (error) => {
					// A transport failure or cancellation leaves the server-side result uncertain.
					await close();
					throw error;
				});
				const text = toLlmContent(result)
					.map((part) => (part.type === "text" ? part.text : "[已省略图像]"))
					.join("\n");
				if (result.isError) throw new Error(text || "MCP 工具执行失败。");
				return text;
			},
			close,
		};
	} catch (error) {
		await close();
		throw error;
	}
}
