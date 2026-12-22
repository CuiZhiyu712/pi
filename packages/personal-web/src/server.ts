// Serves the local workbench and its same-origin JSON/SSE API on IPv4 loopback.
import { readFile, realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { EvaluationIntegration } from "./evaluation/integration.ts";
import { createPiSdkEvaluationRunner } from "./evaluation/pi-sdk-runner.ts";
import { dispatchEvaluationHttp, type EvaluationHttpPort } from "./evaluation-http.ts";
import { dispatchMlflowHttp, type MlflowHttpPort } from "./ml/evaluation/mlflow-http.ts";
import { MlflowIntegration } from "./ml/evaluation/mlflow-integration.ts";
import { MlEvaluationService } from "./ml/evaluation/service.ts";
import { dispatchMlEvaluationHttp, type MlEvaluationHttpPort } from "./ml/evaluation-http.ts";
import { MlIntegration, MlIntegrationError } from "./ml/integration.ts";
import { MLPlatformError } from "./ml/platform-types.ts";
import { MlDataError } from "./ml/types.ts";
import { OpikIntegration } from "./platforms/integration.ts";
import { ProjectConfigError } from "./project-store.ts";
import { ServiceError, safeError, WorkbenchService } from "./service.ts";
import { listDeerflow, readDeerflow } from "./studio/deerflow.ts";
import { StudioError } from "./studio/store.ts";

const standardJsonBodyLimit = { bytes: 64 * 1024, description: "64 KiB" };
const mlflowJsonBodyLimit = { bytes: 16 * 1024, description: "16 KiB" };
const mlDatasetJsonBodyLimit = { bytes: 8 * 1024 * 1024, description: "8 MiB" };
const mlEvaluationJsonBodyLimit = { bytes: 7 * 1024 * 1024, description: "7 MiB" };
const evaluationTaskSetJsonBodyLimit = { bytes: 8 * 1024 * 1024, description: "8 MiB" };

export interface ServerOptions {
	service: WorkbenchHttpPort;
	workspaces?: {
		paths: () => string[];
		open: (path: string) => Promise<string>;
	};
	port?: number;
	publicDir?: string;
	platform?: OpikIntegration;
	ml?: MlIntegration;
	evaluation?: EvaluationHttpPort;
	mlEvaluation?: MlEvaluationHttpPort & Pick<MlEvaluationService, "settle">;
	mlflow?: MlflowHttpPort & Pick<MlflowIntegration, "settle">;
}

/** Exposes the workbench methods needed by the HTTP host. */
export type WorkbenchHttpPort = Pick<
	WorkbenchService,
	| "snapshot"
	| "subscribe"
	| "dispose"
	| "abort"
	| "newSession"
	| "selectSession"
	| "prompt"
	| "branch"
	| "fork"
	| "compact"
	| "setModel"
	| "rename"
> &
	Partial<
		Pick<
			WorkbenchService,
			"projects" | "decide" | "runChecks" | "history" | "resourcePage" | "setResource" | "studio"
		>
	>;

/** Start a loopback host with bounded event writes and explicit shutdown ownership. */
export async function startServer(options: ServerOptions): Promise<{ url: string; close: () => Promise<void> }> {
	const { service } = options;
	const publicDir = resolve(options.publicDir ?? join(dirname(fileURLToPath(import.meta.url)), "public"));
	const clients = new Set<ServerResponse>();
	let timer: NodeJS.Timeout | undefined;
	let closing = false;
	let closePromise: Promise<void> | undefined;
	const sendState = (client: ServerResponse, frame: string) => {
		// Disconnect slow readers rather than queue unlimited snapshots behind a blocked socket.
		if (client.writableLength > 256 * 1024) {
			client.destroy();
			clients.delete(client);
			return;
		}
		client.write(frame);
	};
	const assertNotClosing = () => {
		if (closing) throw new ServiceError(503, "Workbench is shutting down");
	};
	const frame = () => `event: state\ndata: ${JSON.stringify(service.snapshot())}\n\n`;
	const unsubscribe = service.subscribe(() => {
		if (timer || closing || clients.size === 0) return;
		timer = setTimeout(() => {
			timer = undefined;
			const state = frame();
			for (const client of clients) sendState(client, state);
		}, 40);
	});
	const server = createServer((request, response) => {
		void handle(request, response).catch((error: unknown) => {
			if (response.headersSent) {
				response.destroy();
				return;
			}
			json(response, httpStatus(error), { error: safeError(error) });
		});
	});
	server.requestTimeout = 15000;
	server.headersTimeout = 10000;
	async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		response.setHeader("X-Content-Type-Options", "nosniff");
		response.setHeader("Referrer-Policy", "no-referrer");
		response.setHeader(
			"Content-Security-Policy",
			"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
		);
		const host = request.headers.host;
		const address = server.address();
		if (!address || typeof address === "string") throw new ServiceError(503, "Server unavailable");
		if (host !== `127.0.0.1:${address.port}` && host !== `localhost:${address.port}`)
			throw new ServiceError(403, "Only a loopback Host is accepted");
		if (request.headers.origin && request.headers.origin !== `http://${host}`)
			throw new ServiceError(403, "Cross-origin requests are not accepted");
		if (request.headers["sec-fetch-site"] === "cross-site")
			throw new ServiceError(403, "Cross-site requests are not accepted");
		if (!request.url?.startsWith("/")) throw new ServiceError(400, "Invalid request target");
		const rawPath = request.url.split("?")[0];
		let path: string;
		try {
			path = decodeURIComponent(rawPath);
		} catch {
			throw new ServiceError(400, "Invalid URL encoding");
		}
		if (path.includes("\\") || path.includes("\0") || path.split("/").includes(".."))
			throw new ServiceError(403, "Invalid path");
		assertNotClosing();
		if (path === "/api/workspaces") {
			if (request.headers["sec-fetch-site"] !== "same-origin") throw new ServiceError(403, "请从当前工作台操作。");
			if (!options.workspaces) throw new ServiceError(503, "当前服务未启用工程切换。");
			if (request.method === "GET") return json(response, 200, { paths: options.workspaces.paths() });
			if (request.method !== "POST") throw new ServiceError(405, "Method not allowed");
			if (request.headers.origin !== `http://${host}`) throw new ServiceError(403, "请从当前工作台操作。");
			if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? ""))
				throw new ServiceError(415, "Content-Type must be application/json");
			const body = await readBody(request);
			assertNotClosing();
			if (Object.keys(body).length !== 1) throw new ServiceError(400, "请只填写工程路径。");
			const state = service.snapshot();
			if (
				state.isStreaming ||
				state.isMutating ||
				state.run.kind === "running" ||
				state.run.kind === "preparing" ||
				state.run.kind === "cancelling"
			)
				throw new ServiceError(409, "请先结束当前对话任务。");
			const url = await options.workspaces.open(stringField(body, "path", 4096));
			assertNotClosing();
			json(response, 200, { url });
			return;
		}
		if (path === "/api/studio/deerflow") {
			if (!service.studio) throw new ServiceError(503, "未启用智能体工作区。");
			if (request.method !== "GET") throw new ServiceError(405, "Method not allowed");
			if (request.headers["sec-fetch-site"] !== "same-origin") throw new ServiceError(403, "请从当前工作台操作。");
			const params = new URLSearchParams(request.url.slice(rawPath.length));
			const id = params.get("id");
			if (params.size !== (id === null ? 0 : 1)) throw new ServiceError(400, "仅支持按编号查看工程运行。");
			const controller = new AbortController();
			const cancel = () => controller.abort();
			response.once("close", cancel);
			try {
				const result =
					id === null ? await listDeerflow(controller.signal) : await readDeerflow(id, controller.signal);
				assertNotClosing();
				if (!response.destroyed) json(response, 200, result);
			} finally {
				response.off("close", cancel);
			}
			return;
		}
		if (path === "/api/studio") {
			if (!service.studio) throw new ServiceError(503, "未启用智能体工作区。");
			if (request.method === "GET") {
				const page = await service.studio.read();
				assertNotClosing();
				json(response, 200, page);
				return;
			}
			if (request.method !== "POST") throw new ServiceError(405, "Method not allowed");
			if (request.headers.origin !== `http://${host}` || request.headers["sec-fetch-site"] !== "same-origin")
				throw new ServiceError(403, "请从当前工作台操作。");
			if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? ""))
				throw new ServiceError(415, "Content-Type must be application/json");
			const body = await readBody(request, { bytes: 8 * 1024 * 1024, description: "8 MiB" });
			assertNotClosing();
			if (response.destroyed) return;
			const controller = new AbortController();
			const cancel = () => controller.abort();
			response.once("close", cancel);
			try {
				const page = await service.studio.request(body, controller.signal);
				assertNotClosing();
				if (!response.destroyed) json(response, 200, page);
			} finally {
				response.off("close", cancel);
			}
			return;
		}
		if (isMlflowRoute(path)) {
			const abortController = new AbortController();
			const abort = () => abortController.abort();
			const closeResponse = () => {
				if (!response.writableEnded) abort();
			};
			request.once("aborted", abort);
			response.once("close", closeResponse);
			try {
				const requestTarget = request.url;
				if (!requestTarget || requestTarget.includes("#")) throw new ServiceError(400, "Invalid request target");
				const queryIndex = requestTarget.indexOf("?");
				const rawQuery = queryIndex < 0 ? "" : requestTarget.slice(queryIndex + 1);
				try {
					decodeURIComponent(rawQuery.replace(/\+/g, " "));
				} catch {
					throw new ServiceError(400, "Invalid URL encoding");
				}
				const query = new URLSearchParams(rawQuery);
				let body: unknown;
				const hasRequestBody =
					request.headers["transfer-encoding"] !== undefined ||
					(request.headers["content-length"] !== undefined && request.headers["content-length"] !== "0");
				if (request.method === "GET" && hasRequestBody) {
					body = null;
					request.resume();
				}
				if (request.method === "POST") {
					if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? ""))
						throw new ServiceError(415, "Content-Type must be application/json");
					body = await readBody(request, mlflowJsonBodyLimit);
					assertNotClosing();
				}
				const result = await dispatchMlflowHttp(
					{ method: request.method ?? "", path, query, body },
					options.mlflow,
					abortController.signal,
				);
				assertNotClosing();
				if (!response.destroyed) json(response, result.status, result.body);
			} catch (error) {
				if (response.headersSent || response.destroyed) return;
				if (error instanceof ServiceError) json(response, error.status, { error: safeError(error) });
				else json(response, 500, { error: "MLflow operation failed" });
			} finally {
				request.off("aborted", abort);
				response.off("close", closeResponse);
			}
			return;
		}
		if (path === "/api/ml/evaluations" || path.startsWith("/api/ml/evaluations/")) {
			try {
				const requestTarget = request.url;
				if (!requestTarget) throw new ServiceError(400, "Invalid request target");
				if (requestTarget.includes("#")) throw new ServiceError(400, "Invalid request target");
				const queryIndex = requestTarget.indexOf("?");
				const rawQuery = queryIndex < 0 ? "" : requestTarget.slice(queryIndex + 1);
				try {
					decodeURIComponent(rawQuery.replace(/\+/g, " "));
				} catch {
					throw new ServiceError(400, "Invalid URL encoding");
				}
				const query = new URLSearchParams(rawQuery);
				let body: unknown;
				const hasRequestBody =
					request.headers["transfer-encoding"] !== undefined ||
					(request.headers["content-length"] !== undefined && request.headers["content-length"] !== "0");
				if (request.method === "GET" && hasRequestBody) {
					body = null;
					request.resume();
				}
				if (request.method === "POST" && path === "/api/ml/evaluations/runs") {
					if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? ""))
						throw new ServiceError(415, "Content-Type must be application/json");
					body = await readBody(request, mlEvaluationJsonBodyLimit);
					assertNotClosing();
				}
				const result = await dispatchMlEvaluationHttp(
					{ method: request.method ?? "", path, query, body },
					options.mlEvaluation,
				);
				assertNotClosing();
				json(response, result.status, result.body);
			} catch (error) {
				if (response.headersSent) {
					response.destroy();
					return;
				}
				if (error instanceof ServiceError) json(response, error.status, { error: safeError(error) });
				else json(response, 500, { error: "ML evaluation operation failed" });
			}
			return;
		}
		if (path === "/api/evaluations" || path.startsWith("/api/evaluations/")) {
			try {
				const requestTarget = request.url;
				if (!requestTarget) throw new ServiceError(400, "Invalid request target");
				if (requestTarget.includes("#")) throw new ServiceError(400, "Invalid request target");
				const queryIndex = requestTarget.indexOf("?");
				const rawQuery = queryIndex < 0 ? "" : requestTarget.slice(queryIndex + 1);
				try {
					decodeURIComponent(rawQuery.replace(/\+/g, " "));
				} catch {
					throw new ServiceError(400, "Invalid URL encoding");
				}
				const query = new URLSearchParams(rawQuery);
				let body: unknown;
				if (request.method === "POST") {
					if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? ""))
						throw new ServiceError(415, "Content-Type must be application/json");
					const limit =
						path === "/api/evaluations/task-sets" ? evaluationTaskSetJsonBodyLimit : standardJsonBodyLimit;
					body = await readBody(request, limit);
					assertNotClosing();
				}
				const result = await dispatchEvaluationHttp(
					{ method: request.method ?? "", path, query, body },
					options.evaluation,
				);
				assertNotClosing();
				json(response, result.status, result.body);
			} catch (error) {
				if (response.headersSent) {
					response.destroy();
					return;
				}
				if (error instanceof ServiceError) json(response, error.status, { error: safeError(error) });
				else json(response, 500, { error: "Evaluation operation failed" });
			}
			return;
		}
		if (request.method === "GET" && path === "/api/platforms/opik") {
			const status = options.platform ? await options.platform.status() : { kind: "disabled" };
			assertNotClosing();
			json(response, 200, status);
			return;
		}
		if (request.method === "GET" && path === "/api/ml/status") {
			const status = options.ml ? await options.ml.status() : { kind: "disabled" };
			assertNotClosing();
			json(response, 200, status);
			return;
		}
		if (request.method === "GET" && path === "/api/ml/datasets") {
			if (!options.ml) throw new ServiceError(503, "Local ML integration is disabled");
			const datasets = await options.ml.list();
			assertNotClosing();
			json(response, 200, datasets);
			return;
		}
		if (request.method === "GET" && path.startsWith("/api/ml/datasets/")) {
			if (!options.ml) throw new ServiceError(503, "Local ML integration is disabled");
			const id = path.slice("/api/ml/datasets/".length);
			if (!id || id.includes("/")) throw new ServiceError(404, "Unknown dataset");
			const dataset = await options.ml.dataset(id);
			assertNotClosing();
			json(response, 200, dataset);
			return;
		}
		if (request.method === "GET" && path === "/api/resources") {
			if (!service.resourcePage) throw new ServiceError(503, "当前服务未启用资源目录。");
			json(response, 200, service.resourcePage());
			return;
		}
		if (request.method === "GET" && path === "/api/history") {
			if (!service.history) throw new ServiceError(503, "当前服务未启用执行历史。");
			const query = new URLSearchParams(request.url.slice(path.length + 1));
			const cursor = query.get("cursor");
			if (cursor !== null && !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(cursor))
				throw new ServiceError(400, "无效的历史记录位置。");
			const assertCurrent = () => {
				const snapshot = service.snapshot();
				if (
					snapshot.isStreaming ||
					snapshot.isMutating ||
					query.get("sessionId") !== snapshot.activeSessionId ||
					query.get("leafId") !== (snapshot.branch.leafId ?? "")
				)
					throw new ServiceError(409, "会话或分支已变化，请在运行结束后重新查看。");
			};
			assertCurrent();
			const page = await service.history(cursor ?? undefined);
			assertNotClosing();
			assertCurrent();
			json(response, 200, page);
			return;
		}
		if (request.method === "GET" && path === "/api/project") {
			if (!service.projects) throw new ServiceError(503, "当前服务未启用项目配置。");
			const project = await service.projects.read();
			assertNotClosing();
			json(response, 200, project);
			return;
		}
		if (request.method === "GET" && path === "/api/state") {
			json(response, 200, service.snapshot());
			return;
		}
		if (request.method === "GET" && path === "/api/events") {
			if (clients.size >= 16) throw new ServiceError(503, "Too many event connections");
			response.writeHead(200, {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-cache, no-transform",
				Connection: "keep-alive",
				"X-Accel-Buffering": "no",
			});
			clients.add(response);
			response.on("close", () => clients.delete(response));
			sendState(response, frame());
			return;
		}
		if (request.method === "POST" && path.startsWith("/api/")) {
			if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? ""))
				throw new ServiceError(415, "Content-Type must be application/json");
			const body = await readBody(
				request,
				path === "/api/ml/datasets" ? mlDatasetJsonBodyLimit : standardJsonBodyLimit,
			);
			assertNotClosing();
			if (path === "/api/approval" || path === "/api/project/checks" || path === "/api/resources") {
				if (request.headers.origin !== `http://${host}` || request.headers["sec-fetch-site"] !== "same-origin")
					throw new ServiceError(403, "请从当前工作台操作。");
				if (path === "/api/resources") {
					if (!service.setResource) throw new ServiceError(503, "当前服务未启用资源目录。");
					if (typeof body.enabled !== "boolean" || Object.keys(body).length !== 3)
						throw new ServiceError(400, "资源请求无效。");
					const page = await service.setResource(
						stringField(body, "id", 48),
						body.enabled,
						stringField(body, "revision", 64),
					);
					assertNotClosing();
					json(response, 200, page);
					return;
				}
				if (path === "/api/approval") {
					if (body.decision !== "approved" && body.decision !== "denied")
						throw new ServiceError(400, "审批决定无效。");
					if (!service.decide?.(stringField(body, "id", 64), body.decision))
						throw new ServiceError(409, "本次审批已处理或已失效。");
				} else {
					if (!service.runChecks) throw new ServiceError(503, "当前服务未启用项目检查。");
					await service.runChecks(stringField(body, "revision", 64));
				}
				json(response, 200, { ok: true });
				return;
			}
			if (path === "/api/project") {
				if (!service.projects) throw new ServiceError(503, "当前服务未启用项目配置。");
				const project = await service.projects.save(body, service.snapshot().models);
				assertNotClosing();
				json(response, 200, project);
				return;
			}
			if (path.startsWith("/api/ml/")) {
				if (!options.ml) throw new ServiceError(503, "Local ML integration is disabled");
				let result: unknown;
				switch (path) {
					case "/api/ml/datasets":
						result = await options.ml.createDataset(body);
						break;
					case "/api/ml/preview":
						result = await options.ml.preview(stringField(body, "datasetId", 64));
						break;
					case "/api/ml/sync":
						result = await options.ml.sync(stringField(body, "previewId", 64));
						break;
					case "/api/ml/reconcile":
						result = await options.ml.reconcile(stringField(body, "operationId", 64));
						break;
					case "/api/ml/annotations":
						result = await options.ml.annotations(stringField(body, "datasetId", 64));
						break;
					default:
						throw new ServiceError(404, "Unknown API route");
				}
				assertNotClosing();
				json(response, 200, result);
				return;
			}
			if (path === "/api/platforms/opik/preview" || path === "/api/platforms/opik/export") {
				if (!options.platform) throw new ServiceError(503, "Opik is not configured in the server profile");
				const result = path.endsWith("/preview")
					? await options.platform.preview()
					: await options.platform.export(stringField(body, "previewId", 64));
				assertNotClosing();
				json(response, 200, result);
				return;
			}
			switch (path) {
				case "/api/sessions":
					await service.newSession();
					break;
				case "/api/sessions/select":
					await service.selectSession(stringField(body, "id", 200));
					break;
				case "/api/prompt":
					if (body.access === "full") {
						if (
							request.headers.origin !== `http://${host}` ||
							request.headers["sec-fetch-site"] !== "same-origin"
						)
							throw new ServiceError(403, "请从当前工作台授权完全访问。");
						const current = service.snapshot();
						if (
							body.epoch !== current.epoch ||
							body.sessionId !== current.activeSessionId ||
							body.leafId !== current.branch.leafId
						)
							throw new ServiceError(409, "工作区或会话已变化，请重新选择权限。");
						service.prompt(stringField(body, "message", 60000), "full");
						break;
					}
					service.prompt(
						stringField(body, "message", 60000),
						body.allowRequests === true ? "controlled" : "prompt",
					);
					break;
				case "/api/abort":
					await service.abort();
					break;
				case "/api/branch":
					await service.branch(stringField(body, "id", 200));
					break;
				case "/api/fork":
					await service.fork(stringField(body, "id", 200));
					break;
				case "/api/compact":
					await service.compact(
						body.instructions === undefined ? undefined : stringField(body, "instructions", 60000),
					);
					break;
				case "/api/model":
					await service.setModel(stringField(body, "provider", 200), stringField(body, "modelId", 300));
					break;
				case "/api/session-name":
					await service.rename(stringField(body, "name", 200));
					break;
				default:
					throw new ServiceError(404, "Unknown API route");
			}
			assertNotClosing();
			json(response, 200, service.snapshot());
			return;
		}
		if (path.startsWith("/api/")) throw new ServiceError(404, "Unknown API route");
		if (request.method !== "GET" && request.method !== "HEAD") throw new ServiceError(405, "Method not allowed");
		const candidate = resolve(publicDir, `.${path === "/" ? "/index.html" : path}`);
		let target: string;
		try {
			target = await realpath(candidate);
		} catch {
			throw new ServiceError(404, "File not found");
		}
		const root = await realpath(publicDir);
		const rel = relative(root, target);
		if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) throw new ServiceError(403, "Invalid path");
		const info = await stat(target);
		if (!info.isFile()) throw new ServiceError(404, "File not found");
		const types: Record<string, string> = {
			".html": "text/html; charset=utf-8",
			".js": "text/javascript; charset=utf-8",
			".css": "text/css; charset=utf-8",
			".svg": "image/svg+xml",
			".png": "image/png",
			".ico": "image/x-icon",
		};
		response.writeHead(200, {
			"Content-Type": types[extname(target)] ?? "application/octet-stream",
			"Cache-Control": "no-cache",
		});
		const content = request.method === "HEAD" ? undefined : await readFile(target);
		assertNotClosing();
		response.end(content);
	}
	try {
		await new Promise<void>((done, reject) => {
			server.once("error", reject);
			server.listen(options.port ?? 4317, "127.0.0.1", () => {
				server.off("error", reject);
				done();
			});
		});
	} catch (error) {
		unsubscribe();
		if (timer) clearTimeout(timer);
		server.closeAllConnections();
		throw error;
	}
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing listen address");
	return {
		url: `http://127.0.0.1:${address.port}`,
		close: () => {
			if (closePromise) return closePromise;
			let resolveClose!: () => void;
			let rejectClose!: (error: unknown) => void;
			closePromise = new Promise<void>((resolve, reject) => {
				resolveClose = resolve;
				rejectClose = (error) => reject(error);
			});
			closing = true;
			const cleanup = (async () => {
				unsubscribe();
				if (timer) clearTimeout(timer);
				for (const client of clients) client.end();
				clients.clear();
				const stopped = new Promise<void>((done, reject) =>
					server.close((error) => (error ? reject(error) : done())),
				);
				server.closeAllConnections();
				// The workspace group drains shared platform integrations after closing all project hosts.
				const shared = options.workspaces ? undefined : options;
				const mlEvaluationSettled = invokeCleanup(() => shared?.mlEvaluation?.settle());
				const mlflowSettled = invokeCleanup(() => shared?.mlflow?.settle());
				const platformSettled = invokeCleanup(() => options.platform?.settle());
				const evaluationSettled = invokeCleanup(() => shared?.evaluation?.settle());
				const serviceDisposed = invokeCleanup(() => service.dispose());
				const mlEvaluationResult = Promise.allSettled([mlEvaluationSettled]);
				// Keep ML open through accepted evaluations, then close it even if draining failed.
				const settleMl = () => invokeCleanup(() => shared?.ml?.settle());
				const mlSettled = mlEvaluationSettled.then(settleMl, settleMl);
				const cleanupResults = Promise.allSettled([
					stopped,
					platformSettled,
					mlflowSettled,
					mlSettled,
					evaluationSettled,
					serviceDisposed,
				]);
				const [mlEvaluationResults, results] = await Promise.all([mlEvaluationResult, cleanupResults]);
				const failed =
					mlEvaluationResults.find((result) => result.status === "rejected") ??
					results.find((result) => result.status === "rejected");
				if (failed?.status === "rejected") throw failed.reason;
			})();
			void cleanup.then(resolveClose, rejectClose);
			return closePromise;
		},
	};
}

