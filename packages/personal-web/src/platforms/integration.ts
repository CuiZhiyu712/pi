// Owns explicit previews and durable export attempts independently from the Pi run lock.

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { safeError } from "../errors.ts";
import { ServiceError } from "../service.ts";
import { type OpikConfig, readOpikConfig } from "./config.ts";
import { buildExportPreview, type ExportPayload, type ExportSource } from "./export-source.ts";
import { type ExportReceipt, isExpectedExportReceipt, OpikClient } from "./opik.ts";

export interface PlatformPreview {
	previewId: string;
	target: { url: string; workspace: string; projectName: string; datasetName: string };
	payload: ExportPayload;
}

export interface PlatformStatus {
	kind: "ready" | "disabled" | "unavailable";
	url?: string;
	workspace?: string;
	projectName?: string;
	datasetName?: string;
	error?: string;
}

interface ExportRecord {
	version: 2;
	config: OpikConfig;
	preview: PlatformPreview;
	state: "prepared" | "submitted" | "failed" | "confirmed";
	receipt?: ExportReceipt;
	error?: string;
}

export class OpikIntegration {
	private dir: string;
	private source: () => ExportSource;
	private config: OpikConfig | null;
	private configurationError: string | undefined;
	private pending = new Map<string, Promise<ExportReceipt>>();
	private recordWrites = new Map<string, Promise<void>>();

	constructor(agentDir: string, source: () => ExportSource, config: OpikConfig | null) {
		this.dir = join(agentDir, "platforms", "opik", "exports");
		this.source = source;
		this.config = config;
	}

	/** Load opt-in configuration without making chat startup depend on a platform. */
	static async create(agentDir: string, source: () => ExportSource): Promise<OpikIntegration> {
		try {
			return new OpikIntegration(agentDir, source, await readOpikConfig(agentDir));
		} catch (error) {
			const integration = new OpikIntegration(agentDir, source, null);
			integration.configurationError = safeError(error);
			return integration;
		}
	}

	/** Check the platform on demand, separately from streaming snapshots. */
	async status(): Promise<PlatformStatus> {
		if (!this.config)
			return this.configurationError
				? { kind: "unavailable", error: this.configurationError }
				: { kind: "disabled" };
		const target = this.target();
		try {
			await new OpikClient(this.config).health();
			return { kind: "ready", ...target };
		} catch (error) {
			return { kind: "unavailable", ...target, error: safeError(error) };
		}
	}

	/** Persist the exact server-owned redacted data before offering confirmation. */
	async preview(): Promise<PlatformPreview> {
		const config = this.requireConfig();
		const built = buildExportPreview(this.source());
		if (!built.payload.entries.length) throw new ServiceError(409, "No saved conversation messages to export");
		if (Buffer.byteLength(JSON.stringify(built.payload)) > 2 * 1024 * 1024)
			throw new ServiceError(413, "Export exceeds the 2 MiB limit");
		const preview = { previewId: consentId(config, built.exportId), target: this.target(), payload: built.payload };
		// A content-addressed preview is also the retry key; the native session is never modified.
		await this.save({ version: 2, config, preview, state: "prepared" });
		return preview;
	}

	/** Revalidate source, reuse the persisted preview, and share duplicate submissions. */
	export(previewId: string): Promise<ExportReceipt> {
		if (!/^[a-f0-9]{64}$/.test(previewId)) return Promise.reject(new ServiceError(404, "Unknown preview"));
		const existing = this.pending.get(previewId);
		if (existing) return existing;
		const operation = this.submit(previewId).finally(() => this.pending.delete(previewId));
		this.pending.set(previewId, operation);
		return operation;
	}

	/** Wait for already confirmed user operations when the host shuts down. */
	async settle(): Promise<void> {
		await Promise.allSettled(this.pending.values());
	}

