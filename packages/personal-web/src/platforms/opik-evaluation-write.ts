// Provides bounded requests to the fixed Opik evaluation write and read endpoints.

import type { EvaluationTarget } from "../evaluation/types.ts";
import { normalizeEvaluationTarget } from "./opik-evaluation.ts";

const requestTimeoutMs = 5000;
const requestLimitBytes = 8 * 1024 * 1024;
const responseLimitBytes = 4 * 1024 * 1024;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidV7Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Represents a JSON value accepted by the fixed Opik write DTOs. */
export type OpikJsonValue = null | boolean | number | string | readonly OpikJsonValue[] | OpikJsonObject;

/** Represents a JSON object accepted by the fixed Opik write DTOs. */
export type OpikJsonObject = { readonly [key: string]: OpikJsonValue };

/** Describes one SDK dataset item while keeping the local sample ID in its data. */
export interface OpikEvaluationDatasetItemWrite {
	id: string;
	data: {
		sample_id: string;
		input: string;
		expected_output: string;
	};
}

/** Describes a dataset created in an already confirmed Opik project. */
export interface OpikEvaluationDatasetCreate {
	id: string;
	name: string;
	projectId: string;
	description?: string;
}

/** Describes a regular running experiment linked to an explicit dataset version. */
export interface OpikEvaluationExperimentCreate {
	id: string;
	name: string;
	datasetName: string;
	projectId: string;
	datasetVersionId: string;
	metadata?: OpikJsonObject;
}

/** Describes a trace with a caller-supplied evaluation start time. */
export interface OpikEvaluationTraceCreate {
	id: string;
	projectName: string;
	name: string;
	startTime: string;
	input: OpikJsonObject;
	output: OpikJsonObject;
	metadata?: OpikJsonObject;
	endTime?: string;
}

/** Describes an SDK feedback score written to a trace. */
export interface OpikEvaluationFeedbackScore {
	name: string;
	value: number;
	reason?: string;
}

/** Describes an experiment-item link written after its trace exists. */
export interface OpikEvaluationExperimentItemCreate {
	id: string;
	experimentId: string;
	datasetItemId: string;
	traceId: string;
}

/** Sends fixed evaluation requests; successful mutation replies are not readback confirmation. */
export class OpikEvaluationWriteClient {
	private readonly target: EvaluationTarget;
	private readonly signal: AbortSignal;

	constructor(target: EvaluationTarget, signal: AbortSignal) {
		this.target = normalizeEvaluationTarget(target);
		this.signal = signal;
	}

	/** Retrieves a project by its exact name without creating it. */
	retrieveProject(name: string): Promise<unknown | null> {
		return this.readSingleton("POST", "/projects/retrieve", { name });
	}

	/** Submits a dataset create request scoped to an existing project with an explicit UUIDv7 ID. */
	async createDataset(dataset: OpikEvaluationDatasetCreate): Promise<void> {
		const id = requireUuidV7(dataset.id, "dataset");
		const body = {
			id,
			name: dataset.name,
			project_id: requireUuidV7(dataset.projectId, "project"),
			...(dataset.description === undefined ? {} : { description: dataset.description }),
		};
		const response = await this.request("POST", "/datasets", body);
		await this.expectCreated(response, "/datasets", id);
	}

	/** Reads one dataset by its UUID. */
	getDataset(datasetId: string): Promise<unknown | null> {
		const id = requirePathUuid(datasetId, "dataset");
		return this.readSingleton("GET", `/datasets/${encodeURIComponent(id)}`);
	}

	/** Sends SDK items with stable remote IDs and separate local sample IDs. */
	async writeDatasetItems(datasetId: string, items: readonly OpikEvaluationDatasetItemWrite[]): Promise<void> {
		if (items.length === 0 || items.length > 1000)
			throw new Error("Opik dataset item batch must contain 1 to 1000 items");
		const body = {
			dataset_id: requireUuidV7(datasetId, "dataset"),
			items: items.map((item) => ({
				id: requireUuidV7(item.id, "dataset item"),
				source: "sdk",
				data: item.data,
				trace_id: null,
				span_id: null,
			})),
		};
		const response = await this.request("PUT", "/datasets/items", body);
		await this.expectNoContent(response, 204);
	}

	/** Reads one dataset item by its UUID. */
	getDatasetItem(itemId: string): Promise<unknown | null> {
		const id = requirePathUuid(itemId, "dataset item");
		return this.readSingleton("GET", `/datasets/items/${encodeURIComponent(id)}`);
	}

