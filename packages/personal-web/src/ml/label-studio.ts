// Calls the pinned Label Studio REST API with bounded reads and server-only credentials.

import { readLabelStudioToken } from "./config.ts";
import {
	type LabelStudioAnnotation,
	type LabelStudioConfig,
	type LabelStudioIdentity,
	type LabelStudioImportTask,
	type LabelStudioProject,
	type LabelStudioProjectInput,
	type LabelStudioTask,
	type LabelStudioTaskMarker,
	MLPlatformError,
	type MLPlatformWriteOutcome,
} from "./platform-types.ts";

const responseLimit = 4 * 1024 * 1024;
const projectPageSize = 100;
const projectLimit = 5000;
const taskPageSize = 50;
const taskLimit = 2000;

interface AccessToken {
	value: string;
	expiresAt: number;
}

/** Reads source markers without requiring unrelated Label Studio tasks to contain them. */
export function parseLabelStudioTaskMarker(task: LabelStudioTask): LabelStudioTaskMarker | null {
	const marker = task.meta?.codex_ml;
	if (
		!isRecord(marker) ||
		typeof marker.dataset_id !== "string" ||
		!marker.dataset_id.trim() ||
		typeof marker.content_sha256 !== "string" ||
		!/^[a-f0-9]{64}$/.test(marker.content_sha256) ||
		(marker.split !== undefined && typeof marker.split !== "string")
	)
		return null;
	return {
		dataset_id: marker.dataset_id,
		content_sha256: marker.content_sha256,
		...(marker.split === undefined ? {} : { split: marker.split }),
	};
}

/** Performs bounded Label Studio REST calls without exposing the PAT or user profile fields. */
export class LabelStudioClient {
	private readonly config: LabelStudioConfig;
	private readonly fetchImpl: typeof fetch;
	private accessToken: AccessToken | undefined;
	private refreshInFlight: Promise<AccessToken> | undefined;

	constructor(config: LabelStudioConfig, fetchImpl: typeof fetch = fetch) {
		this.config = config;
		this.fetchImpl = fetchImpl;
	}

	/** Probe the unauthenticated liveness endpoint without interpreting it as authenticated status. */
	async health(): Promise<void> {
		const response = await this.request("GET", "/health/");
		if (!response.ok) {
			await cancelResponse(response);
			throw responseError(response.status);
		}
		const value = await readJson(response, "not-sent");
		if (!isRecord(value) || value.status !== "UP") throw invalidResponse("not-sent");
	}

	/** Return only the numeric user and active organization identifiers from whoami. */
	async identity(): Promise<LabelStudioIdentity> {
		return parseIdentity(await this.getJson("/api/current-user/whoami"));
	}

	/** List at most 5,000 projects using locally generated page numbers. */
	async listProjects(): Promise<LabelStudioProject[]> {
		const projects: LabelStudioProject[] = [];
		let expectedCount: number | undefined;
		for (let page = 1; page <= projectLimit / projectPageSize; page++) {
			const value = await this.getJson(`/api/projects/?page=${page}&page_size=${projectPageSize}`);
			const envelope = parseProjectPage(value);
			if (envelope.count > projectLimit)
				throw new MLPlatformError(413, "rejected", "Project list exceeds the 5,000 item limit");
			if (expectedCount === undefined) expectedCount = envelope.count;
			else if (envelope.count !== expectedCount) throw invalidResponse("not-sent");
			if (envelope.results.length > projectPageSize) throw invalidResponse("not-sent");
			projects.push(...envelope.results.map((project) => parseProject(project)));
			if (projects.length > projectLimit)
				throw new MLPlatformError(413, "rejected", "Project list exceeds the 5,000 item limit");
			if (projects.length === envelope.count) return projects;
			if (envelope.next === null || envelope.results.length < projectPageSize) throw invalidResponse("not-sent");
		}
		throw new MLPlatformError(413, "rejected", "Project list exceeds the 5,000 item limit");
	}

	/** Read one project by its numeric ID. */
	async project(id: number): Promise<LabelStudioProject> {
		const project = parseProject(await this.getJson(`/api/projects/${id}/`));
		if (project.id !== id) throw invalidResponse("not-sent");
		return project;
	}

