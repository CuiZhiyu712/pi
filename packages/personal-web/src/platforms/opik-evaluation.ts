// Provides bounded GET-only access to the fixed Opik evaluation endpoints.

import type { EvaluationTarget } from "../evaluation/types.ts";

const requestTimeoutMs = 5000;
const operationTimeoutMs = 60_000;
const requestLimit = 80;
const responseLimitBytes = 4 * 1024 * 1024;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type OpikUuidKind = "dataset" | "project" | "version" | "item" | "run" | "experiment";

/** Groups Opik GETs used by bounded evaluation reads and reconciliation. */
export interface OpikReadOperation {
	readonly target: EvaluationTarget;
	listDatasets(page: number, size: number): Promise<unknown>;
	getDataset(datasetId: string): Promise<unknown>;
	getProject(projectId: string): Promise<unknown>;
	getExperiment(experimentId: string): Promise<unknown | null>;
	listVersions(datasetId: string, page: number, size: number): Promise<unknown>;
	getVersionByHash(datasetId: string, versionHash: string): Promise<unknown>;
	listItems(datasetId: string, versionHash: string, page: number, size: number): Promise<unknown>;
}

/** Creates a GET-only operation with a fresh 60-second and 80-request budget. */
export function createOpikReadOperation(target: EvaluationTarget, signal?: AbortSignal): OpikReadOperation {
	return new BoundedOpikReadOperation(normalizeEvaluationTarget(target), signal);
}

/** Normalizes and validates the server-owned loopback target. */
export function normalizeEvaluationTarget(target: EvaluationTarget): EvaluationTarget {
	try {
		const url = new URL(target.url);
		if (
			url.protocol !== "http:" ||
			(url.hostname !== "127.0.0.1" && url.hostname !== "localhost") ||
			url.username ||
			url.password ||
			url.pathname !== "/" ||
			url.search ||
			url.hash ||
			!/^[a-zA-Z0-9_-]{1,100}$/.test(target.workspace)
		)
			throw new Error();
		return { url: url.origin, workspace: target.workspace };
	} catch {
		throw new Error("Invalid Opik evaluation target; expected a loopback URL and workspace");
	}
}

/** Validates an ID against the UUID fields in the fixed Opik 2.3.9 DTOs. */
export function validateOpikUuid(value: string, kind: OpikUuidKind): string {
	if (!uuidPattern.test(value)) throw new Error(`Invalid Opik ${kind} UUID`);
	return value;
}

/** Rejects version hashes that cannot be used as a safe fixed-version selector. */
export function validateOpikVersionHash(value: string): string {
	if (value.length === 0 || value === "." || value === "..")
		throw new Error("Invalid Opik dataset version hash path segment");
	return value;
}

/** Checks an unknown wire or file value against the fixed Opik UUID DTO shape. */
export function isOpikUuid(value: unknown): value is string {
	return typeof value === "string" && uuidPattern.test(value);
}

class BoundedOpikReadOperation implements OpikReadOperation {
	readonly target: EvaluationTarget;
	private readonly deadline: number;
	private readonly signal: AbortSignal | undefined;
	private requestCount = 0;

	constructor(target: EvaluationTarget, signal?: AbortSignal) {
		this.target = target;
		this.signal = signal;
		this.deadline = Date.now() + operationTimeoutMs;
	}

	listDatasets(page: number, size: number): Promise<unknown> {
		return this.get(`/datasets?${new URLSearchParams({ page: String(page), size: String(size) })}`);
	}

	getDataset(datasetId: string): Promise<unknown> {
		return this.get(`/datasets/${encodeURIComponent(validateOpikUuid(datasetId, "dataset"))}`);
	}

	getProject(projectId: string): Promise<unknown> {
		return this.get(`/projects/${encodeURIComponent(validateOpikUuid(projectId, "project"))}`);
	}

	getExperiment(experimentId: string): Promise<unknown | null> {
		return this.getOptional(`/experiments/${encodeURIComponent(validateOpikUuid(experimentId, "experiment"))}`);
	}

