// Calls a bounded set of MLflow Tracking endpoints over native fetch.

const requestTimeoutMs = 5000;
const responseLimitBytes = 4 * 1024 * 1024;
const experimentIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const runIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const metricKeyPattern = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,249}$/;
const errorCodePattern = /^[A-Z][A-Z0-9_]{0,99}$/;
const evaluationUuidV4Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const personalEvaluationTag = "personal_agent_eval_id";
const defaultRequestLimitBytes = 64 * 1024;
const logBatchRequestLimitBytes = 1_000_000;

/** Describes a platform run status accepted by the fixed Tracking API. */
export type MlflowRunStatus = "RUNNING" | "SCHEDULED" | "FINISHED" | "FAILED" | "KILLED";

/** Describes a Tracking key and string value. */
export interface MlflowKeyValue {
	key: string;
	value: string;
}

/** Describes one metric sample. */
export interface MlflowMetric {
	key: string;
	value: number;
	timestamp: number;
	step: number;
}

/** Describes only the experiment fields exposed by this client. */
export interface MlflowExperiment {
	experimentId: string;
	name: string;
	lifecycleStage: "active" | "deleted";
	tags: MlflowKeyValue[];
}

/** Describes the run identity and lifecycle fields exposed by this client. */
export interface MlflowRunInfo {
	runId: string;
	experimentId: string;
	status: MlflowRunStatus;
	lifecycleStage: "active" | "deleted";
	startTime: number;
	endTime: number | null;
	runName: string | null;
}

/** Describes the bounded run data fields returned by Tracking. */
export interface MlflowRun {
	info: MlflowRunInfo;
	metrics: MlflowMetric[];
	params: MlflowKeyValue[];
	tags: MlflowKeyValue[];
}

/** Describes one bounded search page. */
export interface MlflowRunPage {
	runs: MlflowRun[];
	nextPageToken: string | null;
}

/** Describes one bounded metric history page. */
export interface MlflowMetricPage {
	metrics: MlflowMetric[];
	nextPageToken: string | null;
}

/** Describes inputs for one stable-marker run creation request. */
export interface MlflowCreateRunInput {
	experimentId: string;
	evaluationId: string;
	runName: string;
	startTime: number;
	tags: readonly MlflowKeyValue[];
}

/** Describes one bounded metrics, params, and tags write. */
export interface MlflowLogBatchInput {
	runId: string;
	metrics: readonly MlflowMetric[];
	params: readonly MlflowKeyValue[];
	tags: readonly MlflowKeyValue[];
}

/** Describes a terminal run status update. */
export interface MlflowUpdateRunInput {
	runId: string;
	status: "FINISHED" | "FAILED" | "KILLED";
	endTime: number;
}

/** Describes the fixed failures returned by the Tracking client. */
export type MlflowTrackingFailure =
	| { kind: "invalid_input" }
	| { kind: "aborted" }
	| { kind: "timeout" }
	| { kind: "unavailable" }
	| { kind: "invalid_response" }
	| { kind: "response_limit" }
	| { kind: "http"; status: number; errorCode?: string };

/** Describes a safe client failure and whether a write may have reached MLflow. */
export class MlflowTrackingError extends Error {
	readonly failure: MlflowTrackingFailure;
	readonly writeEffect: "none" | "unknown";

	constructor(failure: MlflowTrackingFailure, writeEffect: "none" | "unknown") {
		super(failureMessage(failure));
		this.name = "MlflowTrackingError";
		this.failure = failure;
		this.writeEffect = writeEffect;
	}
}

/** Calls the fixed MLflow Tracking API on a literal loopback origin. */
export class MlflowTrackingClient {
	private readonly origin: string;
	private readonly signal: AbortSignal;

	constructor(baseUrl: string, signal: AbortSignal) {
		const match = /^http:\/\/(127\.0\.0\.1|localhost)(?::([0-9]+))?\/?$/i.exec(baseUrl);
		if (!match || baseUrl.trim() !== baseUrl || baseUrl.includes("\\")) {
			throw new TypeError("Invalid MLflow Tracking base URL");
		}
		if (match[2] !== undefined) {
			const port = Number(match[2]);
			if (!Number.isInteger(port) || port < 1 || port > 65535) {
				throw new TypeError("Invalid MLflow Tracking base URL");
			}
		}
		this.origin = new URL(baseUrl).origin;
		this.signal = signal;
	}

