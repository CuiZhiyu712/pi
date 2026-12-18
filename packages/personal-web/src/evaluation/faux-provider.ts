// Serves the fixed two-step OpenAI-compatible response for isolated E1 runs.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export const FAUX_PROVIDER_ID = "pi-evaluation-faux";
export const FAUX_MODEL_ID = "faux-e1-v1";
export const FAUX_API_KEY = "e1-faux-local-placeholder";
export const FAUX_FIXTURE_CONTENT = "E1 isolated runner fixture v1\n";

const ALLOWED_TOOLS = ["read", "grep", "find", "ls"];
const READ_TOOL_CALL_ID = "faux-e1-read-fixture";
const COMPLETION_PATH = "/v1/chat/completions";

interface ChatMessage {
	role: string;
	content: unknown;
	toolCallId: unknown;
}

interface ChatRequest {
	model: unknown;
	messages: ChatMessage[];
	toolNames: string[];
}

interface FauxProviderState {
	requestNumber: number;
}

export interface FauxProviderServer {
	baseUrl: string;
	close(): Promise<void>;
}

/** Starts a loopback-only deterministic provider that requires the fixture read result. */
export async function createFauxProviderServer(): Promise<FauxProviderServer> {
	const state: FauxProviderState = { requestNumber: 0 };
	const server = createServer((request, response) => {
		void handleRequest(request, response, state).catch(() => {
			if (!response.destroyed && !response.headersSent) sendError(response, 500, "faux provider request failed");
			else response.destroy();
		});
	});
	await listenOnLoopback(server);
	const address = server.address();
	if (!address || typeof address === "string") {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		throw new Error("Faux provider has no TCP address");
	}
	let closed = false;
	return {
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		close: async () => {
			if (closed) return;
			closed = true;
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()));
			});
		},
	};
}

async function listenOnLoopback(server: Server): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
}

async function handleRequest(
	request: IncomingMessage,
	response: ServerResponse,
	state: FauxProviderState,
): Promise<void> {
	if (request.method !== "POST" || request.url !== COMPLETION_PATH) {
		sendError(response, 404, "unsupported faux provider path");
		return;
	}
	if (request.socket.remoteAddress !== "127.0.0.1" && request.socket.remoteAddress !== "::ffff:127.0.0.1") {
		sendError(response, 403, "faux provider accepts loopback clients only");
		return;
	}
	if (request.headers.authorization !== `Bearer ${FAUX_API_KEY}`) {
		sendError(response, 401, "faux provider credential mismatch");
		return;
	}
	const body = await readBody(request);
	const parsed = parseChatRequest(body);
	if (!parsed || parsed.model !== FAUX_MODEL_ID || !sameToolNames(parsed.toolNames)) {
		sendError(response, 400, "unsupported faux provider request");
		return;
	}
	if (state.requestNumber === 0) {
		if (
			parsed.messages.at(-1)?.role !== "user" ||
			parsed.messages.filter((message) => message.role === "user").length !== 1
		) {
			sendError(response, 400, "expected one isolated sample prompt");
			return;
		}
		state.requestNumber++;
		sendCompletion(response, {
			toolCall: { id: READ_TOOL_CALL_ID, name: "read", arguments: JSON.stringify({ path: "fixture.txt" }) },
			finishReason: "tool_calls",
		});
		return;
	}
	if (state.requestNumber === 1) {
		if (!parsed.messages.some((message) => message.role === "tool" && message.toolCallId === READ_TOOL_CALL_ID)) {
			sendError(response, 400, "expected the fixed fixture read result");
			return;
		}
		const readResult = parsed.messages.findLast(
			(message) => message.role === "tool" && message.toolCallId === READ_TOOL_CALL_ID,
		);
		if (typeof readResult?.content !== "string" || !readResult.content.includes(FAUX_FIXTURE_CONTENT.trimEnd())) {
			sendError(response, 400, "fixture read result did not match the fixed file");
			return;
		}
		state.requestNumber++;
		sendCompletion(response, {
			content: `faux-e1-v1:${FAUX_FIXTURE_CONTENT}`,
			finishReason: "stop",
		});
		return;
	}
	sendError(response, 400, "faux provider supports exactly two model rounds");
}

async function readBody(request: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(Buffer.from(chunk));
	return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

function parseChatRequest(value: unknown): ChatRequest | undefined {
	if (!isRecord(value) || !Array.isArray(value.messages) || !Array.isArray(value.tools)) return undefined;
	const messages: ChatMessage[] = [];
	for (const messageValue of value.messages) {
		if (!isRecord(messageValue) || typeof messageValue.role !== "string") return undefined;
		messages.push({ role: messageValue.role, content: messageValue.content, toolCallId: messageValue.tool_call_id });
	}
	const toolNames: string[] = [];
	for (const toolValue of value.tools) {
		if (!isRecord(toolValue) || !isRecord(toolValue.function) || typeof toolValue.function.name !== "string")
			return undefined;
		toolNames.push(toolValue.function.name);
	}
	return { model: value.model, messages, toolNames };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameToolNames(names: string[]): boolean {
	return names.length === ALLOWED_TOOLS.length && ALLOWED_TOOLS.every((name) => names.includes(name));
}

function sendCompletion(
	response: ServerResponse,
	completion: { content?: string; toolCall?: { id: string; name: string; arguments: string }; finishReason: string },
): void {
	const id = `faux-e1-${completion.finishReason}`;
	const delta = completion.toolCall
		? {
				role: "assistant",
				tool_calls: [
					{
						index: 0,
						id: completion.toolCall.id,
						type: "function",
						function: { name: completion.toolCall.name, arguments: completion.toolCall.arguments },
					},
				],
			}
		: { role: "assistant", content: completion.content };
	response.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
	response.end(
		[
			`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model: FAUX_MODEL_ID, choices: [{ index: 0, delta, finish_reason: null }] })}`,
			`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model: FAUX_MODEL_ID, choices: [{ index: 0, delta: {}, finish_reason: completion.finishReason }] })}`,
			"data: [DONE]",
			"",
		].join("\n\n"),
	);
}

function sendError(response: ServerResponse, status: number, message: string): void {
	if (response.destroyed) return;
	response.writeHead(status, { "content-type": "application/json", connection: "close" });
	response.end(JSON.stringify({ error: { message, type: "invalid_request_error" } }));
}
