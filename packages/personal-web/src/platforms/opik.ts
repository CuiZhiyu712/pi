// Maps confirmed native exports to the pinned Opik 2.3.9 REST contract.
import { createHash } from "node:crypto";
import type { OpikConfig } from "./config.ts";
import type { ExportPreview } from "./export-source.ts";

export interface ExportReceipt {
	kind: "confirmed";
	exportId: string;
	traceId: string;
	datasetId: string;
	itemId: string;
	url: string;
}

/** Checks that a persisted receipt matches the IDs this preview deterministically creates. */
export function isExpectedExportReceipt(
	config: OpikConfig,
	exportId: string,
	payload: ExportPreview["payload"],
	receipt: ExportReceipt,
): boolean {
	const first = payload.entries[0];
	if (
		!first ||
		receipt.exportId !== exportId ||
		receipt.url !== config.url ||
		!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(receipt.datasetId)
	)
		return false;
	const time = Date.parse(first.timestamp);
	if (!Number.isFinite(time)) return false;
	const namespace = `${config.workspace}:${config.projectName}:${exportId}`;
	return (
		receipt.traceId === stableId(namespace, time) &&
		receipt.itemId === stableId(`${exportId}:${receipt.datasetId}:item`, time)
	);
}

export class OpikClient {
	private config: OpikConfig;
	constructor(config: OpikConfig) {
		this.config = config;
	}

	/** Probe the actual API without sending conversation data. */
	async health(): Promise<void> {
		const value = await this.get("/datasets?size=1&page=1");
		if (
			!value ||
			typeof value !== "object" ||
			!("content" in value) ||
			!Array.isArray(value.content) ||
			!("page" in value) ||
			value.page !== 1 ||
			!("size" in value) ||
			typeof value.size !== "number" ||
			!Number.isSafeInteger(value.size) ||
			value.size < 0 ||
			value.size !== value.content.length ||
			value.size > 1 ||
			!("total" in value) ||
			typeof value.total !== "number" ||
			!Number.isSafeInteger(value.total) ||
			value.total < 0 ||
			value.total < value.content.length ||
			!("sortable_by" in value) ||
			!Array.isArray(value.sortable_by) ||
			!value.sortable_by.every((field) => typeof field === "string")
		)
			throw new Error("Invalid Opik dataset response");
	}

	/** Reuse deterministic IDs, read before writes, and confirm only after remote reads. */
	async export(preview: ExportPreview): Promise<ExportReceipt> {
		const { payload, exportId } = preview;
		const first = payload.entries[0];
		if (!first) throw new Error("No saved conversation messages to export");
		if (payload.trace.length > 500) throw new Error("Export exceeds the 500-record limit");
		const time = Date.parse(first.timestamp);
		if (!Number.isFinite(time)) throw new Error("Invalid native message timestamp");
		const namespace = `${this.config.workspace}:${this.config.projectName}:${exportId}`;
		const traceId = stableId(namespace, time);
		const metadata = { export_id: exportId, schema_version: payload.schemaVersion, origin: payload.origin };
		const remoteTrace = await this.ensure(`/traces/${traceId}`, "/traces", {
			id: traceId,
			project_name: this.config.projectName,
			name: "Personal Agent session branch",
			start_time: first.timestamp,
			input: { entries: payload.entries },
			output: { trace: payload.trace },
			metadata,
		});
		// The confirmed trace supplies the server's actual project ID for scoped dataset lookup.
		if (
			!remoteTrace ||
			typeof remoteTrace !== "object" ||
			!("project_id" in remoteTrace) ||
			typeof remoteTrace.project_id !== "string"
		)
			throw new Error("Invalid Opik trace project response");
		for (const record of payload.trace) {
			if (record.kind !== "assistant" && record.kind !== "tool") continue;
			const entry = payload.entries.find((item) => item.id === record.entryId);
			if (!entry) throw new Error("Export trace has no native source entry");
			const id = stableId(`${namespace}:${record.id}`, Date.parse(entry.timestamp));
			await this.ensure(`/spans/${id}`, "/spans", {
				id,
				trace_id: traceId,
				project_name: this.config.projectName,
				name: record.name,
				type: record.kind === "tool" ? "tool" : "llm",
				start_time: entry.timestamp,
				input: { text: record.input },
				output: { text: record.output },
				metadata: {
					...metadata,
					native_entry_id: record.entryId,
					tool_call_id: record.toolCallId,
					result_entry_id: record.resultEntryId,
					status: record.status,
					error: record.error,
					recorded_duration_ms: record.durationMs,
					start_time_source: "native_message_timestamp",
					end_time_source: "unknown",
				},
				...(record.inputTokens === undefined && record.outputTokens === undefined
					? {}
					: {
							usage: {
								...(record.inputTokens === undefined ? {} : { prompt_tokens: record.inputTokens }),
								...(record.outputTokens === undefined ? {} : { completion_tokens: record.outputTokens }),
							},
						}),
			});
		}
		const datasetId = await this.dataset(remoteTrace.project_id);
		const itemId = stableId(`${exportId}:${datasetId}:item`, time);
		const path = `/datasets/items/${itemId}`;
		if (!(await this.get(path, true))) {
			await this.send("PUT", "/datasets/items", {
				dataset_id: datasetId,
				items: [
					{
						id: itemId,
						source: "trace",
						trace_id: traceId,
						data: { export_id: exportId, payload },
					},
				],
			});
		}
		const item = await this.confirm(path);
		if (
			!item ||
			typeof item !== "object" ||
			!("id" in item) ||
			item.id !== itemId ||
			!("source" in item) ||
			item.source !== "trace" ||
			!("trace_id" in item) ||
			item.trace_id !== traceId ||
			!("dataset_id" in item) ||
			item.dataset_id !== datasetId ||
			!("data" in item) ||
			!item.data ||
			typeof item.data !== "object" ||
			!("export_id" in item.data) ||
			item.data.export_id !== exportId
		)
			throw new Error("Opik dataset item did not confirm the export ID");
		return { kind: "confirmed", exportId, traceId, datasetId, itemId, url: this.config.url };
	}

