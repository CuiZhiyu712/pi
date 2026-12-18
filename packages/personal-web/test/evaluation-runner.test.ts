import assert from "node:assert/strict";
import { access, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import {
	AgentSession,
	type CreateModelRuntimeOptions,
	ModelRuntime,
	type PromptOptions,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
	FAUX_API_KEY,
	FAUX_FIXTURE_CONTENT,
	FAUX_MODEL_ID,
	FAUX_PROVIDER_ID,
} from "../src/evaluation/faux-provider.ts";
import { createPiSdkEvaluationRunner } from "../src/evaluation/pi-sdk-runner.ts";
import { evaluateExactMatch } from "../src/evaluation/runner.ts";
import type { EvaluationSampleValidation } from "../src/evaluation/types.ts";

const RUNNER_TEMP_PREFIX = "pi-evaluation-e1-";
const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];

interface CapturedRequest {
	url: string;
	body: string;
	status: number;
	authorization: string | null;
}

interface SessionSetupEvidence {
	cwd: string;
	modelProvider: string | undefined;
	persisted: boolean;
	sessionFile: string | undefined;
	resourceCounts: { extensions: number; skills: number; prompts: number; themes: number; contextFiles: number };
}

test("exact match is strict and never scores invalid or failed outcomes", () => {
	const valid: EvaluationSampleValidation = {
		kind: "valid",
		input: "input",
		expectedOutput: "answer",
	};

	assert.deepEqual(evaluateExactMatch(valid, { kind: "result", output: "answer" }), {
		kind: "scored",
		score: 1,
	});
	assert.deepEqual(evaluateExactMatch(valid, { kind: "result", output: " answer " }), {
		kind: "scored",
		score: 0,
	});
	assert.deepEqual(
		evaluateExactMatch({ kind: "invalid_input", reason: "input_missing" }, { kind: "result", output: "answer" }),
		{ kind: "task_failed", code: "invalid_input" },
	);
	assert.deepEqual(evaluateExactMatch(valid, { kind: "task_failed", code: "output_too_large" }), {
		kind: "task_failed",
		code: "output_too_large",
	});
	assert.deepEqual(evaluateExactMatch(valid, { kind: "infrastructure_failed", code: "provider_failed" }), {
		kind: "infrastructure_failed",
		code: "provider_failed",
	});
	assert.deepEqual(evaluateExactMatch(valid, { kind: "cancelled" }), { kind: "cancelled" });
});

test("isolated Pi runner reads its fixture and keeps gold output off the provider wire", async (context) => {
	const setup = capturePiSetup(context);
	const requests = captureFetch(context);
	const before = await ownedTempChildren();
	const runner = createPiSdkEvaluationRunner();
	const input = "Use the available read-only fixture to answer.";
	const expectedOutput = "<E1-GOLD-ONLY:expected-7e8b5c>";
	const outcome = await runner.run({ sampleId: "sample-a", input, signal: new AbortController().signal });

	assert.deepEqual(outcome, { kind: "result", output: `faux-e1-v1:${FAUX_FIXTURE_CONTENT}` });
	assert.deepEqual(evaluateExactMatch({ kind: "valid", input, expectedOutput }, outcome), {
		kind: "scored",
		score: 0,
	});
	assert.equal(requests.length, 2);
	assert.deepEqual(
		requests.map(({ status }) => status),
		[200, 200],
	);
	assert.deepEqual(
		requests.map(({ authorization }) => authorization),
		[`Bearer ${FAUX_API_KEY}`, `Bearer ${FAUX_API_KEY}`],
	);
	const urls = requests.map(({ url }) => new URL(url));
	assert.deepEqual(
		urls.map(({ protocol, hostname, pathname }) => ({ protocol, hostname, pathname })),
		[
			{ protocol: "http:", hostname: "127.0.0.1", pathname: "/v1/chat/completions" },
			{ protocol: "http:", hostname: "127.0.0.1", pathname: "/v1/chat/completions" },
		],
	);
	assert.ok(urls[0]?.port);
	assert.equal(urls[0]?.port, urls[1]?.port);
	const first = parseWireRequest(requests[0]);
	const second = parseWireRequest(requests[1]);
	assert.equal(first.model, FAUX_MODEL_ID);
	assert.equal(second.model, FAUX_MODEL_ID);
	assert.deepEqual(first.toolNames, READ_ONLY_TOOLS);
	assert.deepEqual(second.toolNames, READ_ONLY_TOOLS);
	for (const wireRequest of [first, second]) {
		assert.equal(wireRequest.messages.filter((message) => message.role === "user").length, 1);
		assert.equal(wireTextContent(wireRequest.messages.find((message) => message.role === "user")?.content), input);
		assert.ok(!wireRequest.raw.includes(expectedOutput));
	}
	const readCall = second.messages
		.flatMap((message) => (Array.isArray(message.tool_calls) ? message.tool_calls : []))
		.map(asRecord)
		.find((toolCall) => toolCall.id === "faux-e1-read-fixture");
	assert.ok(readCall);
	assert.equal(asRecord(readCall.function).name, "read");
	assert.deepEqual(JSON.parse(String(asRecord(readCall.function).arguments)), { path: "fixture.txt" });
	const readResult = second.messages.find(
		(message) => message.role === "tool" && message.tool_call_id === "faux-e1-read-fixture",
	);
	assert.equal(typeof readResult?.content, "string");
	assert.ok(String(readResult?.content).includes(FAUX_FIXTURE_CONTENT.trimEnd()));

	assert.equal(setup.sessions.length, 1);
	assert.equal(setup.runtimes.length, 1);
	const session = setup.sessions[0];
	const runtime = setup.runtimes[0];
	assert.ok(session);
	assert.ok(runtime);
	assert.equal(session.modelProvider, FAUX_PROVIDER_ID);
	assert.equal(basename(session.cwd), "cwd");
	assert.equal(session.persisted, false);
	assert.equal(session.sessionFile, undefined);
	assert.deepEqual(session.resourceCounts, { extensions: 0, skills: 0, prompts: 0, themes: 0, contextFiles: 0 });
	const scratchRoot = dirname(session.cwd);
	assert.ok(basename(scratchRoot).startsWith(RUNNER_TEMP_PREFIX));
	assert.ok(runtime.authPath);
	assert.ok(runtime.modelsPath);
	assert.ok(runtime.modelsStorePath);
	const agentDir = dirname(runtime.authPath);
	assert.equal(basename(agentDir), "agent");
	assert.equal(dirname(agentDir), scratchRoot);
	assert.equal(dirname(runtime.modelsPath), agentDir);
	assert.equal(dirname(runtime.modelsStorePath), agentDir);
	await assertPathMissing(scratchRoot);
	assert.deepEqual(await ownedTempChildren(), before);
});