	/** Gets an experiment by its exact configured name without creating it. */
	async getExperimentByName(name: string): Promise<MlflowExperiment> {
		if (!isExperimentName(name)) throw trackingError({ kind: "invalid_input" }, "none");
		const query = new URLSearchParams({ experiment_name: name });
		const value = await this.requestJson("GET", "/mlflow/experiments/get-by-name", query, undefined, "none");
		const envelope = requireRecord(value, "none");
		const experiment = parseExperiment(envelope.experiment, "none");
		if (experiment.name !== name) throw trackingError({ kind: "invalid_response" }, "none");
		return experiment;
	}

	/** Creates an experiment and returns only its acknowledged remote ID. */
	async createExperiment(name: string, tags: readonly MlflowKeyValue[]): Promise<string> {
		if (!isExperimentName(name) || !isValidInputKeyValues(tags, 20)) {
			throw trackingError({ kind: "invalid_input" }, "none");
		}
		const body = { name, tags: projectKeyValues(tags) };
		const value = await this.requestJson(
			"POST",
			"/mlflow/experiments/create",
			undefined,
			body,
			"unknown",
			defaultRequestLimitBytes,
		);
		const envelope = requireRecord(value, "unknown");
		if (typeof envelope.experiment_id !== "string" || !experimentIdPattern.test(envelope.experiment_id)) {
			throw trackingError({ kind: "invalid_response" }, "unknown");
		}
		return envelope.experiment_id;
	}

	/** Gets one experiment by its opaque remote ID. */
	async getExperiment(experimentId: string): Promise<MlflowExperiment> {
		if (!experimentIdPattern.test(experimentId)) throw trackingError({ kind: "invalid_input" }, "none");
		const query = new URLSearchParams({ experiment_id: experimentId });
		const value = await this.requestJson("GET", "/mlflow/experiments/get", query, undefined, "none");
		const envelope = requireRecord(value, "none");
		const experiment = parseExperiment(envelope.experiment, "none");
		if (experiment.experimentId !== experimentId) throw trackingError({ kind: "invalid_response" }, "none");
		return experiment;
	}

	/** Creates one run with the stable evaluation identity tag. */
	async createRun(input: MlflowCreateRunInput): Promise<MlflowRun> {
		if (
			!experimentIdPattern.test(input.experimentId) ||
			!evaluationUuidV4Pattern.test(input.evaluationId) ||
			!isRunName(input.runName) ||
			!isNonNegativeSafeInteger(input.startTime) ||
			!isValidInputKeyValues(input.tags, 19) ||
			input.tags.some((tag) => tag.key === personalEvaluationTag)
		) {
			throw trackingError({ kind: "invalid_input" }, "none");
		}
		const tags = [...projectKeyValues(input.tags), { key: personalEvaluationTag, value: input.evaluationId }];
		const body = {
			experiment_id: input.experimentId,
			run_name: input.runName,
			start_time: input.startTime,
			tags,
		};
		const value = await this.requestJson(
			"POST",
			"/mlflow/runs/create",
			undefined,
			body,
			"unknown",
			defaultRequestLimitBytes,
		);
		const envelope = requireRecord(value, "unknown");
		const run = parseRun(envelope.run, "unknown");
		if (
			run.info.experimentId !== input.experimentId ||
			run.info.status !== "RUNNING" ||
			run.info.lifecycleStage !== "active" ||
			findValue(run.tags, personalEvaluationTag) !== input.evaluationId
		) {
			throw trackingError({ kind: "invalid_response" }, "unknown");
		}
		return run;
	}

	/** Gets one run by its opaque remote ID. */
	async getRun(runId: string): Promise<MlflowRun> {
		if (!runIdPattern.test(runId)) throw trackingError({ kind: "invalid_input" }, "none");
		const query = new URLSearchParams({ run_id: runId });
		const value = await this.requestJson("GET", "/mlflow/runs/get", query, undefined, "none");
		const envelope = requireRecord(value, "none");
		const run = parseRun(envelope.run, "none");
		if (run.info.runId !== runId) throw trackingError({ kind: "invalid_response" }, "none");
		return run;
	}