	/** Create a project and return only its contract fields and numeric owner ID. */
	async createProject(input: LabelStudioProjectInput): Promise<LabelStudioProject> {
		return parseProject(await this.postJson("/api/projects/", input), "unknown");
	}

	/** Read tasks with fixed-size pages and stop after the 2,000 item safety bound. */
	async tasks(projectId: number): Promise<LabelStudioTask[]> {
		const project = await this.project(projectId);
		const tasks: LabelStudioTask[] = [];
		let previousPageWasFull = false;
		for (let page = 1; page <= Math.ceil((taskLimit + 1) / taskPageSize); page++) {
			const response = await this.getResponse(
				`/api/projects/${projectId}/tasks/?page=${page}&page_size=${taskPageSize}`,
				true,
			);
			if (response.status === 404) {
				await cancelResponse(response);
				if (page > 1 && previousPageWasFull) return tasks;
				if (page === 1 && project.taskCount === 0) {
					const confirmedProject = await this.project(projectId);
					if (confirmedProject.taskCount === 0) return [];
				}
				throw responseError(404);
			}
			if (!response.ok) throw responseError(response.status);
			const value = await readJson(response, "not-sent");
			if (!Array.isArray(value)) throw invalidResponse("not-sent");
			if (value.length > taskPageSize) throw invalidResponse("not-sent");
			const pageTasks = value.map(parseTask);
			if (tasks.length + pageTasks.length > taskLimit)
				throw new MLPlatformError(413, "rejected", "Task list exceeds the 2,000 item limit");
			tasks.push(...pageTasks);
			if (pageTasks.length < taskPageSize) return tasks;
			previousPageWasFull = true;
		}
		throw new MLPlatformError(413, "rejected", "Task list exceeds the 2,000 item limit");
	}

	/** Import tasks and return the numeric IDs confirmed by the synchronous import response. */
	async importTasks(projectId: number, tasks: readonly LabelStudioImportTask[]): Promise<number[]> {
		if (tasks.length === 0) return [];
		const value = await this.postJson(`/api/projects/${projectId}/import?return_task_ids=true`, tasks);
		if (!isRecord(value) || !Array.isArray(value.task_ids)) throw invalidResponse("unknown");
		const taskIds = value.task_ids;
		if (taskIds.length !== tasks.length || !taskIds.every(isPositiveSafeInteger)) throw invalidResponse("unknown");
		return taskIds;
	}

	/** Read annotations and preserve result JSON for integration-level source validation. */
	async annotations(taskId: number): Promise<LabelStudioAnnotation[]> {
		const value = await this.getJson(`/api/tasks/${taskId}/annotations/`);
		if (!Array.isArray(value)) throw invalidResponse("not-sent");
		return value.map(parseAnnotation);
	}

	private async getJson(path: string): Promise<unknown> {
		return readJson(await this.getResponse(path), "not-sent");
	}

	private async getResponse(path: string, allowNotFound = false): Promise<Response> {
		let token = await this.currentAccessToken();
		let response = await this.request("GET", path, token);
		if (response.status === 401) {
			await cancelResponse(response);
			this.expireAccessToken(token);
			token = await this.currentAccessToken();
			response = await this.request("GET", path, token);
		}
		if (allowNotFound && response.status === 404) return response;
		if (!response.ok) {
			await cancelResponse(response);
			throw responseError(response.status);
		}
		return response;
	}

	private async postJson(path: string, body: unknown): Promise<unknown> {
		const token = await this.currentAccessToken();
		const response = await this.request("POST", path, token, body, "unknown");
		if (!response.ok) {
			await cancelResponse(response);
			throw responseError(response.status, "unknown");
		}
		return readJson(response, "unknown");
	}

	private async currentAccessToken(): Promise<string> {
		if (this.accessToken && this.accessToken.expiresAt > Date.now()) return this.accessToken.value;
		if (!this.refreshInFlight) {
			this.refreshInFlight = this.refreshAccessToken().finally(() => {
				this.refreshInFlight = undefined;
			});
		}
		const token = await this.refreshInFlight;
		this.accessToken = token;
		return token.value;
	}