test("Pi runner rejects a prediction above the UTF-8 output limit without a score", async (context) => {
	const prompt = AgentSession.prototype.prompt;
	context.mock.method(
		AgentSession.prototype,
		"prompt",
		async function (this: AgentSession, text: string, options?: PromptOptions) {
			await prompt.call(this, text, options);
			const response = this.messages.findLast((message) => message.role === "assistant");
			assert.ok(response?.role === "assistant");
			response.content = [{ type: "text", text: "x".repeat(8 * 1024 + 1) }];
		},
	);
	const runner = createPiSdkEvaluationRunner();
	const outcome = await runner.run({
		sampleId: "oversize",
		input: "Return the fixed fixture response.",
		signal: new AbortController().signal,
	});

	assert.deepEqual(outcome, { kind: "task_failed", code: "output_too_large" });
	assert.deepEqual(evaluateExactMatch({ kind: "valid", input: "x", expectedOutput: "x" }, outcome), {
		kind: "task_failed",
		code: "output_too_large",
	});
});

test("a provider rejection after a failed fixture read is unscored and cleans its owned root", async (context) => {
	const setup = capturePiSetup(context, async (session) => {
		await rm(join(session.sessionManager.getCwd(), "fixture.txt"));
	});
	const requests = captureFetch(context);
	const before = await ownedTempChildren();
	const input = "Read the fixture and return its contents.";
	const outcome = await createPiSdkEvaluationRunner().run({
		sampleId: "provider-failure-after-read",
		input,
		signal: new AbortController().signal,
	});

	assert.deepEqual(outcome, { kind: "infrastructure_failed", code: "provider_failed" });
	assert.deepEqual(evaluateExactMatch({ kind: "valid", input, expectedOutput: "must-not-be-scored" }, outcome), {
		kind: "infrastructure_failed",
		code: "provider_failed",
	});
	assert.equal(requests.length, 2);
	assert.deepEqual(
		requests.map(({ status }) => status),
		[200, 400],
	);
	const second = parseWireRequest(requests[1]);
	const readResult = second.messages.find(
		(message) => message.role === "tool" && message.tool_call_id === "faux-e1-read-fixture",
	);
	assert.equal(typeof readResult?.content, "string");
	assert.ok(String(readResult?.content).includes("ENOENT"));
	const session = setup.sessions[0];
	assert.ok(session);
	await assertPathMissing(dirname(session.cwd));
	assert.deepEqual(await ownedTempChildren(), before);
});

test("pre-cancelled runs do not create a temporary session or provider", async () => {
	const before = await ownedTempChildren();
	const outcome = await createPiSdkEvaluationRunner().run({
		sampleId: "cancelled-before-start",
		input: "unused",
		signal: AbortSignal.abort(),
	});

	assert.deepEqual(outcome, { kind: "cancelled" });
	assert.deepEqual(await ownedTempChildren(), before);
});