	/** Reads one page of runs matching the stable evaluation identity tag. */
	async searchRunsPage(experimentId: string, evaluationId: string, pageToken?: string): Promise<MlflowRunPage> {
		if (
			!experimentIdPattern.test(experimentId) ||
			!evaluationUuidV4Pattern.test(evaluationId) ||
			(pageToken !== undefined && !isPageToken(pageToken))
		) {
			throw trackingError({ kind: "invalid_input" }, "none");
		}
		const body = {
			experiment_ids: [experimentId],
			filter: `tags.${personalEvaluationTag} = '${evaluationId}'`,
			run_view_type: "ALL",
			max_results: 100,
			order_by: ["attributes.start_time ASC", "attributes.run_id ASC"],
			...(pageToken === undefined ? {} : { page_token: pageToken }),
		};
		const value = await this.requestJson(
			"POST",
			"/mlflow/runs/search",
			undefined,
			body,
			"none",
			defaultRequestLimitBytes,
		);
		const page = parseRunPage(value, "none");
		const runIds = new Set<string>();
		for (const run of page.runs) {
			if (
				run.info.experimentId !== experimentId ||
				findValue(run.tags, personalEvaluationTag) !== evaluationId ||
				runIds.has(run.info.runId)
			) {
				throw trackingError({ kind: "invalid_response" }, "none");
			}
			runIds.add(run.info.runId);
		}
		return page;
	}

	/** Submits one bounded batch and accepts only the exact empty-object acknowledgement. */
	async logBatch(input: MlflowLogBatchInput): Promise<void> {
		if (!runIdPattern.test(input.runId) || !isValidLogBatch(input)) {
			throw trackingError({ kind: "invalid_input" }, "none");
		}
		const body = {
			run_id: input.runId,
			metrics: input.metrics.map((metric) => ({
				key: metric.key,
				value: metric.value,
				timestamp: metric.timestamp,
				step: metric.step,
			})),
			params: projectKeyValues(input.params),
			tags: projectKeyValues(input.tags),
		};
		const value = await this.requestJson(
			"POST",
			"/mlflow/runs/log-batch",
			undefined,
			body,
			"unknown",
			logBatchRequestLimitBytes,
		);
		if (!isRecord(value) || Object.keys(value).length !== 0) {
			throw trackingError({ kind: "invalid_response" }, "unknown");
		}
	}

	/** Reads one page of history for a portable metric key. */
	async getMetricHistoryPage(runId: string, metricKey: string, pageToken?: string): Promise<MlflowMetricPage> {
		if (
			!runIdPattern.test(runId) ||
			!metricKeyPattern.test(metricKey) ||
			(pageToken !== undefined && !isPageToken(pageToken))
		) {
			throw trackingError({ kind: "invalid_input" }, "none");
		}
		const query = new URLSearchParams({ run_id: runId, metric_key: metricKey, max_results: "100" });
		if (pageToken !== undefined) query.set("page_token", pageToken);
		const value = await this.requestJson("GET", "/mlflow/metrics/get-history", query, undefined, "none");
		const page = parseMetricPage(value, "none");
		if (page.metrics.some((metric) => metric.key !== metricKey)) {
			throw trackingError({ kind: "invalid_response" }, "none");
		}
		return page;
	}

	/** Updates a run terminal status and returns only the acknowledged run info. */
	async updateRun(input: MlflowUpdateRunInput): Promise<MlflowRunInfo> {
		if (!runIdPattern.test(input.runId) || !isNonNegativeSafeInteger(input.endTime) || input.endTime === 0) {
			throw trackingError({ kind: "invalid_input" }, "none");
		}
		const body = { run_id: input.runId, status: input.status, end_time: input.endTime };
		const value = await this.requestJson(
			"POST",
			"/mlflow/runs/update",
			undefined,
			body,
			"unknown",
			defaultRequestLimitBytes,
		);
		const envelope = requireRecord(value, "unknown");
		const info = parseRunInfo(envelope.run_info, "unknown");
		if (info.runId !== input.runId || info.status !== input.status) {
			throw trackingError({ kind: "invalid_response" }, "unknown");
		}
		return info;
	}

