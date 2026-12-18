// Captures allowlisted native conversation content and builds the exact redacted export payload.
import { createHash } from "node:crypto";
import type { SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { redactDiagnostic } from "../errors.ts";
import { Projection } from "../projection.ts";
import type { RunState, TraceRecord } from "../shared.ts";

export type SourceMessage =
	| { role: "user"; text: string }
	| { role: "assistant"; text: string; thinking?: string; toolCalls: { id: string; name: string; input: string }[] }
	| { role: "toolResult"; text: string; toolCallId: string; toolName: string; isError: boolean };

export interface SourceEntry {
	id: string;
	parentId: string | null;
	type: "message";
	timestamp: string;
	message: SourceMessage;
	durationMs?: number;
	inputTokens?: number;
	outputTokens?: number;
}

export interface ExportSource {
	sessionId: string;
	leafId: string | null;
	run: RunState;
	projectionVersion: number;
	entries: readonly SourceEntry[];
	trace: TraceRecord[];
}

export interface ExportTrace extends TraceRecord {
	entryId: string;
	toolCallId?: string;
	resultEntryId?: string;
}

export interface ExportPayload {
	schemaVersion: 1;
	origin: { sessionId: string; leafId: string | null; run: RunState; projectionVersion: number };
	entries: SourceEntry[];
	trace: ExportTrace[];
}

export interface ExportPreview {
	exportId: string;
	payload: ExportPayload;
}

/** Redact configured credential values before a captured source leaves the service boundary. */
export function redactExportSource(source: ExportSource, secretValues: readonly string[]): ExportSource {
	const redact = (text: string): string => {
		return redactText(text, secretValues);
	};
	const run = source.run;
	let redactedRun: RunState;
	switch (run.kind) {
		case "idle":
			redactedRun = { kind: "idle" };
			break;
		case "preparing":
		case "running":
		case "cancelling":
			redactedRun = { kind: run.kind, id: run.id };
			break;
		default:
			redactedRun = { kind: run.kind, id: run.id, ...(run.error === undefined ? {} : { error: redact(run.error) }) };
			break;
	}
	return {
		sessionId: source.sessionId,
		leafId: source.leafId,
		run: redactedRun,
		projectionVersion: source.projectionVersion,
		entries: source.entries.map((entry) => redactEntry(entry, redact)),
		trace: source.trace.map((record) => ({
			...record,
			name: redact(record.name),
			input: redact(record.input),
			output: redact(record.output),
			...(record.error === undefined ? {} : { error: redact(record.error) }),
		})),
	};
}

/** Build the exact redacted transport payload and its once-computed content address. */
export function buildExportPreview(source: ExportSource): ExportPreview {
	const entries = source.entries.map((entry) => redactEntry(entry));
	const links = new Map<string, { entryId: string; toolCallId?: string; resultEntryId?: string }>();
	const pending = new Map<string, { entryId: string; toolCallId?: string; resultEntryId?: string }>();
	for (const entry of entries) {
		links.set(entry.id, { entryId: entry.id });
		switch (entry.message.role) {
			case "assistant":
				pending.clear();
				for (const call of entry.message.toolCalls) {
					const link = { entryId: entry.id, toolCallId: call.id };
					links.set(`${entry.id}:tool:${call.id}`, link);
					pending.set(call.id, link);
				}
				break;
			case "toolResult": {
				const link = pending.get(entry.message.toolCallId);
				if (link) link.resultEntryId = entry.id;
				pending.delete(entry.message.toolCallId);
				break;
			}
		}
	}
	const trace: ExportTrace[] = [];
	for (const record of source.trace) {
		const link = links.get(record.id);
		if (!link) continue;
		trace.push({
			id: record.id,
			...link,
			kind: record.kind,
			turn: record.turn,
			step: record.step,
			name: redactText(record.name),
			status: record.status,
			input: redactText(record.input),
			output: redactText(record.output),
			...(record.error === undefined ? {} : { error: redactText(record.error) }),
			...measurements(record),
		});
	}
	const run = source.run;
	let redactedRun: RunState;
	switch (run.kind) {
		case "idle":
			redactedRun = { kind: "idle" };
			break;
		case "preparing":
		case "running":
		case "cancelling":
			redactedRun = { kind: run.kind, id: run.id };
			break;
		default:
			redactedRun = {
				kind: run.kind,
				id: run.id,
				...(run.error === undefined ? {} : { error: redactText(run.error) }),
			};
			break;
	}
	const payload: ExportPayload = {
		schemaVersion: 1,
		origin: {
			sessionId: source.sessionId,
			leafId: source.leafId,
			run: redactedRun,
			projectionVersion: source.projectionVersion,
		},
		entries,
		trace,
	};
	return { exportId: createHash("sha256").update(JSON.stringify(payload)).digest("hex"), payload };
}

/** Normalize only conversation messages, preserving native ownership without SDK configuration. */
export function captureNativeEntries(native: readonly SessionMessageEntry[]): Pick<ExportSource, "entries" | "trace"> {
	const entries: SourceEntry[] = [];
	const trace: TraceRecord[] = [];
	const pending = new Map<string, TraceRecord>();
	let turn = 0;
	let step = 0;
	for (const entry of native) {
		const message = entry.message;
		const base = { id: entry.id, parentId: entry.parentId, type: "message" as const, timestamp: entry.timestamp };
		switch (message.role) {
			case "user":
			case "assistant": {
				// Reuse the browser allowlist per native message; unlike a UI snapshot this retains the full branch.
				const view = new Projection([message]);
				const chat = view.messages[0];
				if (message.role === "user") {
					turn++;
					step = 0;
					entries.push({ ...base, message: { role: "user", text: chat.text } });
				} else {
					pending.clear();
					entries.push({
						...base,
						...measurements(view.trace[0]),
						message: {
							role: "assistant",
							text: chat.text,
							...(chat.thinking === undefined ? {} : { thinking: chat.thinking }),
							toolCalls: message.content
								.filter((part) => part.type === "toolCall")
								.map((call) => ({
									id: call.id,
									name: call.name,
									input: JSON.stringify(call.arguments, null, 2),
								})),
						},
					});
				}
				let toolIndex = 0;
				const calls =
					message.role === "assistant" ? message.content.filter((part) => part.type === "toolCall") : [];
				for (const record of view.trace) {
					const call = record.kind === "tool" ? calls[toolIndex++] : undefined;
					const normalized = {
						...record,
						id: call ? `${entry.id}:tool:${call.id}` : entry.id,
						turn,
						step: ++step,
					};
					trace.push(normalized);
					if (call) pending.set(call.id, normalized);
				}
				break;
			}
			case "toolResult": {
				const text = message.content
					.filter((part) => part.type === "text")
					.map((part) => part.text)
					.join("\n");
				entries.push({
					...base,
					...(message.durationMs === undefined ? {} : { durationMs: message.durationMs }),
					...(message.usage ? { inputTokens: message.usage.input, outputTokens: message.usage.output } : {}),
					message: {
						role: "toolResult",
						text,
						toolCallId: message.toolCallId,
						toolName: message.toolName,
						isError: message.isError,
					},
				});
				const record = pending.get(message.toolCallId);
				if (record) {
					record.output = text;
					record.status = message.isError ? "failed" : "succeeded";
					if (message.isError) record.error = text;
					if (message.durationMs !== undefined) record.durationMs = message.durationMs;
					if (message.usage) {
						record.inputTokens = message.usage.input;
						record.outputTokens = message.usage.output;
					}
					pending.delete(message.toolCallId);
				}
				break;
			}
		}
	}
	return { entries, trace };
}

function redactEntry(entry: SourceEntry, redact: (text: string) => string = redactText): SourceEntry {
	const message = entry.message;
	let redacted: SourceMessage;
	switch (message.role) {
		case "user":
			redacted = { role: "user", text: redact(message.text) };
			break;
		case "assistant":
			redacted = {
				role: "assistant",
				text: redact(message.text),
				...(message.thinking === undefined ? {} : { thinking: redact(message.thinking) }),
				toolCalls: message.toolCalls.map((call) => ({
					id: call.id,
					name: redact(call.name),
					input: redact(call.input),
				})),
			};
			break;
		case "toolResult":
			redacted = {
				role: "toolResult",
				text: redact(message.text),
				toolCallId: message.toolCallId,
				toolName: redact(message.toolName),
				isError: message.isError,
			};
			break;
	}
	return {
		id: entry.id,
		parentId: entry.parentId,
		type: "message",
		timestamp: entry.timestamp,
		message: redacted,
		...measurements(entry),
	};
}

function measurements(
	record: Pick<TraceRecord, "durationMs" | "inputTokens" | "outputTokens">,
): Pick<TraceRecord, "durationMs" | "inputTokens" | "outputTokens"> {
	return {
		...(record.durationMs === undefined ? {} : { durationMs: record.durationMs }),
		...(record.inputTokens === undefined ? {} : { inputTokens: record.inputTokens }),
		...(record.outputTokens === undefined ? {} : { outputTokens: record.outputTokens }),
	};
}

function redactText(text: string, secretValues: readonly string[] = []): string {
	try {
		// Message and tool text is an untrusted JSON text boundary, even when the enclosing DTO is typed.
		const parsed: unknown = JSON.parse(text);
		return JSON.stringify(redactJson(parsed, secretValues));
	} catch {
		return redactPlainText(text, secretValues);
	}
}

function redactJson(value: unknown, secretValues: readonly string[]): unknown {
	// Only decoded JSON crosses this boundary; SDK configuration is never traversed.
	if (typeof value === "string") return redactPlainText(value, secretValues);
	if (Array.isArray(value)) return value.map((item: unknown) => redactJson(item, secretValues));
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value).map(([key, item]: [string, unknown]) => [
				key,
				/^(authorization|key|api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|secret)$/i.test(key)
					? "[redacted]"
					: redactJson(item, secretValues),
			]),
		);
	}
	return value;
}

function redactPlainText(text: string, secretValues: readonly string[]): string {
	for (const secret of secretValues) text = text.replaceAll(secret, "[redacted]");
	return redactDiagnostic(
		text
			.replace(
				/("(?:authorization|key|api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|secret)"\s*:\s*)"(?:\\.|[^"\\])*"/gi,
				'$1"[redacted]"',
			)
			.replace(
				/((?:^|\n)\s*(?:authorization|key|api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|secret)\s*[:=]\s*)[^\r\n]+/gi,
				"$1[redacted]",
			),
	);
}