function isMlflowRoute(path: string): boolean {
	return (
		path === "/api/ml/mlflow/status" || (path.startsWith("/api/ml/evaluations/runs/") && path.includes("/mlflow"))
	);
}

function json(response: ServerResponse, status: number, value: unknown): void {
	response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
	response.end(JSON.stringify(value));
}

async function readBody(
	request: IncomingMessage,
	limit: { bytes: number; description: string } = standardJsonBodyLimit,
): Promise<Record<string, unknown>> {
	const text = await new Promise<string>((done, reject) => {
		let size = 0;
		let exceeded = false;
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (exceeded) return;
			if (size > limit.bytes) {
				exceeded = true;
				chunks.length = 0;
				reject(new ServiceError(413, `Request body exceeds ${limit.description}`));
				return;
			}
			chunks.push(chunk);
		});
		request.on("end", () => {
			if (!exceeded) {
				try {
					done(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
				} catch {
					reject(new ServiceError(400, "Request body is not valid UTF-8"));
				}
			}
		});
		request.on("error", reject);
	});
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new ServiceError(400, "Invalid JSON body");
	}
	// Browser JSON is an untrusted boundary; only plain JSON objects enter route validation.
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new ServiceError(400, "JSON body must be an object");
	return value as Record<string, unknown>;
}