	private async requestJson(
		method: "GET" | "POST",
		path: string,
		query: URLSearchParams | undefined,
		body: object | undefined,
		writeEffect: "none" | "unknown",
		requestLimitBytes = defaultRequestLimitBytes,
	): Promise<unknown> {
		const serializedBody = body === undefined ? undefined : JSON.stringify(body);
		if (body !== undefined && serializedBody === undefined) {
			throw trackingError({ kind: "invalid_input" }, "none");
		}
		if (serializedBody !== undefined && Buffer.byteLength(serializedBody, "utf8") > requestLimitBytes) {
			throw trackingError({ kind: "invalid_input" }, "none");
		}
		if (this.signal.aborted) throw trackingError({ kind: "aborted" }, "none");
		const timeoutSignal = AbortSignal.timeout(requestTimeoutMs);
		const signal = AbortSignal.any([this.signal, timeoutSignal]);
		let response: Response;
		const url = `${this.origin}/api/2.0${path}${query === undefined ? "" : `?${query}`}`;
		const headers = new Headers({ accept: "application/json" });
		if (body !== undefined) headers.set("content-type", "application/json");
		try {
			response = await fetch(url, {
				method,
				headers,
				...(serializedBody === undefined ? {} : { body: serializedBody }),
				signal,
				redirect: "manual",
				credentials: "omit",
			});
		} catch {
			throw requestFailure(this.signal, timeoutSignal, writeEffect);
		}
		if (response.status !== 200) {
			const errorCode = await readErrorCode(response);
			throw trackingError(
				{ kind: "http", status: response.status, ...(errorCode === undefined ? {} : { errorCode }) },
				writeEffect,
			);
		}
		if (!hasJsonContentType(response)) {
			await cancelResponse(response);
			throw trackingError({ kind: "invalid_response" }, writeEffect);
		}
		const bytes = await readSuccessBody(response, this.signal, timeoutSignal, writeEffect);
		let decoded: string;
		try {
			decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		} catch {
			throw trackingError({ kind: "invalid_response" }, writeEffect);
		}
		try {
			const value: unknown = JSON.parse(decoded);
			return value;
		} catch {
			throw trackingError({ kind: "invalid_response" }, writeEffect);
		}
	}
}

function failureMessage(failure: MlflowTrackingFailure): string {
	switch (failure.kind) {
		case "invalid_input":
			return "Invalid MLflow Tracking input";
		case "aborted":
			return "MLflow Tracking request aborted";
		case "timeout":
			return "MLflow Tracking request timed out";
		case "unavailable":
			return "MLflow Tracking is unavailable";
		case "invalid_response":
			return "Invalid MLflow Tracking response";
		case "response_limit":
			return "MLflow Tracking response exceeds size limit";
		case "http":
			return "MLflow Tracking HTTP request failed";
	}
}

function trackingError(failure: MlflowTrackingFailure, writeEffect: "none" | "unknown"): MlflowTrackingError {
	return new MlflowTrackingError(failure, writeEffect);
}

function requestFailure(
	parentSignal: AbortSignal,
	timeoutSignal: AbortSignal,
	writeEffect: "none" | "unknown",
): MlflowTrackingError {
	if (parentSignal.aborted) return trackingError({ kind: "aborted" }, writeEffect);
	if (timeoutSignal.aborted) return trackingError({ kind: "timeout" }, writeEffect);
	return trackingError({ kind: "unavailable" }, writeEffect);
}

function isExperimentName(value: string): boolean {
	if (!isScalarText(value)) return false;
	let scalarCount = 0;
	let onlyPythonWhitespace = true;
	for (const scalar of value) {
		scalarCount++;
		const codePoint = scalar.codePointAt(0);
		if (codePoint === undefined || !isPythonWhitespace(codePoint)) onlyPythonWhitespace = false;
	}
	return scalarCount >= 1 && scalarCount <= 500 && !onlyPythonWhitespace;
}

function isScalarText(value: string): boolean {
	for (let index = 0; index < value.length; index++) {
		const codeUnit = value.charCodeAt(index);
		if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
			const next = value.charCodeAt(index + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
			index++;
		} else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
			return false;
		}
	}
	return true;
}