	private async dataset(projectId: string): Promise<string> {
		for (let page = 1; page <= 100; page++) {
			const value = await this.get(
				`/datasets?name=${encodeURIComponent(this.config.datasetName)}&project_id=${encodeURIComponent(projectId)}&size=100&page=${page}`,
			);
			// Opik response JSON is a wire boundary, not a trusted SDK object.
			if (!value || typeof value !== "object" || !("content" in value) || !Array.isArray(value.content))
				throw new Error("Invalid Opik dataset response");
			for (const row of value.content) {
				if (
					row &&
					typeof row === "object" &&
					"name" in row &&
					row.name === this.config.datasetName &&
					"project_id" in row &&
					row.project_id === projectId &&
					"id" in row &&
					typeof row.id === "string"
				)
					return row.id;
			}
			if (value.content.length < 100) break;
			if (page === 100) throw new Error("Opik dataset lookup exceeds 100 pages");
		}
		const id = stableId(`${this.config.workspace}:${projectId}:${this.config.datasetName}`, Date.UTC(2026, 0, 1));
		await this.ensure(`/datasets/${id}`, "/datasets", {
			id,
			name: this.config.datasetName,
			project_name: this.config.projectName,
		});
		return id;
	}

	private async ensure(path: string, collection: string, body: object): Promise<unknown> {
		const existing = await this.get(path, true);
		if (existing) return existing;
		await this.send("POST", collection, body);
		return await this.confirm(path);
	}

	private async confirm(path: string): Promise<unknown> {
		for (let attempt = 0; attempt < 10; attempt++) {
			const value = await this.get(path, true);
			if (value) return value;
			await new Promise<void>((done) => setTimeout(done, 100));
		}
		throw new Error("Opik has not confirmed the write; retry with the same preview");
	}

	private async get(path: string, missing = false): Promise<unknown> {
		const response = await this.fetch("GET", path);
		if (missing && response.status === 404) {
			await response.body?.cancel();
			return null;
		}
		if (!response.ok) {
			await response.body?.cancel();
			throw new Error(`Opik HTTP ${response.status}`);
		}
		const chunks: Buffer[] = [];
		let size = 0;
		const reader = response.body?.getReader();
		try {
			if (reader) {
				while (true) {
					const chunk = await reader.read();
					if (chunk.done) break;
					size += chunk.value.byteLength;
					if (size > 4 * 1024 * 1024) {
						try {
							await reader.cancel();
						} catch {
							// Keep the size violation as the reported error if cancellation also fails.
						}
						throw new Error("Opik response exceeds the size limit");
					}
					chunks.push(Buffer.from(chunk.value));
				}
			}
		} finally {
			reader?.releaseLock();
		}
		const body = Buffer.concat(chunks).toString("utf8");
		try {
			return JSON.parse(body) as unknown;
		} catch {
			throw new Error("Invalid Opik JSON response");
		}
	}

	private async send(method: "POST" | "PUT", path: string, body: object): Promise<void> {
		const response = await this.fetch(method, path, body);
		await response.body?.cancel();
		if (!response.ok && response.status !== 409)
			throw new Error(`Opik HTTP ${response.status}; retry with the same preview`);
	}

	private async fetch(method: string, path: string, body?: object): Promise<Response> {
		try {
			return await fetch(`${this.config.url}/api/v1/private${path}`, {
				method,
				headers: { "content-type": "application/json", "Comet-Workspace": this.config.workspace },
				...(body ? { body: JSON.stringify(body) } : {}),
				signal: AbortSignal.timeout(5000),
				redirect: "manual",
			});
		} catch {
			throw new Error("Opik is unavailable or timed out; retry with the same preview");
		}
	}
}

function stableId(key: string, time: number): string {
	// Opik validates UUIDv7; native timestamp supplies its time bits and content supplies stable entropy.
	const bytes = createHash("sha256").update(key).digest().subarray(0, 16);
	bytes.writeUIntBE(time, 0, 6);
	bytes[6] = (bytes[6] & 0x0f) | 0x70;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	const hex = bytes.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