	private async submit(previewId: string): Promise<ExportReceipt> {
		const config = this.requireConfig();
		const stored = await this.load(previewId);
		if (
			stored.config.url !== config.url ||
			stored.config.projectName !== config.projectName ||
			stored.config.datasetName !== config.datasetName ||
			stored.config.workspace !== config.workspace
		)
			throw new ServiceError(409, "Platform configuration changed; create a new preview");
		if (stored.state === "confirmed" && stored.receipt) return stored.receipt;
		const source = this.source();
		// View counters restart with the host; compare the native content using the preview's recorded view version.
		const current = buildExportPreview({
			...source,
			projectionVersion: stored.preview.payload.origin.projectionVersion,
		});
		if (consentId(config, current.exportId) !== previewId)
			throw new ServiceError(409, "Session content changed; create a new preview");
		await this.save({ version: 2, config, preview: stored.preview, state: "submitted" });
		try {
			const receipt = await new OpikClient(config).export({
				exportId: current.exportId,
				payload: stored.preview.payload,
			});
			await this.save({ version: 2, config, preview: stored.preview, state: "confirmed", receipt });
			return receipt;
		} catch (error) {
			await this.save({
				version: 2,
				config,
				preview: stored.preview,
				state: "failed",
				error: safeError(error),
			});
			throw error;
		}
	}

	private requireConfig(): OpikConfig {
		if (!this.config)
			throw new ServiceError(503, this.configurationError ?? "Opik is not configured in the server profile");
		return this.config;
	}

	private target(): PlatformPreview["target"] {
		const { url, workspace, projectName, datasetName } = this.requireConfig();
		return { url, workspace, projectName, datasetName };
	}

	private async save(record: ExportRecord): Promise<void> {
		const id = record.preview.previewId;
		// Serialize same-ID updates so a delayed prepared preview cannot replace a later export state.
		const previous = this.recordWrites.get(id) ?? Promise.resolve();
		const operation = previous
			.catch(() => {})
			.then(async () => {
				const existing = await this.readRecord(id);
				if (
					existing?.state === "confirmed" ||
					(record.state === "prepared" && existing !== null && existing.state !== "prepared")
				)
					return;
				await mkdir(this.dir, { recursive: true });
				const path = join(this.dir, `${id}.json`);
				const temporary = `${path}.${randomUUID()}.tmp`;
				try {
					await writeFile(temporary, JSON.stringify(record), { flag: "wx", mode: 0o600 });
					await rename(temporary, path);
				} finally {
					await rm(temporary, { force: true });
				}
			});
		this.recordWrites.set(id, operation);
		try {
			await operation;
		} finally {
			if (this.recordWrites.get(id) === operation) this.recordWrites.delete(id);
		}
	}

	private async load(id: string): Promise<ExportRecord> {
		const record = await this.readRecord(id);
		if (!record) throw new ServiceError(404, "Unknown preview or invalid saved export record");
		return record;
	}

	private async readRecord(id: string): Promise<ExportRecord | null> {
		let raw: string;
		try {
			raw = await readFile(join(this.dir, `${id}.json`), "utf8");
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
			throw new ServiceError(404, "Unknown preview or invalid saved export record");
		}
		try {
			if (Buffer.byteLength(raw) > 3 * 1024 * 1024) throw new Error();
			// This is a frozen, versioned file format, not a browser-provided payload. Validate it before normalization.
			const value: unknown = JSON.parse(raw);
			if (!validRecord(value, id)) throw new Error();
			const normalized = buildExportPreview({
				...value.preview.payload.origin,
				entries: value.preview.payload.entries,
				trace: value.preview.payload.trace,
			});
			if (consentId(value.config, normalized.exportId) !== id) throw new Error();
			if (
				value.receipt &&
				!isExpectedExportReceipt(value.config, normalized.exportId, normalized.payload, value.receipt)
			)
				throw new Error();
			return {
				version: 2,
				config: value.config,
				preview: { previewId: id, target: value.preview.target, payload: normalized.payload },
				state: value.state,
				...(value.receipt === undefined ? {} : { receipt: value.receipt }),
				...(value.error === undefined ? {} : { error: value.error }),
			};
		} catch {
			throw new ServiceError(404, "Unknown preview or invalid saved export record");
		}
	}
}