function isPythonWhitespace(codePoint: number): boolean {
	return (
		(codePoint >= 0x0009 && codePoint <= 0x000d) ||
		(codePoint >= 0x001c && codePoint <= 0x0020) ||
		codePoint === 0x0085 ||
		codePoint === 0x00a0 ||
		codePoint === 0x1680 ||
		(codePoint >= 0x2000 && codePoint <= 0x200a) ||
		(codePoint >= 0x2028 && codePoint <= 0x2029) ||
		codePoint === 0x202f ||
		codePoint === 0x205f ||
		codePoint === 0x3000
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is unknown[] {
	return Array.isArray(value);
}

function invalidResponse(writeEffect: "none" | "unknown"): never {
	throw trackingError({ kind: "invalid_response" }, writeEffect);
}

function requireRecord(value: unknown, writeEffect: "none" | "unknown"): Record<string, unknown> {
	if (!isRecord(value)) invalidResponse(writeEffect);
	return value;
}

function parseExperiment(value: unknown, writeEffect: "none" | "unknown"): MlflowExperiment {
	const record = requireRecord(value, writeEffect);
	const experimentId = parseExperimentId(record.experiment_id, writeEffect);
	const name = parseResponseText(record.name, 1, 2000, writeEffect);
	if (record.lifecycle_stage !== "active" && record.lifecycle_stage !== "deleted") {
		invalidResponse(writeEffect);
	}
	const tags = record.tags === undefined ? [] : parseKeyValues(record.tags, writeEffect);
	return { experimentId, name, lifecycleStage: record.lifecycle_stage, tags };
}

function parseRun(value: unknown, writeEffect: "none" | "unknown"): MlflowRun {
	const record = requireRecord(value, writeEffect);
	const info = parseRunInfo(record.info, writeEffect);
	if (record.data === undefined) return { info, metrics: [], params: [], tags: [] };
	const data = requireRecord(record.data, writeEffect);
	return {
		info,
		metrics: data.metrics === undefined ? [] : parseUniqueMetrics(data.metrics, writeEffect),
		params: data.params === undefined ? [] : parseKeyValues(data.params, writeEffect),
		tags: data.tags === undefined ? [] : parseKeyValues(data.tags, writeEffect),
	};
}

function parseRunInfo(value: unknown, writeEffect: "none" | "unknown"): MlflowRunInfo {
	const record = requireRecord(value, writeEffect);
	const runId = parseRunId(record.run_id, writeEffect);
	const experimentId = parseExperimentId(record.experiment_id, writeEffect);
	const status = parseRunStatus(record.status, writeEffect);
	if (record.lifecycle_stage !== "active" && record.lifecycle_stage !== "deleted") {
		invalidResponse(writeEffect);
	}
	const startTime = parseResponseInteger(record.start_time, writeEffect);
	let endTime: number | null = null;
	if (record.end_time !== undefined) {
		const parsedEndTime = parseResponseInteger(record.end_time, writeEffect);
		if (parsedEndTime !== 0) endTime = parsedEndTime;
	}
	const runName = record.run_name === undefined ? null : parseResponseText(record.run_name, 0, 2000, writeEffect);
	return { runId, experimentId, status, lifecycleStage: record.lifecycle_stage, startTime, endTime, runName };
}

function parseRunPage(value: unknown, writeEffect: "none" | "unknown"): MlflowRunPage {
	const record = requireRecord(value, writeEffect);
	const runs = record.runs === undefined ? [] : parseRuns(record.runs, writeEffect);
	const nextPageToken = parseResponsePageToken(record.next_page_token, writeEffect);
	return { runs, nextPageToken };
}

function parseRuns(value: unknown, writeEffect: "none" | "unknown"): MlflowRun[] {
	if (!isUnknownArray(value) || value.length > 100) invalidResponse(writeEffect);
	return value.map((run) => parseRun(run, writeEffect));
}

function parseMetricPage(value: unknown, writeEffect: "none" | "unknown"): MlflowMetricPage {
	const record = requireRecord(value, writeEffect);
	const metrics = record.metrics === undefined ? [] : parseMetricHistory(record.metrics, writeEffect);
	const nextPageToken = parseResponsePageToken(record.next_page_token, writeEffect);
	return { metrics, nextPageToken };
}

function parseMetricHistory(value: unknown, writeEffect: "none" | "unknown"): MlflowMetric[] {
	if (!isUnknownArray(value) || value.length > 100) invalidResponse(writeEffect);
	return value.map((metric) => parseMetric(metric, writeEffect));
}

function parseUniqueMetrics(value: unknown, writeEffect: "none" | "unknown"): MlflowMetric[] {
	if (!isUnknownArray(value) || value.length > 1000) invalidResponse(writeEffect);
	const metrics = value.map((metric) => parseMetric(metric, writeEffect));
	const keys = new Set<string>();
	for (const metric of metrics) {
		if (keys.has(metric.key)) invalidResponse(writeEffect);
		keys.add(metric.key);
	}
	return metrics;
}

function parseMetric(value: unknown, writeEffect: "none" | "unknown"): MlflowMetric {
	const record = requireRecord(value, writeEffect);
	const key = parseResponseText(record.key, 1, 1000, writeEffect);
	if (typeof record.value !== "number" || !Number.isFinite(record.value)) invalidResponse(writeEffect);
	const timestamp = parseResponseInteger(record.timestamp, writeEffect);
	const step = record.step === undefined ? 0 : parseResponseInteger(record.step, writeEffect);
	return { key, value: record.value, timestamp, step };
}

function parseKeyValues(value: unknown, writeEffect: "none" | "unknown"): MlflowKeyValue[] {
	if (!isUnknownArray(value) || value.length > 1000) invalidResponse(writeEffect);
	const values: MlflowKeyValue[] = [];
	const keys = new Set<string>();
	for (const item of value) {
		const record = requireRecord(item, writeEffect);
		const key = parseResponseText(record.key, 1, 1000, writeEffect);
		const itemValue = parseResponseText(record.value, 0, 80000, writeEffect);
		if (keys.has(key)) invalidResponse(writeEffect);
		keys.add(key);
		values.push({ key, value: itemValue });
	}
	return values;
}

function parseExperimentId(value: unknown, writeEffect: "none" | "unknown"): string {
	if (typeof value !== "string" || !experimentIdPattern.test(value)) invalidResponse(writeEffect);
	return value;
}

function parseRunId(value: unknown, writeEffect: "none" | "unknown"): string {
	if (typeof value !== "string" || !runIdPattern.test(value)) invalidResponse(writeEffect);
	return value;
}

function parseRunStatus(value: unknown, writeEffect: "none" | "unknown"): MlflowRunStatus {
	if (
		value !== "RUNNING" &&
		value !== "SCHEDULED" &&
		value !== "FINISHED" &&
		value !== "FAILED" &&
		value !== "KILLED"
	) {
		invalidResponse(writeEffect);
	}
	return value;
}

function parseResponseText(
	value: unknown,
	minScalars: number,
	maxBytes: number,
	writeEffect: "none" | "unknown",
): string {
	if (typeof value !== "string" || !isScalarText(value)) invalidResponse(writeEffect);
	let scalarCount = 0;
	for (const _scalar of value) scalarCount++;
	if (scalarCount < minScalars || Buffer.byteLength(value, "utf8") > maxBytes) invalidResponse(writeEffect);
	return value;
}

function parseResponseInteger(value: unknown, writeEffect: "none" | "unknown"): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalidResponse(writeEffect);
	return value;
}

function parseResponsePageToken(value: unknown, writeEffect: "none" | "unknown"): string | null {
	if (value === undefined || value === "") return null;
	if (typeof value !== "string" || !isPageToken(value)) invalidResponse(writeEffect);
	return value;
}

function isRunName(value: string): boolean {
	return isScalarText(value) && value.length > 0 && Buffer.byteLength(value, "utf8") <= 250;
}

function isPageToken(value: string): boolean {
	return isScalarText(value) && value.length > 0 && Buffer.byteLength(value, "utf8") <= 4096;
}

function isNonNegativeSafeInteger(value: number): boolean {
	return Number.isSafeInteger(value) && value >= 0;
}

function isValidInputKeyValues(values: readonly MlflowKeyValue[], maxCount: number): boolean {
	if (values.length > maxCount) return false;
	const keys = new Set<string>();
	for (const item of values) {
		if (
			!metricKeyPattern.test(item.key) ||
			!isScalarText(item.value) ||
			Buffer.byteLength(item.value, "utf8") > 250
		) {
			return false;
		}
		if (keys.has(item.key)) return false;
		keys.add(item.key);
	}
	return true;
}

function projectKeyValues(values: readonly MlflowKeyValue[]): MlflowKeyValue[] {
	return values.map((item) => ({ key: item.key, value: item.value }));
}

function isValidLogBatch(input: MlflowLogBatchInput): boolean {
	if (
		input.metrics.length + input.params.length + input.tags.length === 0 ||
		input.metrics.length > 1000 ||
		input.params.length > 100 ||
		input.tags.length > 100 ||
		input.metrics.length + input.params.length + input.tags.length > 1000 ||
		!isValidInputKeyValues(input.params, 100) ||
		!isValidInputKeyValues(input.tags, 100)
	) {
		return false;
	}
	const keys = new Set<string>();
	for (const metric of input.metrics) {
		if (
			!metricKeyPattern.test(metric.key) ||
			!Number.isFinite(metric.value) ||
			!isNonNegativeSafeInteger(metric.timestamp) ||
			!isNonNegativeSafeInteger(metric.step) ||
			keys.has(metric.key)
		) {
			return false;
		}
		keys.add(metric.key);
	}
	return true;
}

function findValue(values: readonly MlflowKeyValue[], key: string): string | undefined {
	for (const value of values) {
		if (value.key === key) return value.value;
	}
	return undefined;
}

function hasJsonContentType(response: Response): boolean {
	const contentType = response.headers.get("content-type");
	return contentType !== null && contentType.split(";", 1)[0].trim().toLowerCase() === "application/json";
}

async function readSuccessBody(
	response: Response,
	parentSignal: AbortSignal,
	timeoutSignal: AbortSignal,
	writeEffect: "none" | "unknown",
): Promise<Uint8Array> {
	const reader = response.body?.getReader();
	if (!reader) return new Uint8Array();
	const chunks: Buffer[] = [];
	let receivedBytes = 0;
	try {
		while (true) {
			const chunk = await reader.read();
			if (chunk.done) break;
			receivedBytes += chunk.value.byteLength;
			if (receivedBytes > responseLimitBytes) {
				await cancelReader(reader);
				throw trackingError({ kind: "response_limit" }, writeEffect);
			}
			chunks.push(Buffer.from(chunk.value));
		}
	} catch (error: unknown) {
		if (error instanceof MlflowTrackingError) throw error;
		await cancelReader(reader);
		throw requestFailure(parentSignal, timeoutSignal, writeEffect);
	} finally {
		releaseReader(reader);
	}
	return Buffer.concat(chunks);
}

async function readErrorCode(response: Response): Promise<string | undefined> {
	const reader = response.body?.getReader();
	if (!reader) return undefined;
	const chunks: Buffer[] = [];
	let receivedBytes = 0;
	try {
		while (true) {
			const chunk = await reader.read();
			if (chunk.done) break;
			receivedBytes += chunk.value.byteLength;
			if (receivedBytes > 64 * 1024) {
				await cancelReader(reader);
				return undefined;
			}
			chunks.push(Buffer.from(chunk.value));
		}
	} catch {
		await cancelReader(reader);
		return undefined;
	} finally {
		releaseReader(reader);
	}
	if (!hasJsonContentType(response)) return undefined;
	try {
		const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
		const value: unknown = JSON.parse(text);
		if (!isRecord(value)) return undefined;
		const errorCode = value.error_code;
		return typeof errorCode === "string" && errorCodePattern.test(errorCode) ? errorCode : undefined;
	} catch {
		return undefined;
	}
}

async function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
	try {
		await reader.cancel();
	} catch {
		// Preserve the original read or size failure when cancellation also fails.
	}
}

function releaseReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
	try {
		reader.releaseLock();
	} catch {
		// A cancelled stream may no longer have a releasable reader lock.
	}
}

async function cancelResponse(response: Response): Promise<void> {
	try {
		await response.body?.cancel();
	} catch {
		// Preserve the fixed response error when body cancellation also fails.
	}
}