	private async refreshAccessToken(): Promise<AccessToken> {
		const refresh = await readLabelStudioToken(this.config);
		const response = await this.request("POST", "/api/token/refresh/", undefined, { refresh });
		if (!response.ok) {
			await cancelResponse(response);
			throw responseError(response.status);
		}
		const value = await readJson(response, "not-sent");
		if (!isRecord(value) || typeof value.access !== "string" || !value.access) throw invalidResponse("not-sent");
		const expiresAt = accessExpiry(value.access);
		if (expiresAt === null || expiresAt <= Date.now()) throw invalidResponse("not-sent");
		return { value: value.access, expiresAt: Math.min(Date.now() + 4 * 60 * 1000, expiresAt - 30 * 1000) };
	}

	private expireAccessToken(token: string): void {
		if (this.accessToken?.value === token) this.accessToken = undefined;
	}

	private async request(
		method: "GET" | "POST",
		path: string,
		token?: string,
		body?: unknown,
		writeOutcome: "not-sent" | "unknown" = "not-sent",
	): Promise<Response> {
		const headers = new Headers({ accept: "application/json" });
		if (token) headers.set("authorization", `Bearer ${token}`);
		let serialized: string | undefined;
		if (body !== undefined) {
			headers.set("content-type", "application/json");
			try {
				serialized = JSON.stringify(body);
			} catch {
				throw new MLPlatformError(400, "rejected", "Invalid Label Studio request", "not-sent");
			}
		}
		try {
			return await this.fetchImpl(`${this.config.url}${path}`, {
				method,
				headers,
				...(serialized === undefined ? {} : { body: serialized }),
				signal: AbortSignal.timeout(5000),
				redirect: "error",
			});
		} catch {
			throw new MLPlatformError(503, "unavailable", "Label Studio is unavailable or timed out", writeOutcome);
		}
	}
}

function parseIdentity(value: unknown): LabelStudioIdentity {
	if (
		!isRecord(value) ||
		!isPositiveSafeInteger(value.id) ||
		!(value.active_organization === null || isPositiveSafeInteger(value.active_organization))
	)
		throw invalidResponse("not-sent");
	return { userId: value.id, activeOrganizationId: value.active_organization };
}

function parseProjectPage(value: unknown): { count: number; next: string | null; results: unknown[] } {
	if (
		!isRecord(value) ||
		typeof value.count !== "number" ||
		!Number.isSafeInteger(value.count) ||
		value.count < 0 ||
		!(value.next === null || typeof value.next === "string") ||
		!(value.previous === null || typeof value.previous === "string") ||
		!Array.isArray(value.results)
	)
		throw invalidResponse("not-sent");
	return { count: value.count, next: value.next, results: value.results };
}

function parseProject(value: unknown, writeOutcome: MLPlatformWriteOutcome = "not-sent"): LabelStudioProject {
	if (
		!isRecord(value) ||
		!isPositiveSafeInteger(value.id) ||
		typeof value.title !== "string" ||
		!(value.description === null || typeof value.description === "string") ||
		!(value.label_config === null || typeof value.label_config === "string")
	)
		throw invalidResponse(writeOutcome);
	let taskCount: number | undefined;
	if (value.task_number !== undefined && value.task_number !== null) {
		if (typeof value.task_number !== "number" || !Number.isSafeInteger(value.task_number) || value.task_number < 0)
			throw invalidResponse(writeOutcome);
		taskCount = value.task_number;
	}
	let ownerId: number | undefined;
	if (value.created_by !== undefined && value.created_by !== null) {
		if (!isRecord(value.created_by) || !isPositiveSafeInteger(value.created_by.id))
			throw invalidResponse(writeOutcome);
		ownerId = value.created_by.id;
	}
	return {
		id: value.id,
		title: value.title,
		description: value.description,
		label_config: value.label_config,
		...(taskCount === undefined ? {} : { taskCount }),
		...(ownerId === undefined ? {} : { ownerId }),
	};
}

