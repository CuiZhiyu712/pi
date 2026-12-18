// Projects Pi transcript messages and live events into browser-safe chat and trace records.
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { redactDiagnostic } from "./errors.ts";
import type { ChatMessage, TraceRecord } from "./shared.ts";

type Message = AgentSession["messages"][number];
type ToolOutput = Pick<Extract<Message, { role: "toolResult" }>, "content" | "usage">;

export class Projection {
	private transcript: Message[];
	private tools = new Map<Message, Map<string, Partial<TraceRecord>>>();
	private activeMessage: number | undefined;
	messages: ChatMessage[] = [];
	trace: TraceRecord[] = [];

	constructor(messages: Message[]) {
		this.transcript = [...messages];
		this.rebuild();
	}

	/** Replace temporary events with the authoritative current branch, retaining known measurements. */
	reconcile(messages: AgentSession["messages"]): void {
		this.transcript = [...messages];
		this.activeMessage = undefined;
		for (const [owner, tools] of this.tools) {
			// The SDK shares finalized message objects with agent state; identity avoids guessing across branches.
			if (!messages.includes(owner)) {
				this.tools.delete(owner);
				continue;
			}
			for (const [id, tool] of tools)
				tools.set(id, {
					...(tool.durationMs === undefined ? {} : { durationMs: tool.durationMs }),
					...(tool.inputTokens === undefined ? {} : { inputTokens: tool.inputTokens }),
					...(tool.outputTokens === undefined ? {} : { outputTokens: tool.outputTokens }),
				});
		}
		this.rebuild();
	}

	/** Consume native cumulative message events without duplicating text deltas. */
	apply(event: AgentSessionEvent): void {
		switch (event.type) {
			case "message_start":
				this.activeMessage = this.transcript.length;
				this.transcript.push(event.message);
				break;
			case "message_update":
			case "message_end":
				if (this.activeMessage !== undefined) this.transcript[this.activeMessage] = event.message;
				else this.transcript.push(event.message);
				if (event.type === "message_end") this.activeMessage = undefined;
				break;
			case "tool_execution_start":
				this.toolState(event.toolCallId)?.set(event.toolCallId, {
					status: "running",
					name: event.toolName,
					input: JSON.stringify(event.args, null, 2),
				});
				break;
			case "tool_execution_update":
			case "tool_execution_end": {
				const tools = this.toolState(event.toolCallId);
				// Pi's tool result event is intentionally untyped; this is the SDK result boundary.
				const result = (event.type === "tool_execution_end" ? event.result : event.partialResult) as ToolOutput;
				const rawOutput = result.content
					.filter((part) => part.type === "text")
					.map((part) => part.text)
					.join("\n");
				const failed = event.type === "tool_execution_end" && event.isError;
				const output = failed ? redactDiagnostic(rawOutput) : rawOutput;
				tools?.set(event.toolCallId, {
					...tools.get(event.toolCallId),
					status: event.type === "tool_execution_update" ? "running" : failed ? "failed" : "succeeded",
					output,
					...(failed ? { error: output } : {}),
					...(event.type === "tool_execution_end" && result.usage
						? { inputTokens: result.usage.input, outputTokens: result.usage.output }
						: {}),
					...(event.type === "tool_execution_end" && event.durationMs !== undefined
						? { durationMs: event.durationMs }
						: {}),
				});
				break;
			}
			case "agent_settled":
				this.activeMessage = undefined;
				// Run cancellation cannot prove whether a tool with no recorded result completed.
				for (const tools of this.tools.values())
					for (const [id, tool] of tools)
						if (tool.status === "running") tools.set(id, { ...tool, status: "interrupted" });
				break;
			default:
				return;
		}
		this.rebuild();
	}

	private toolState(toolCallId: string): Map<string, Partial<TraceRecord>> | undefined {
		for (let index = this.transcript.length - 1; index >= 0; index--) {
			const owner = this.transcript[index];
			if (owner.role !== "assistant") continue;
			if (!owner.content.some((part) => part.type === "toolCall" && part.id === toolCallId)) continue;
			let tools = this.tools.get(owner);
			if (!tools) {
				tools = new Map();
				this.tools.set(owner, tools);
			}
			return tools;
		}
		return undefined;
	}

	private rebuild(): void {
		const messages: ChatMessage[] = [];
		const trace: TraceRecord[] = [];
		const pendingTools = new Map<string, TraceRecord>();
		let turn = 0;
		let step = 0;
		for (let index = 0; index < this.transcript.length; index++) {
			const message = this.transcript[index];
			const id = `message:${index}`;
			switch (message.role) {
				case "user": {
					turn++;
					step = 0;
					const text =
						typeof message.content === "string"
							? message.content
							: message.content
									.filter((part) => part.type === "text")
									.map((part) => part.text)
									.join("\n");
					messages.push({ id, role: "user", text });
					trace.push({
						id,
						kind: "user",
						turn,
						step: ++step,
						name: "User",
						status: "succeeded",
						input: text,
						output: "",
					});
					break;
				}
				case "assistant": {
					pendingTools.clear();
					const text = message.content
						.filter((part) => part.type === "text")
						.map((part) => part.text)
						.join("\n");
					const thinking = message.content
						.filter((part) => part.type === "thinking")
						.map((part) => part.thinking)
						.join("\n");
					messages.push({ id, role: "assistant", text, ...(thinking ? { thinking } : {}) });
					trace.push({
						id,
						kind: "assistant",
						turn,
						step: ++step,
						name: `${message.provider}/${message.model}`,
						status:
							this.activeMessage === index
								? "running"
								: message.stopReason === "error"
									? "failed"
									: message.stopReason === "aborted"
										? "cancelled"
										: "succeeded",
						input: "",
						output: text,
						...(message.errorMessage ? { error: redactDiagnostic(message.errorMessage) } : {}),
						...(this.activeMessage === index
							? {}
							: { inputTokens: message.usage.input, outputTokens: message.usage.output }),
						...(message.durationMs === undefined ? {} : { durationMs: message.durationMs }),
					});
					for (const [contentIndex, call] of message.content.entries())
						if (call.type === "toolCall") {
							const record: TraceRecord = {
								id: `tool:${index}:${contentIndex}:${call.id}`,
								kind: "tool",
								turn,
								step: ++step,
								name: call.name,
								status: "interrupted",
								input: JSON.stringify(call.arguments, null, 2),
								output: "",
								...this.tools.get(message)?.get(call.id),
							};
							trace.push(record);
							pendingTools.set(call.id, record);
						}
					break;
				}
				case "toolResult": {
					const record = pendingTools.get(message.toolCallId);
					if (record) {
						pendingTools.delete(message.toolCallId);
						record.output = message.content
							.filter((part) => part.type === "text")
							.map((part) => part.text)
							.join("\n");
						record.status = message.isError ? "failed" : "succeeded";
						if (message.isError) record.output = redactDiagnostic(record.output);
						if (message.durationMs !== undefined) record.durationMs = message.durationMs;
						if (message.usage) {
							record.inputTokens = message.usage.input;
							record.outputTokens = message.usage.output;
						}
						if (message.isError) record.error = record.output;
						else delete record.error;
					}
					break;
				}
			}
		}
		this.messages = messages;
		this.trace = trace.slice(-500);
	}
}