	/** Submits an experiment after the caller verifies its dataset, project, and version. */
	async createExperiment(experiment: OpikEvaluationExperimentCreate): Promise<void> {
		const id = requireUuidV7(experiment.id, "experiment");
		const body = {
			id,
			name: experiment.name,
			dataset_name: experiment.datasetName,
			project_id: requireUuidV7(experiment.projectId, "project"),
			dataset_version_id: requireUuidV7(experiment.datasetVersionId, "dataset version"),
			status: "running",
			...(experiment.metadata === undefined ? {} : { metadata: experiment.metadata }),
		};
		const response = await this.request("POST", "/experiments", body);
		await this.expectCreated(response, "/experiments", id);
	}

	/** Reads one experiment by its UUID. */
	getExperiment(experimentId: string): Promise<unknown | null> {
		const id = requirePathUuid(experimentId, "experiment");
		return this.readSingleton("GET", `/experiments/${encodeURIComponent(id)}`);
	}

	/** Records a terminal state for an experiment without invoking remote execution. */
	async finalizeExperiment(experimentId: string, status: "completed" | "failed" | "cancelled"): Promise<void> {
		const id = requireUuidV7(experimentId, "experiment");
		const response = await this.request("PATCH", `/experiments/${encodeURIComponent(id)}`, { status });
		await this.expectNoContent(response, 204);
	}

	/** Submits a trace with the caller's real start time and canonical project name. */
	async createTrace(trace: OpikEvaluationTraceCreate): Promise<void> {
		const id = requireUuidV7(trace.id, "trace");
		const body = {
			id,
			project_name: trace.projectName,
			name: trace.name,
			start_time: trace.startTime,
			input: trace.input,
			output: trace.output,
			...(trace.metadata === undefined ? {} : { metadata: trace.metadata }),
			...(trace.endTime === undefined ? {} : { end_time: trace.endTime }),
		};
		const response = await this.request("POST", "/traces", body);
		await this.expectCreated(response, "/traces", id);
	}

	/** Reads one trace, including feedback scores, by its UUID. */
	getTrace(traceId: string): Promise<unknown | null> {
		const id = requirePathUuid(traceId, "trace");
		return this.readSingleton("GET", `/traces/${encodeURIComponent(id)}`);
	}

	/** Sends one SDK feedback score to a trace. */
	async writeFeedbackScore(traceId: string, score: OpikEvaluationFeedbackScore): Promise<void> {
		const id = requireUuidV7(traceId, "trace");
		const body = {
			name: score.name,
			value: score.value,
			source: "sdk",
			...(score.reason === undefined ? {} : { reason: score.reason }),
		};
		const response = await this.request("PUT", `/traces/${encodeURIComponent(id)}/feedback-scores`, body);
		await this.expectNoContent(response, 204);
	}

	/** Sends one experiment-item link without starting an Opik experiment. */
	async createExperimentItem(item: OpikEvaluationExperimentItemCreate): Promise<void> {
		const body = {
			experiment_items: [
				{
					id: requireUuidV7(item.id, "experiment item"),
					experiment_id: requireUuidV7(item.experimentId, "experiment"),
					dataset_item_id: requireUuidV7(item.datasetItemId, "dataset item"),
					trace_id: requireUuidV7(item.traceId, "trace"),
				},
			],
		};
		const response = await this.request("POST", "/experiments/items", body);
		await this.expectNoContent(response, 204);
	}

	/** Reads one experiment item by its UUID. */
	getExperimentItem(itemId: string): Promise<unknown | null> {
		const id = requirePathUuid(itemId, "experiment item");
		return this.readSingleton("GET", `/experiments/items/${encodeURIComponent(id)}`);
	}

	/** Reads a comparison page for explicit experiment IDs without a version selector. */
	getComparison(datasetId: string, experimentIds: readonly string[], page: number, size: number): Promise<unknown> {
		if (experimentIds.length === 0) throw new Error("Opik comparison requires at least one experiment ID");
		const dataset = encodeURIComponent(requirePathUuid(datasetId, "dataset"));
		const ids = JSON.stringify(experimentIds.map((id) => requirePathUuid(id, "experiment")));
		const query = new URLSearchParams({ page: String(page), size: String(size), experiment_ids: ids });
		return this.readRequired("GET", `/datasets/${dataset}/items/experiments/items?${query}`);
	}

	private async readSingleton(method: "GET" | "POST", path: string, body?: object): Promise<unknown | null> {
		const response = await this.request(method, path, body);
		if (response.status === 404) {
			cancelResponseBody(response);
			return null;
		}
		const value = await this.readJson(response, 200);
		if (value === null) throw new Error("Invalid Opik singleton response");
		return value;
	}