function parseTask(value: unknown): LabelStudioTask {
	if (
		!isRecord(value) ||
		!isPositiveSafeInteger(value.id) ||
		!(value.project === null || isPositiveSafeInteger(value.project)) ||
		!isRecord(value.data) ||
		!(value.meta === null || isRecord(value.meta))
	)
		throw invalidResponse("not-sent");
	return { id: value.id, project: value.project, data: value.data, meta: value.meta };
}

function parseAnnotation(value: unknown): LabelStudioAnnotation {
	if (
		!isRecord(value) ||
		!isPositiveSafeInteger(value.id) ||
		!(value.task === null || isPositiveSafeInteger(value.task)) ||
		!(value.project === null || isPositiveSafeInteger(value.project)) ||
		!Object.hasOwn(value, "result") ||
		typeof value.created_at !== "string" ||
		typeof value.updated_at !== "string" ||
		(value.was_cancelled !== undefined && typeof value.was_cancelled !== "boolean") ||
		(value.completed_by !== undefined && value.completed_by !== null && !isPositiveSafeInteger(value.completed_by))
	)
		throw invalidResponse("not-sent");
	return {
		id: value.id,
		task: value.task,
		project: value.project,
		result: value.result,
		...(value.was_cancelled === undefined ? {} : { was_cancelled: value.was_cancelled }),
		created_at: value.created_at,
		updated_at: value.updated_at,
		...(value.completed_by === undefined ? {} : { completed_by: value.completed_by }),
	};
}

function accessExpiry(token: string): number | null {
	const parts = token.split(".");
	if (parts.length !== 3 || !parts[1]) return null;
	try {
		const payload: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
		if (!isRecord(payload) || typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) return null;
		return payload.exp * 1000;
	} catch {
		return null;
	}
}

async function readJson(response: Response, writeOutcome: MLPlatformWriteOutcome): Promise<unknown> {
	let text: string;
	try {
		text = await readBoundedBody(response, writeOutcome);
	} catch (error) {
		if (error instanceof MLPlatformError) throw error;
		throw new MLPlatformError(503, "unavailable", "Label Studio response could not be read", writeOutcome);
	}
	try {
		return JSON.parse(text) as unknown;
	} catch {
		throw invalidResponse(writeOutcome);
	}
}

async function readBoundedBody(response: Response, writeOutcome: MLPlatformWriteOutcome): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) return "";
	const chunks: Buffer[] = [];
	let size = 0;
	try {
		while (true) {
			const chunk = await reader.read();
			if (chunk.done) break;
			size += chunk.value.byteLength;
			if (size > responseLimit) {
				try {
					await reader.cancel();
				} catch {
					// Preserve the size error if stream cancellation also fails.
				}
				throw new MLPlatformError(
					502,
					"invalid-response",
					"Label Studio response exceeds the size limit",
					writeOutcome,
				);
			}
			chunks.push(Buffer.from(chunk.value));
		}
	} catch (error) {
		if (error instanceof MLPlatformError) throw error;
		try {
			await reader.cancel();
		} catch {
			// Preserve the bounded read failure if stream cancellation also fails.
		}
		throw error;
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks).toString("utf8");
}

async function cancelResponse(response: Response): Promise<void> {
	try {
		await response.body?.cancel();
	} catch {
		// Discarding an error response must not replace its generic status error.
	}
}

function responseError(status: number, writeOutcome: "not-sent" | "unknown" = "not-sent"): MLPlatformError {
	if (status === 401)
		return new MLPlatformError(
			status,
			"unauthenticated",
			"Label Studio authentication failed",
			writeOutcome === "unknown" ? "rejected" : "not-sent",
		);
	if (status >= 500) return new MLPlatformError(status, "unavailable", "Label Studio is unavailable", writeOutcome);
	return new MLPlatformError(
		status,
		"rejected",
		"Label Studio rejected the request",
		writeOutcome === "unknown" ? "rejected" : "not-sent",
	);
}

function invalidResponse(writeOutcome: MLPlatformWriteOutcome): MLPlatformError {
	return new MLPlatformError(502, "invalid-response", "Invalid Label Studio response", writeOutcome);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPositiveSafeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