function object(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function consentId(config: OpikConfig, exportId: string): string {
	// Consent's version domain prevents old sidecars from shadowing a newly rendered confirmation target.
	return createHash("sha256")
		.update(
			JSON.stringify([
				"personal-agent:opik:export-consent",
				2,
				config.url,
				config.workspace,
				config.projectName,
				config.datasetName,
				exportId,
			]),
		)
		.digest("hex");
}

function validRecord(value: unknown, id: string): value is ExportRecord {
	if (
		!object(value) ||
		value.version !== 2 ||
		!object(value.config) ||
		!object(value.preview) ||
		typeof value.state !== "string" ||
		!["prepared", "submitted", "failed", "confirmed"].includes(value.state)
	)
		return false;
	const config = value.config;
	if (!["url", "projectName", "datasetName", "workspace"].every((key) => typeof config[key] === "string"))
		return false;
	const preview = value.preview;
	if (
		preview.previewId !== id ||
		!object(preview.target) ||
		preview.target.url !== config.url ||
		preview.target.workspace !== config.workspace ||
		preview.target.projectName !== config.projectName ||
		preview.target.datasetName !== config.datasetName ||
		!object(preview.payload)
	)
		return false;
	const payload = preview.payload;
	if (
		payload.schemaVersion !== 1 ||
		!object(payload.origin) ||
		!Array.isArray(payload.entries) ||
		!Array.isArray(payload.trace)
	)
		return false;
	const origin = payload.origin;
	if (
		typeof origin.sessionId !== "string" ||
		(origin.leafId !== null && typeof origin.leafId !== "string") ||
		typeof origin.projectionVersion !== "number" ||
		!object(origin.run)
	)
		return false;
	const run = origin.run;
	if (
		typeof run.kind !== "string" ||
		(run.kind !== "idle" &&
			(!["succeeded", "failed", "cancelled", "interrupted"].includes(run.kind) ||
				typeof run.id !== "string" ||
				(run.error !== undefined && typeof run.error !== "string")))
	)
		return false;
	for (const entry of payload.entries) {
		if (
			!object(entry) ||
			typeof entry.id !== "string" ||
			(entry.parentId !== null && typeof entry.parentId !== "string") ||
			entry.type !== "message" ||
			typeof entry.timestamp !== "string" ||
			!object(entry.message)
		)
			return false;
		const message = entry.message;
		if (typeof message.text !== "string") return false;
		switch (message.role) {
			case "user":
				break;
			case "assistant":
				if (
					(message.thinking !== undefined && typeof message.thinking !== "string") ||
					!Array.isArray(message.toolCalls) ||
					!message.toolCalls.every(
						(call) =>
							object(call) &&
							typeof call.id === "string" &&
							typeof call.name === "string" &&
							typeof call.input === "string",
					)
				)
					return false;
				break;
			case "toolResult":
				if (
					typeof message.toolCallId !== "string" ||
					typeof message.toolName !== "string" ||
					typeof message.isError !== "boolean"
				)
					return false;
				break;
			default:
				return false;
		}
	}
	for (const record of payload.trace) {
		if (
			!object(record) ||
			!["id", "entryId", "name", "input", "output"].every((key) => typeof record[key] === "string") ||
			typeof record.kind !== "string" ||
			!["user", "assistant", "tool", "system"].includes(record.kind) ||
			typeof record.status !== "string" ||
			!["running", "succeeded", "failed", "cancelled", "interrupted"].includes(record.status) ||
			typeof record.turn !== "number" ||
			typeof record.step !== "number"
		)
			return false;
		if (
			!["error", "toolCallId", "resultEntryId"].every(
				(key) => record[key] === undefined || typeof record[key] === "string",
			)
		)
			return false;
		if (
			!["durationMs", "inputTokens", "outputTokens"].every(
				(key) =>
					record[key] === undefined ||
					(typeof record[key] === "number" && Number.isFinite(record[key]) && record[key] >= 0),
			)
		)
			return false;
	}
	if (value.error !== undefined && typeof value.error !== "string") return false;
	if (value.receipt !== undefined) {
		const receipt = value.receipt;
		if (!object(receipt) || receipt.kind !== "confirmed") return false;
		if (!["exportId", "traceId", "datasetId", "itemId", "url"].every((key) => typeof receipt[key] === "string"))
			return false;
	}
	if (value.state === "confirmed" && value.receipt === undefined) return false;
	return true;
}