test("session initialization failures are infrastructure failures and clean owned resources", async (context) => {
	context.mock.method(SessionManager, "inMemory", () => {
		throw new Error("forced session initialization failure");
	});
	const before = await ownedTempChildren();
	const outcome = await createPiSdkEvaluationRunner().run({
		sampleId: "initialization-failure",
		input: "unused",
		signal: new AbortController().signal,
	});

	assert.deepEqual(outcome, { kind: "infrastructure_failed", code: "runner_initialization_failed" });
	assert.deepEqual(await ownedTempChildren(), before);
});

test("an abort after a real provider request waits for cancellation and cleanup", async (context) => {
	const controller = new AbortController();
	let responseReceived = false;
	const setup = capturePiSetup(context);
	const requests = captureFetch(context, () => {
		if (!responseReceived) {
			responseReceived = true;
			controller.abort();
		}
	});
	const before = await ownedTempChildren();
	const outcome = await createPiSdkEvaluationRunner().run({
		sampleId: "cancel-during-provider",
		input: "Use the available read-only fixture to answer.",
		signal: controller.signal,
	});

	assert.equal(responseReceived, true);
	assert.deepEqual(outcome, { kind: "cancelled" });
	assert.equal(requests.length, 1);
	assert.equal(requests[0]?.status, 200);
	const session = setup.sessions[0];
	assert.ok(session);
	await assertPathMissing(dirname(session.cwd));
	assert.deepEqual(await ownedTempChildren(), before);
});

function capturePiSetup(
	context: TestContext,
	beforePrompt?: (session: AgentSession) => Promise<void>,
): {
	sessions: SessionSetupEvidence[];
	runtimes: CreateModelRuntimeOptions[];
} {
	const sessions: SessionSetupEvidence[] = [];
	const runtimes: CreateModelRuntimeOptions[] = [];
	const createModelRuntime = ModelRuntime.create;
	context.mock.method(ModelRuntime, "create", async (options: CreateModelRuntimeOptions = {}) => {
		runtimes.push(options);
		return createModelRuntime.call(ModelRuntime, options);
	});
	const prompt = AgentSession.prototype.prompt;
	context.mock.method(
		AgentSession.prototype,
		"prompt",
		async function (this: AgentSession, text: string, options?: PromptOptions) {
			const loader = this.resourceLoader;
			sessions.push({
				cwd: this.sessionManager.getCwd(),
				modelProvider: this.model?.provider,
				persisted: this.sessionManager.isPersisted(),
				sessionFile: this.sessionManager.getSessionFile(),
				resourceCounts: {
					extensions: loader.getExtensions().extensions.length,
					skills: loader.getSkills().skills.length,
					prompts: loader.getPrompts().prompts.length,
					themes: loader.getThemes().themes.length,
					contextFiles: loader.getAgentsFiles().agentsFiles.length,
				},
			});
			await beforePrompt?.(this);
			return prompt.call(this, text, options);
		},
	);
	return { sessions, runtimes };
}

function captureFetch(context: TestContext, afterResponse?: (request: CapturedRequest) => void): CapturedRequest[] {
	const requests: CapturedRequest[] = [];
	const originalFetch = globalThis.fetch;
	context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = input instanceof Request ? input.url : input.toString();
		const body =
			typeof init?.body === "string" ? init.body : input instanceof Request ? await input.clone().text() : "";
		const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
		const parsedUrl = new URL(url);
		if (parsedUrl.protocol !== "http:" || parsedUrl.hostname !== "127.0.0.1") {
			throw new Error(`Test fetch blocked non-loopback request: ${url}`);
		}
		const response = await originalFetch(input, init);
		const captured = { url, body, status: response.status, authorization: headers.get("authorization") };
		requests.push(captured);
		afterResponse?.(captured);
		return response;
	});
	return requests;
}

function parseWireRequest(request: CapturedRequest | undefined): {
	raw: string;
	model: unknown;
	toolNames: string[];
	messages: Array<Record<string, unknown>>;
} {
	assert.ok(request);
	const raw: unknown = JSON.parse(request.body);
	const record = asRecord(raw);
	assert.ok(Array.isArray(record.tools));
	assert.ok(Array.isArray(record.messages));
	const toolNames = record.tools.map((tool) => {
		const functionValue = asRecord(asRecord(tool).function);
		assert.equal(typeof functionValue.name, "string");
		return functionValue.name as string;
	});
	return {
		raw: request.body,
		model: record.model,
		toolNames,
		messages: record.messages.map(asRecord),
	};
}

function asRecord(value: unknown): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error("Expected a wire object");
	}
	return value as Record<string, unknown>;
}

function wireTextContent(value: unknown): string {
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) throw new Error("Expected OpenAI text content");
	return value
		.map((part) => {
			const record = asRecord(part);
			assert.equal(record.type, "text");
			assert.equal(typeof record.text, "string");
			return record.text as string;
		})
		.join("");
}

async function ownedTempChildren(): Promise<string[]> {
	return (await readdir(tmpdir())).filter((name) => name.startsWith(RUNNER_TEMP_PREFIX)).sort();
}

async function assertPathMissing(path: string): Promise<void> {
	await assert.rejects(access(path), (error: unknown) => {
		return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
	});
}