function stringField(body: Record<string, unknown>, name: string, limit: number): string {
	const value = body[name];
	if (typeof value !== "string" || !value.trim() || value.length > limit)
		throw new ServiceError(400, `Invalid ${name}`);
	return value;
}

function httpStatus(error: unknown): number {
	if (error instanceof ServiceError || error instanceof ProjectConfigError || error instanceof StudioError)
		return error.status;
	if (error instanceof MlIntegrationError || error instanceof MlDataError) return error.status;
	if (error instanceof MLPlatformError) return error.status >= 400 && error.status <= 599 ? error.status : 503;
	return 500;
}

function invokeCleanup(operation: () => Promise<void> | undefined): Promise<void> {
	try {
		return Promise.resolve(operation());
	} catch (error) {
		return Promise.reject(error);
	}
}

/** Each project owns a loopback origin so another tab cannot write through a stale project selection. */
export async function startWorkspaceServer(options: ServerOptions & { agentDir: string }) {
	type Host = Awaited<ReturnType<typeof startServer>>;
	const hosts = new Map<string, Promise<Host>>();
	let closing = false;
	const root = await realpath(options.service.snapshot().workspace.path);
	async function launch(cwd: string) {
		const service = await WorkbenchService.create({ cwd, agentDir: options.agentDir });
		try {
			const platform = await OpikIntegration.create(options.agentDir, () => service.captureExportSource());
			return await startServer({ ...options, service, platform, workspaces, port: 0 });
		} catch (error) {
			await service.dispose();
			throw error;
		}
	}
	const workspaces = {
		paths: () => [...hosts.keys()],
		async open(input: string): Promise<string> {
			if (
				!isAbsolute(input) ||
				input.includes("\0") ||
				(process.platform === "win32" && !/^[a-z]:[\\/]/i.test(input))
			)
				throw new ServiceError(400, "请输入本机工程目录的绝对路径。");
			let path: string;
			try {
				path = await realpath(input);
				if (!(await stat(path)).isDirectory()) throw new Error();
			} catch {
				throw new ServiceError(400, "找不到工程目录，请检查路径和访问权限。");
			}
			if (closing) throw new ServiceError(503, "工作台正在关闭。");
			let host = hosts.get(path);
			if (!host) {
				host = launch(path).catch(() => {
					hosts.delete(path);
					throw new ServiceError(500, "无法打开工程，请检查项目配置和访问权限。");
				});
				hosts.set(path, host);
			}
			return (await host).url;
		},
	};
	const first = startServer({ ...options, workspaces });
	hosts.set(root, first);
	const { url } = await first;
	let shutdown: Promise<void> | undefined;
	async function closeAll() {
		closing = true;
		const stopped = await Promise.allSettled([...hosts.values()].map(async (host) => (await host).close()));
		const shared = await Promise.allSettled([
			invokeCleanup(() => options.mlEvaluation?.settle()).finally(() => options.ml?.settle()),
			invokeCleanup(() => options.mlflow?.settle()),
			invokeCleanup(() => options.evaluation?.settle()),
		]);
		const failure = [...stopped, ...shared].find((result) => result.status === "rejected");
		if (failure) throw failure.reason;
	}
	return {
		url,
		close() {
			shutdown ??= closeAll();
			return shutdown;
		},
	};
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	let port = 4317;
	let cwd = process.cwd();
	let agentDir = join(homedir(), ".personal-agent", "agent");
	let keyFile: string | undefined;
	for (let index = 0; index < args.length; index += 2) {
		const name = args[index];
		const value = args[index + 1];
		if (!value) throw new Error(`Missing value for ${name}`);
		switch (name) {
			case "--port":
				port = Number(value);
				if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid port");
				break;
			case "--cwd":
				cwd = resolve(value);
				break;
			case "--agent-dir":
				agentDir = resolve(value);
				break;
			case "--api-key-file":
				keyFile = resolve(value);
				break;
			default:
				throw new Error(`Unknown option: ${name}`);
		}
	}
	if (keyFile) {
		let content: string;
		try {
			content = await readFile(keyFile, "utf8");
		} catch {
			throw new Error("Unable to read API key file");
		}
		const keys = content.match(/sk-[A-Za-z0-9_-]{12,}/g) ?? [];
		if (keys.length !== 1) throw new Error("API key file must contain exactly one DeepSeek key");
		process.env.DEEPSEEK_API_KEY = keys[0];
	}
	const service = await WorkbenchService.create({ cwd, agentDir });
	let platform: OpikIntegration | undefined;
	let ml: MlIntegration | undefined;
	let mlEvaluation: MlEvaluationService | undefined;
	let mlflow: MlflowIntegration | undefined;
	let evaluation: EvaluationIntegration | undefined;
	let host: Awaited<ReturnType<typeof startServer>>;
	try {
		platform = await OpikIntegration.create(agentDir, () => service.captureExportSource());
		ml = await MlIntegration.create(agentDir);
		mlEvaluation = new MlEvaluationService(agentDir, ml);
		mlflow = await MlflowIntegration.create(agentDir);
		evaluation = await EvaluationIntegration.create(agentDir, createPiSdkEvaluationRunner());
		host = await startWorkspaceServer({ agentDir, service, platform, ml, mlEvaluation, mlflow, evaluation, port });
	} catch (error) {
		await Promise.allSettled([invokeCleanup(() => mlEvaluation?.settle()), invokeCleanup(() => mlflow?.settle())]);
		await Promise.allSettled([
			invokeCleanup(() => platform?.settle()),
			invokeCleanup(() => ml?.settle()),
			invokeCleanup(() => evaluation?.settle()),
			invokeCleanup(() => service.dispose()),
		]);
		throw error;
	}
	console.log(`Personal Agent workbench: ${host.url}`);
	const stop = () => {
		void host.close().catch(() => {
			process.exitCode = 1;
		});
	};
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		await main();
	} catch (error) {
		console.error(`personal-web: ${safeError(error)}`);
		process.exitCode = 1;
	}
}
