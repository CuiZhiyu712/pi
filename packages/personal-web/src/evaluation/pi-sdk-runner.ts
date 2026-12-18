// Runs one evaluation sample in a disposable Pi SDK session and local profile.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	createFauxProviderServer,
	FAUX_API_KEY,
	FAUX_FIXTURE_CONTENT,
	FAUX_MODEL_ID,
	FAUX_PROVIDER_ID,
	type FauxProviderServer,
} from "./faux-provider.ts";
import type { EvaluationRunner, EvaluationRunnerOutcome, EvaluationRunnerRequest } from "./runner.ts";

const MAX_PREDICTION_BYTES = 8 * 1024;
const RUNNER_TEMP_PREFIX = "pi-evaluation-e1-";
const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];

/** Creates the fixed faux runner used by E1 sample scheduling. */
export function createPiSdkEvaluationRunner(): EvaluationRunner {
	return { run: runSample };
}

async function runSample({ input, signal }: EvaluationRunnerRequest): Promise<EvaluationRunnerOutcome> {
	if (signal.aborted) return { kind: "cancelled" };
	let scratchRoot: string | undefined;
	let provider: FauxProviderServer | undefined;
	let modelRuntime: ModelRuntime | undefined;
	let session: AgentSession | undefined;
	let cancelWait: Promise<void> | undefined;
	let listeningForAbort = false;
	let promptStarted = false;
	let promptSettled = false;
	let cancellationRequested = false;
	let cleanupFailed = false;
	let phase: "initialization" | "running" = "initialization";
	let outcome: EvaluationRunnerOutcome = {
		kind: "infrastructure_failed",
		code: "runner_initialization_failed",
	};

	const onAbort = () => {
		if (!session || !promptStarted || promptSettled) return;
		cancellationRequested = true;
		cancelWait ??= session.abort();
	};

	try {
		scratchRoot = await mkdtemp(join(tmpdir(), RUNNER_TEMP_PREFIX));
		signal.throwIfAborted();
		const cwd = join(scratchRoot, "cwd");
		const agentDir = join(scratchRoot, "agent");
		await Promise.all([mkdir(cwd), mkdir(agentDir)]);
		await writeFile(join(cwd, "fixture.txt"), FAUX_FIXTURE_CONTENT, { encoding: "utf8", mode: 0o600 });
		provider = await createFauxProviderServer();
		signal.throwIfAborted();
		await writeProfile(agentDir, provider.baseUrl);
		modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
			modelsStorePath: join(agentDir, "models-store.json"),
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		signal.throwIfAborted();
		const model = modelRuntime.getModel(FAUX_PROVIDER_ID, FAUX_MODEL_ID);
		if (!model) throw new Error("Fixed faux model was not loaded");

		const settingsManager = SettingsManager.inMemory();
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			disabledBuiltinExtensions: ["mcp"],
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await resourceLoader.reload();
		signal.throwIfAborted();
		const sessionManager = SessionManager.inMemory(cwd);
		({ session } = await createAgentSession({
			cwd,
			agentDir,
			modelRuntime,
			settingsManager,
			resourceLoader,
			sessionManager,
			model,
			thinkingLevel: "off",
			tools: READ_ONLY_TOOLS,
		}));
		phase = "running";
		signal.addEventListener("abort", onAbort);
		listeningForAbort = true;
		if (signal.aborted) {
			outcome = { kind: "cancelled" };
		} else {
			promptStarted = true;
			try {
				await session.prompt(input, { expandPromptTemplates: false });
			} finally {
				promptSettled = true;
			}
			if (cancellationRequested) {
				outcome = { kind: "cancelled" };
			} else {
				outcome = predictionOutcome(session);
			}
		}
	} catch {
		outcome = signal.aborted
			? { kind: "cancelled" }
			: phase === "initialization"
				? { kind: "infrastructure_failed", code: "runner_initialization_failed" }
				: { kind: "infrastructure_failed", code: "provider_failed" };
	} finally {
		if (listeningForAbort) signal.removeEventListener("abort", onAbort);
		if (cancelWait) {
			try {
				await cancelWait;
			} catch {
				cleanupFailed = true;
			}
		}
		if (session) {
			try {
				await session.abort();
			} catch {
				cleanupFailed = true;
			}
			try {
				session.dispose();
			} catch {
				cleanupFailed = true;
			}
		}
		if (modelRuntime) {
			try {
				await modelRuntime.settleCredentialWrites();
			} catch {
				cleanupFailed = true;
			}
		}
		if (provider) {
			try {
				await provider.close();
			} catch {
				cleanupFailed = true;
			}
		}
		if (scratchRoot) {
			try {
				await rm(scratchRoot, { recursive: true, force: true });
			} catch {
				cleanupFailed = true;
			}
		}
	}

	return cleanupFailed ? { kind: "infrastructure_failed", code: "cleanup_failed" } : outcome;
}

async function writeProfile(agentDir: string, baseUrl: string): Promise<void> {
	await Promise.all([
		writeFile(
			join(agentDir, "auth.json"),
			JSON.stringify({ [FAUX_PROVIDER_ID]: { type: "api_key", key: FAUX_API_KEY } }),
			{ encoding: "utf8", mode: 0o600 },
		),
		writeFile(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					[FAUX_PROVIDER_ID]: {
						baseUrl,
						api: "openai-completions",
						authHeader: true,
						models: [
							{
								id: FAUX_MODEL_ID,
								name: "E1 deterministic faux",
								reasoning: false,
								input: ["text"],
								contextWindow: 4096,
								maxTokens: 128,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							},
						],
					},
				},
			}),
			{ encoding: "utf8", mode: 0o600 },
		),
	]);
}

function predictionOutcome(session: AgentSession): EvaluationRunnerOutcome {
	const response = session.messages.findLast((message) => message.role === "assistant");
	if (!response || response.role !== "assistant" || response.stopReason === "error") {
		return { kind: "infrastructure_failed", code: "provider_failed" };
	}
	const output = response.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("");
	if (Buffer.byteLength(output, "utf8") > MAX_PREDICTION_BYTES) {
		return { kind: "task_failed", code: "output_too_large" };
	}
	return { kind: "result", output };
}
