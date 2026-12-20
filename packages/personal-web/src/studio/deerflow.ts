// Read only bounded, allowlisted views of a local DeerFlow Java engineering run.
import { createHash } from "node:crypto";
import { get, type IncomingMessage } from "node:http";
import { arr, compile, int, nullable, obj, oneOf, str } from "@earendil-works/pi-schema";
import { redactDiagnostic } from "../errors.ts";
import { StudioError } from "./store.ts";

export interface DeerflowRun {
	runId: string;
	repositoryId: string;
	status: string;
	stage: string;
	mode: string;
	startedAt: string | null;
}
export interface DeerflowDetail extends DeerflowRun {
	verification: {
		attempt: number;
		phaseIndex: number;
		phase: string;
		processOutcome: string;
		exitCode: number | null;
		tests: number;
		failures: number;
		errors: number;
		skipped: number;
	}[];
	patch: string | null;
	patchInfo: { version: number; contentBytes: number; sha256: string; reason: string | null } | null;
}

const maxPatch = 4 * 1024 * 1024;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const id = str({ pattern: idPattern.source });
const count = int({ minimum: 0, maximum: 2147483647 });
const positive = int({ minimum: 1, maximum: 2147483647 });
const runFields = {
	runId: id,
	repositoryId: id,
	status: oneOf(["PENDING", "RUNNING", "WAITING_APPROVAL", "COMPLETED", "FAILED", "CANCELLED", "BUDGET_EXCEEDED"]),
	stage: oneOf([
		"CREATED",
		"DISCOVERING",
		"SPECIFYING",
		"SPEC_REVIEW",
		"CONTEXT_BUILDING",
		"PLANNING",
		"PLAN_REVIEW",
		"CODING",
		"VERIFYING",
		"REPAIRING",
		"REVIEWING",
		"COMPLETED",
		"CANCELLED",
		"FAILED",
		"BUDGET_EXCEEDED",
	]),
	mode: oneOf(["INTERACTIVE", "AUTO"]),
	startedAt: nullable(str({ pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,9})?Z$" })),
};
// Spring DTOs include free text, URLs and logs. Validate only consumed fields, then explicitly project them.
const open = { open: true };
const listSchema = compile(obj({ items: arr(obj(runFields, open), { maxItems: 100 }) }, open));
const artifact = obj(
	{
		artifactId: id,
		runId: id,
		repositoryId: id,
		kind: oneOf([
			"SPECIFICATION",
			"RESEARCH_REPORT",
			"CHANGE_PLAN",
			"CONTEXT_MANIFEST",
			"PATCH_DIFF",
			"VERIFICATION_REPORT",
			"REPAIR_HISTORY",
			"REVIEW_REPORT",
			"EXECUTION_REPORT",
		]),
		version: positive,
		contentBytes: count,
		sha256: str({ pattern: "^[a-f0-9]{64}$" }),
		mediaType: oneOf(["text/x-diff; charset=utf-8", "application/json; charset=utf-8"]),
	},
	open,
);
const workbenchSchema = compile(obj({ ...runFields, latestArtifacts: arr(artifact, { maxItems: 9 }) }, open));
const verificationSchema = compile(
	arr(
		obj(
			{
				attempt: positive,
				phaseIndex: count,
				phase: oneOf(["COMPILE", "TARGETED_TESTS", "MODULE_TESTS", "FULL_VERIFY"]),
				processOutcome: oneOf(["EXITED", "TIMED_OUT", "CANCELLED", "INTERRUPTED", "START_FAILED"]),
				exitCode: nullable(int({ minimum: -2147483648, maximum: 2147483647 })),
				tests: count,
				failures: count,
				errors: count,
				skipped: count,
			},
			open,
		),
		{ maxItems: 100 },
	),
);
const contentSchema = compile(obj({ metadata: artifact, content: str({ maxLength: maxPatch }) }));

function origin() {
	const url = process.env.PERSONAL_AGENT_DEERFLOW_URL;
	if (!url) return null;
	const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(url);
	if (!match || Number(match[1]) > 65535)
		throw new StudioError(409, "请将 DeerFlow 地址配置为 http://127.0.0.1:端口。");
	return url;
}

function project({ runId, repositoryId, status, stage, mode, startedAt }: DeerflowRun): DeerflowRun {
	if (startedAt !== null && !Number.isFinite(Date.parse(startedAt))) throw new StudioError(409, "DeerFlow 时间无效。");
	return { runId, repositoryId, status, stage, mode, startedAt };
}

export async function listDeerflow(signal?: AbortSignal): Promise<{ enabled: boolean; runs: DeerflowRun[] }> {
	const base = origin();
	if (!base) return { enabled: false, runs: [] };
	const read = reader(base, signal);
	const page = await read("/engineering-runs?page=0&size=100");
	if (!listSchema.check(page)) throw new StudioError(409, "DeerFlow 任务列表无效。");
	return { enabled: true, runs: page.items.map(project) };
}

export async function readDeerflow(runId: string, signal?: AbortSignal): Promise<DeerflowDetail> {
	if (!idPattern.test(runId)) throw new StudioError(400, "DeerFlow 任务编号无效。");
	const base = origin();
	if (!base) throw new StudioError(409, "未配置 DeerFlow。");
	const read = reader(base, signal);
	const path = `/engineering-runs/${runId}`;
	const workbench = await read(`${path}/workbench`);
	if (!workbenchSchema.check(workbench) || workbench.runId !== runId)
		throw new StudioError(409, "DeerFlow 任务信息无效。");
	const run = project(workbench);
	const records = await read(`${path}/verification`);
	if (!verificationSchema.check(records)) throw new StudioError(409, "DeerFlow 验证记录无效。");
	const verification = records.map(
		({ attempt, phaseIndex, phase, processOutcome, exitCode, tests, failures, errors, skipped }) => ({
			attempt,
			phaseIndex,
			phase,
			processOutcome,
			exitCode,
			tests,
			failures,
			errors,
			skipped,
		}),
	);
	const patches = workbench.latestArtifacts.filter((item) => item.kind === "PATCH_DIFF");
	if (!patches.length) return { ...run, verification, patch: null, patchInfo: null };
	const source = patches[0];
	if (
		patches.length !== 1 ||
		source.runId !== runId ||
		source.repositoryId !== run.repositoryId ||
		source.mediaType !== "text/x-diff; charset=utf-8"
	)
		throw new StudioError(409, "DeerFlow 补丁来源无效。");
	const { version, contentBytes, sha256 } = source;
	const unavailable = (reason: string) => ({
		...run,
		verification,
		patch: null,
		patchInfo: { version, contentBytes, sha256, reason },
	});
	if (contentBytes > maxPatch) return unavailable("补丁超过 4 MiB，无法通过 Java 接口读取。");
	// Never follow downloadUrl. A single attempt's /diff is not the final cumulative patch.
	try {
		const value = await read(`/artifacts/${source.artifactId}/versions/${version}`, maxPatch * 2);
		if (!contentSchema.check(value)) throw new Error();
		const { metadata, content } = value;
		if (
			metadata.kind !== source.kind ||
			metadata.mediaType !== source.mediaType ||
			metadata.runId !== runId ||
			metadata.repositoryId !== run.repositoryId ||
			metadata.artifactId !== source.artifactId ||
			metadata.version !== version ||
			metadata.contentBytes !== contentBytes ||
			metadata.sha256 !== sha256 ||
			!content.isWellFormed() ||
			Buffer.byteLength(content) !== contentBytes ||
			createHash("sha256").update(content).digest("hex") !== sha256
		)
			throw new Error();
		return {
			...run,
			verification,
			patch: preview(content),
			patchInfo: { version, contentBytes, sha256, reason: null },
		};
	} catch {
		signal?.throwIfAborted();
		return unavailable("补丁读取或完整性校验失败。");
	}
}

function preview(content: string) {
	if (/-----BEGIN [^-]*PRIVATE KEY-----|[\p{Cf}\x00-\x08\x0b-\x1f\x7f]/iu.test(content)) throw new Error();
	return redactDiagnostic(content).replace(
		/^.*(?:password|secret|api[_-]?key|token|authorization|credential|gh[pousr]_|AKIA[A-Z0-9]{16}|[a-z]:[\\/]|(?:https?|file):\/\/|\/(?:home|Users|root|tmp|workspace|var|etc|opt)\/).*$/gim,
		"[redacted]",
	);
}

// A direct, single-use loopback socket avoids proxies, automatic redirects and forwarded credentials.
function reader(base: string, signal?: AbortSignal) {
	const timeout = AbortSignal.timeout(5000);
	const lifetime = signal ? AbortSignal.any([signal, timeout]) : timeout;
	return async (path: string, limit = 1024 * 1024): Promise<unknown> => {
		try {
			const response = await new Promise<IncomingMessage>((resolve, reject) => {
				get(
					`${base}/api${path}`,
					{ agent: false, signal: lifetime, headers: { accept: "application/json" } },
					resolve,
				).on("error", reject);
			});
			if (
				response.statusCode !== 200 ||
				response.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json" ||
				Number(response.headers["content-length"]) > limit
			) {
				response.destroy();
				throw new Error();
			}
			let length = 0;
			const chunks: Buffer[] = [];
			for await (const chunk of response) {
				length += chunk.length;
				if (length > limit) throw new Error();
				chunks.push(chunk);
			}
			const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
			return JSON.parse(text);
		} catch {
			signal?.throwIfAborted();
			throw new StudioError(409, "无法读取 DeerFlow，请检查本机服务和响应大小。");
		}
	};
}