	private async readRequired(method: "GET", path: string): Promise<unknown> {
		const response = await this.request(method, path);
		return this.readJson(response, 200);
	}

	private async readJson(response: Response, expectedStatus: number): Promise<unknown> {
		if (response.status !== expectedStatus) return this.rejectStatus(response);
		const bytes = await this.readResponseBody(response);
		try {
			return JSON.parse(bytes.toString("utf8")) as unknown;
		} catch {
			throw new Error("Invalid Opik JSON response");
		}
	}

	private async expectCreated(response: Response, path: string, id: string): Promise<void> {
		await this.expectNoContent(response, 201);
		const location = response.headers.get("location");
		let resolved: URL;
		try {
			if (location === null) throw new Error();
			resolved = new URL(location, this.target.url);
		} catch {
			throw new Error("Opik create response has an invalid Location");
		}
		const expectedPath = `/api/v1/private${path}/${id}`;
		if (
			resolved.origin !== this.target.url ||
			resolved.pathname.toLowerCase() !== expectedPath.toLowerCase() ||
			resolved.search ||
			resolved.hash
		)
			throw new Error("Opik create response has an invalid Location");
	}

	private async expectNoContent(response: Response, expectedStatus: number): Promise<void> {
		if (response.status !== expectedStatus) return this.rejectStatus(response);
		const bytes = await this.readResponseBody(response);
		if (bytes.byteLength !== 0) throw new Error("Opik returned an unexpected response body");
	}

	private async readResponseBody(response: Response): Promise<Buffer> {
		const reader = response.body?.getReader();
		if (!reader) return Buffer.alloc(0);
		const chunks: Buffer[] = [];
		let receivedBytes = 0;
		let responseTooLarge = false;
		try {
			while (true) {
				const chunk = await reader.read();
				if (chunk.done) break;
				receivedBytes += chunk.value.byteLength;
				if (receivedBytes > responseLimitBytes) {
					responseTooLarge = true;
					cancelReader(reader);
					throw new Error("Opik response exceeds the size limit");
				}
				chunks.push(Buffer.from(chunk.value));
			}
		} catch {
			if (responseTooLarge) throw new Error("Opik response exceeds the size limit");
			this.throwRequestFailure();
		} finally {
			try {
				reader.releaseLock();
			} catch {
				// A cancelled stream may no longer have a releasable reader lock.
			}
		}
		return Buffer.concat(chunks);
	}

	private async request(method: "GET" | "POST" | "PUT" | "PATCH", path: string, body?: object): Promise<Response> {
		let serializedBody: string | undefined;
		if (body !== undefined) {
			try {
				serializedBody = JSON.stringify(body);
			} catch {
				throw new Error("Invalid Opik request JSON");
			}
			if (serializedBody === undefined) throw new Error("Invalid Opik request JSON");
		}
		if (serializedBody !== undefined && Buffer.byteLength(serializedBody) > requestLimitBytes)
			throw new Error("Opik request exceeds the size limit");
		const signal = AbortSignal.any([this.signal, AbortSignal.timeout(requestTimeoutMs)]);
		try {
			return await fetch(`${this.target.url}/api/v1/private${path}`, {
				method,
				headers: { "content-type": "application/json", "Comet-Workspace": this.target.workspace },
				...(serializedBody === undefined ? {} : { body: serializedBody }),
				signal,
				redirect: "manual",
				credentials: "omit",
			});
		} catch {
			this.throwRequestFailure();
		}
	}

	private rejectStatus(response: Response): never {
		cancelResponseBody(response);
		throw new Error(`Opik HTTP ${response.status}`);
	}

	private throwRequestFailure(): never {
		if (this.signal.aborted) throw new Error("Opik request cancelled");
		throw new Error("Opik is unavailable or timed out");
	}
}

function requireUuidV7(value: string, kind: string): string {
	if (!uuidV7Pattern.test(value)) throw new Error(`Invalid Opik ${kind} UUIDv7`);
	return value;
}

function requirePathUuid(value: string, kind: string): string {
	if (!uuidPattern.test(value)) throw new Error(`Invalid Opik ${kind} UUID`);
	return value;
}

function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
	void reader.cancel().catch(() => {
		// Preserve the response-size error if stream cancellation also fails.
	});
}

function cancelResponseBody(response: Response): void {
	void response.body?.cancel().catch(() => {
		// Preserve the fixed HTTP status error if body cancellation also fails.
	});
}