	listVersions(datasetId: string, page: number, size: number): Promise<unknown> {
		const dataset = encodeURIComponent(validateOpikUuid(datasetId, "dataset"));
		const query = new URLSearchParams({ page: String(page), size: String(size) });
		return this.get(`/datasets/${dataset}/versions?${query}`);
	}

	getVersionByHash(datasetId: string, versionHash: string): Promise<unknown> {
		const dataset = encodeURIComponent(validateOpikUuid(datasetId, "dataset"));
		const hash = encodeURIComponent(validateOpikVersionHash(versionHash));
		return this.get(`/datasets/${dataset}/versions/hash/${hash}`);
	}

	listItems(datasetId: string, versionHash: string, page: number, size: number): Promise<unknown> {
		const dataset = encodeURIComponent(validateOpikUuid(datasetId, "dataset"));
		const query = new URLSearchParams({
			page: String(page),
			size: String(size),
			version: validateOpikVersionHash(versionHash),
		});
		return this.get(`/datasets/${dataset}/items?${query}`);
	}

	private async get(path: string): Promise<unknown> {
		const response = await this.request(path);
		if (!response.ok) {
			await cancelBody(response);
			throw new Error(`Opik HTTP ${response.status}`);
		}
		return this.readJson(response);
	}

	private async getOptional(path: string): Promise<unknown | null> {
		const response = await this.request(path);
		if (response.status === 404) {
			await cancelBody(response);
			return null;
		}
		if (!response.ok) {
			await cancelBody(response);
			throw new Error(`Opik HTTP ${response.status}`);
		}
		const value = await this.readJson(response);
		if (value === null) throw new Error("Invalid Opik experiment response");
		return value;
	}

	private async request(path: string): Promise<Response> {
		const remainingMs = this.deadline - Date.now();
		if (remainingMs <= 0) throw new Error("Opik evaluation read exceeds the 60-second budget");
		if (this.requestCount >= requestLimit) throw new Error("Opik evaluation read exceeds the 80-request budget");
		this.requestCount++;
		let response: Response;
		try {
			response = await fetch(`${this.target.url}/api/v1/private${path}`, {
				method: "GET",
				headers: { "content-type": "application/json", "Comet-Workspace": this.target.workspace },
				signal:
					this.signal === undefined
						? AbortSignal.timeout(Math.min(requestTimeoutMs, remainingMs))
						: AbortSignal.any([this.signal, AbortSignal.timeout(Math.min(requestTimeoutMs, remainingMs))]),
				redirect: "manual",
			});
		} catch {
			throw new Error(this.signal?.aborted ? "Opik request cancelled" : "Opik is unavailable or timed out");
		}
		return response;
	}

	private async readJson(response: Response): Promise<unknown> {
		const chunks: Buffer[] = [];
		let receivedBytes = 0;
		let responseTooLarge = false;
		const reader = response.body?.getReader();
		try {
			if (reader) {
				while (true) {
					const chunk = await reader.read();
					if (chunk.done) break;
					receivedBytes += chunk.value.byteLength;
					if (receivedBytes > responseLimitBytes) {
						responseTooLarge = true;
						try {
							await reader.cancel();
						} catch {
							// Keep the size violation as the reported error if stream cancellation fails.
						}
						throw new Error("Opik response exceeds the size limit");
					}
					chunks.push(Buffer.from(chunk.value));
				}
			}
		} catch {
			if (responseTooLarge) throw new Error("Opik response exceeds the size limit");
			throw new Error(this.signal?.aborted ? "Opik request cancelled" : "Opik is unavailable or timed out");
		} finally {
			try {
				reader?.releaseLock();
			} catch {
				// A cancelled stream may no longer have a releasable reader lock.
			}
		}
		try {
			return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
		} catch {
			throw new Error("Invalid Opik JSON response");
		}
	}
}

async function cancelBody(response: Response): Promise<void> {
	try {
		await response.body?.cancel();
	} catch {
		// The status error is more useful than a transport cancellation failure.
	}
}
