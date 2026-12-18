import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { LabelStudioClient, parseLabelStudioTaskMarker } from "../src/ml/label-studio.ts";
import type { LabelStudioConfig, LabelStudioTask } from "../src/ml/platform-types.ts";
import { MLPlatformError } from "../src/ml/platform-types.ts";

const secret = "pat_client_private_value";
const variable = `LABEL_STUDIO_CLIENT_TEST_${process.pid}_${Date.now()}`;
const config: LabelStudioConfig = {
	url: "http://127.0.0.1:9876",
	credential: { kind: "environment", name: variable },
};

function accessToken(expiresAt = Date.now() / 1000 + 300): string {
	return `header.${Buffer.from(JSON.stringify({ exp: expiresAt })).toString("base64url")}.signature`;
}

function json(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function project(id: number): Record<string, unknown> {
	return {
		id,
		title: `project ${id}`,
		description: "description",
		label_config: "<View />",
		created_by: { id: 8, email: "private@example.invalid" },
	};
}

function projectWithTaskCount(id: number, taskCount: unknown): Record<string, unknown> {
	return { ...project(id), task_number: taskCount };
}

function task(id: number, meta: Record<string, unknown> | null = {}): LabelStudioTask {
	return { id, project: 7, data: { text: `text ${id}` }, meta };
}

function page(results: unknown[], count: number): Record<string, unknown> {
	return {
		count,
		next: "https://attacker.invalid/arbitrary-cursor",
		previous: null,
		results,
	};
}

function setup(handler: (url: URL, init: RequestInit, calls: URL[]) => Response | Promise<Response>) {
	process.env[variable] = secret;
	const calls: URL[] = [];
	const client = new LabelStudioClient(config, async (input, init = {}) => {
		const url = new URL(String(input));
		calls.push(url);
		return await handler(url, init, calls);
	});
	return { client, calls };
}

function authHandler(routes: (url: URL, init: RequestInit, calls: URL[]) => Response | Promise<Response>) {
	return (url: URL, init: RequestInit, calls: URL[]) => {
		if (url.pathname === "/api/token/refresh/") {
			assert.deepEqual(JSON.parse(String(init.body)), { refresh: secret });
			return json({ access: accessToken() });
		}
		return routes(url, init, calls);
	};
}

test("health is an unauthenticated liveness probe and identity returns only numeric account context", async () => {
	const { client, calls } = setup(
		authHandler((url, init) => {
			if (url.pathname === "/health/") {
				assert.equal(new Headers(init.headers).get("authorization"), null);
				return json({ status: "UP" });
			}
			if (url.pathname === "/api/current-user/whoami") {
				assert.match(new Headers(init.headers).get("authorization") ?? "", /^Bearer header\.[^.]+\.signature$/);
				return json({ id: 18, active_organization: 31, email: "private@example.invalid", token: secret });
			}
			throw new Error(`Unexpected endpoint ${url.pathname}`);
		}),
	);
	try {
		await client.health();
		assert.deepEqual(await client.identity(), { userId: 18, activeOrganizationId: 31 });
		assert.deepEqual(
			calls.map((url) => url.pathname),
			["/health/", "/api/token/refresh/", "/api/current-user/whoami"],
		);
		assert.equal(JSON.stringify(await client.identity()).includes(secret), false);
	} finally {
		delete process.env[variable];
	}
});

test("GET 401 refreshes credentials and replays only the safe read", async () => {
	let refreshes = 0;
	let reads = 0;
	const { client, calls } = setup((url, init) => {
		if (url.pathname === "/api/token/refresh/") {
			refreshes++;
			assert.deepEqual(JSON.parse(String(init.body)), { refresh: secret });
			return json({ access: accessToken() });
		}
		if (url.pathname === "/api/projects/") {
			reads++;
			if (reads === 1) return json({ error: secret }, 401);
			return json(page([], 0));
		}
		throw new Error(`Unexpected endpoint ${url.pathname}`);
	});
	try {
		assert.deepEqual(await client.listProjects(), []);
		assert.equal(refreshes, 2);
		assert.equal(reads, 2);
		assert.equal(calls.filter((url) => url.pathname === "/api/projects/").length, 2);
	} finally {
		delete process.env[variable];
	}
});

test("403 and failed authentication return generic errors without response or token contents", async () => {
	const { client } = setup(
		authHandler((url) => {
			if (url.pathname === "/api/projects/") return new Response(secret, { status: 403 });
			throw new Error(`Unexpected endpoint ${url.pathname}`);
		}),
	);
	try {
		await assert.rejects(client.listProjects(), (error: unknown) => {
			assert.ok(error instanceof MLPlatformError);
			assert.equal(error.status, 403);
			assert.equal(error.kind, "rejected");
			assert.equal(error.message.includes(secret), false);
			return true;
		});
	} finally {
		delete process.env[variable];
	}
});

test("project pagination is bounded and never follows server-provided cursors", async () => {
	const rows = Array.from({ length: 101 }, (_, index) => project(index + 1));
	const { client, calls } = setup(
		authHandler((url) => {
			if (url.pathname !== "/api/projects/") throw new Error(`Unexpected endpoint ${url.pathname}`);
			const pageNumber = Number(url.searchParams.get("page"));
			assert.equal(url.searchParams.get("page_size"), "100");
			return json(page(rows.slice((pageNumber - 1) * 100, pageNumber * 100), rows.length));
		}),
	);
	try {
		const projects = await client.listProjects();
		assert.equal(projects.length, 101);
		assert.deepEqual(projects[0], {
			id: 1,
			title: "project 1",
			description: "description",
			label_config: "<View />",
			ownerId: 8,
		});
		assert.equal(JSON.stringify(projects).includes("private@example.invalid"), false);
		assert.deepEqual(
			calls.filter((url) => url.pathname === "/api/projects/").map((url) => url.searchParams.get("page")),
			["1", "2"],
		);
		assert.equal(
			calls.some((url) => url.hostname === "attacker.invalid"),
			false,
		);
	} finally {
		delete process.env[variable];
	}
});

test("project listing rejects a count beyond the total result bound", async () => {
	const { client, calls } = setup(
		authHandler((url) => {
			if (url.pathname !== "/api/projects/") throw new Error(`Unexpected endpoint ${url.pathname}`);
			return json(page([], 5001));
		}),
	);
	try {
		await assert.rejects(client.listProjects(), (error: unknown) => {
			assert.ok(error instanceof MLPlatformError);
			assert.equal(error.status, 413);
			return true;
		});
		assert.equal(calls.filter((url) => url.pathname === "/api/projects/").length, 1);
	} finally {
		delete process.env[variable];
	}
});

test("project lookup and create parse only the frozen fields and return numeric owner IDs", async () => {
	let posts = 0;
	const { client, calls } = setup(
		authHandler((url, init) => {
			if (url.pathname === "/api/projects/7/" && init.method === "GET") return json(project(7));
			if (url.pathname === "/api/projects/" && init.method === "POST") {
				posts++;
				assert.deepEqual(JSON.parse(String(init.body)), {
					title: "created",
					description: "source",
					label_config: "<View />",
				});
				return json(project(9), 201);
			}
			throw new Error(`Unexpected request ${init.method} ${url.pathname}`);
		}),
	);
	try {
		assert.deepEqual(await client.project(7), {
			id: 7,
			title: "project 7",
			description: "description",
			label_config: "<View />",
			ownerId: 8,
		});
		assert.equal(
			(await client.createProject({ title: "created", description: "source", label_config: "<View />" })).id,
			9,
		);
		assert.equal(posts, 1);
		assert.equal(calls.filter((url) => url.pathname === "/api/token/refresh/").length, 1);
	} finally {
		delete process.env[variable];
	}
});

test("project rejects a response whose ID differs from the requested ID", async () => {
	const { client, calls } = setup(
		authHandler((url) => {
			if (url.pathname === "/api/projects/7/") return json(project(8));
			throw new Error(`Unexpected endpoint ${url.pathname}`);
		}),
	);
	try {
		await assert.rejects(
			client.project(7),
			(error: unknown) => error instanceof MLPlatformError && error.kind === "invalid-response",
		);
		assert.equal(calls.filter((url) => url.pathname === "/api/projects/7/").length, 1);
	} finally {
		delete process.env[variable];
	}
});

test("tasks reads bounded JSON arrays and treats only a later page 404 after a full page as completion", async () => {
	let taskPages = 0;
	const firstPage = Array.from({ length: 50 }, (_, index) => task(index + 1));
	const { client, calls } = setup(
		authHandler((url) => {
			if (url.pathname === "/api/projects/7/") return json(project(7));
			if (url.pathname === "/api/projects/7/tasks/") {
				taskPages++;
				assert.equal(url.searchParams.get("page_size"), "50");
				if (url.searchParams.get("page") === "1") return json(firstPage);
				return new Response("private permission detail", { status: 404 });
			}
			throw new Error(`Unexpected endpoint ${url.pathname}`);
		}),
	);
	try {
		const tasks = await client.tasks(7);
		assert.equal(tasks.length, 50);
		assert.equal(tasks[0].project, 7);
		assert.equal(tasks[0].data.sample_id, undefined);
		assert.equal(taskPages, 2);
		assert.equal(calls.filter((url) => url.pathname === "/api/projects/7/").length, 1);
	} finally {
		delete process.env[variable];
	}
});

test("tasks rejects a first-page 404, an envelope response, and collections over 2,000 tasks", async () => {
	const firstPage404 = setup(
		authHandler((url) => {
			if (url.pathname === "/api/projects/7/") return json(project(7));
			return new Response("hidden", { status: 404 });
		}),
	);
	const envelope = setup(
		authHandler((url) => {
			if (url.pathname === "/api/projects/7/") return json(project(7));
			return json({ results: [] });
		}),
	);
	const tooMany = setup(
		authHandler((url) => {
			if (url.pathname === "/api/projects/7/") return json(project(7));
			const pageNumber = Number(url.searchParams.get("page"));
			return json(
				Array.from({ length: pageNumber < 41 ? 50 : 1 }, (_, index) => task((pageNumber - 1) * 50 + index + 1)),
			);
		}),
	);
	try {
		await assert.rejects(firstPage404.client.tasks(7), (error: unknown) => {
			assert.ok(error instanceof MLPlatformError);
			assert.equal(error.status, 404);
			assert.equal(error.message.includes("hidden"), false);
			return true;
		});
		await assert.rejects(
			envelope.client.tasks(7),
			(error: unknown) => error instanceof MLPlatformError && error.kind === "invalid-response",
		);
		await assert.rejects(
			tooMany.client.tasks(7),
			(error: unknown) => error instanceof MLPlatformError && error.status === 413,
		);
		assert.equal(tooMany.calls.filter((url) => url.pathname === "/api/projects/7/tasks/").length, 41);
	} finally {
		delete process.env[variable];
	}
});

test("tasks accepts a first-page 404 only after confirming the project still has zero tasks", async () => {
	let projectReads = 0;
	const { client, calls } = setup(
		authHandler((url) => {
			if (url.pathname === "/api/projects/7/") {
				projectReads++;
				return json(projectWithTaskCount(7, 0));
			}
			if (url.pathname === "/api/projects/7/tasks/") return new Response("hidden", { status: 404 });
			throw new Error(`Unexpected endpoint ${url.pathname}`);
		}),
	);
	try {
		assert.deepEqual(await client.tasks(7), []);
		assert.equal(projectReads, 2);
		assert.deepEqual(
			calls.slice(1).map((url) => url.pathname),
			["/api/projects/7/", "/api/projects/7/tasks/", "/api/projects/7/"],
		);
	} finally {
		delete process.env[variable];
	}
});

test("tasks rejects a first-page 404 when the rechecked project now has tasks", async () => {
	let projectReads = 0;
	let taskReads = 0;
	const { client } = setup(
		authHandler((url) => {
			if (url.pathname === "/api/projects/7/") {
				projectReads++;
				return json(projectWithTaskCount(7, projectReads === 1 ? 0 : 1));
			}
			if (url.pathname === "/api/projects/7/tasks/") {
				taskReads++;
				return new Response("hidden", { status: 404 });
			}
			throw new Error(`Unexpected endpoint ${url.pathname}`);
		}),
	);
	try {
		await assert.rejects(client.tasks(7), (error: unknown) => {
			assert.ok(error instanceof MLPlatformError);
			assert.equal(error.status, 404);
			return true;
		});
		assert.equal(projectReads, 2);
		assert.equal(taskReads, 1);
	} finally {
		delete process.env[variable];
	}
});

test("tasks keeps the first-page 404 for missing or positive task counts", async () => {
	for (const projectResponse of [project(7), projectWithTaskCount(7, 1)]) {
		let projectReads = 0;
		let taskReads = 0;
		const { client } = setup(
			authHandler((url) => {
				if (url.pathname === "/api/projects/7/") {
					projectReads++;
					return json(projectResponse);
				}
				if (url.pathname === "/api/projects/7/tasks/") {
					taskReads++;
					return new Response("hidden", { status: 404 });
				}
				throw new Error(`Unexpected endpoint ${url.pathname}`);
			}),
		);
		try {
			await assert.rejects(client.tasks(7), (error: unknown) => {
				assert.ok(error instanceof MLPlatformError);
				assert.equal(error.status, 404);
				return true;
			});
			assert.equal(projectReads, 1);
			assert.equal(taskReads, 1);
		} finally {
			delete process.env[variable];
		}
	}
});

test("tasks rejects malformed project task counts before requesting a task page", async () => {
	for (const taskCount of [-1, 1.5, "0"]) {
		let taskReads = 0;
		const { client } = setup(
			authHandler((url) => {
				if (url.pathname === "/api/projects/7/") return json(projectWithTaskCount(7, taskCount));
				if (url.pathname === "/api/projects/7/tasks/") {
					taskReads++;
					return json([]);
				}
				throw new Error(`Unexpected endpoint ${url.pathname}`);
			}),
		);
		try {
			await assert.rejects(
				client.tasks(7),
				(error: unknown) => error instanceof MLPlatformError && error.kind === "invalid-response",
			);
			assert.equal(taskReads, 0);
		} finally {
			delete process.env[variable];
		}
	}
});

test("tasks does not accept an empty page if the project disappears before confirmation", async () => {
	let projectReads = 0;
	const { client } = setup(
		authHandler((url) => {
			if (url.pathname === "/api/projects/7/") {
				projectReads++;
				return projectReads === 1 ? json(projectWithTaskCount(7, 0)) : new Response("hidden", { status: 404 });
			}
			if (url.pathname === "/api/projects/7/tasks/") return new Response("hidden", { status: 404 });
			throw new Error(`Unexpected endpoint ${url.pathname}`);
		}),
	);
	try {
		await assert.rejects(client.tasks(7), (error: unknown) => {
			assert.ok(error instanceof MLPlatformError);
			assert.equal(error.status, 404);
			return true;
		});
		assert.equal(projectReads, 2);
	} finally {
		delete process.env[variable];
	}
});

test("tasks preserves authorization and server errors for an empty project", async () => {
	for (const status of [401, 403, 503]) {
		let projectReads = 0;
		const { client } = setup(
			authHandler((url) => {
				if (url.pathname === "/api/projects/7/") {
					projectReads++;
					return json(projectWithTaskCount(7, 0));
				}
				if (url.pathname === "/api/projects/7/tasks/") return new Response("hidden", { status });
				throw new Error(`Unexpected endpoint ${url.pathname}`);
			}),
		);
		try {
			await assert.rejects(client.tasks(7), (error: unknown) => {
				assert.ok(error instanceof MLPlatformError);
				assert.equal(error.status, status);
				return true;
			});
			assert.equal(projectReads, 1);
		} finally {
			delete process.env[variable];
		}
	}
});

test("tasks requires the project response ID to match the requested ID", async () => {
	let taskReads = 0;
	const { client } = setup(
		authHandler((url) => {
			if (url.pathname === "/api/projects/7/") return json(projectWithTaskCount(8, 0));
			if (url.pathname === "/api/projects/7/tasks/") {
				taskReads++;
				return new Response("hidden", { status: 404 });
			}
			throw new Error(`Unexpected endpoint ${url.pathname}`);
		}),
	);
	try {
		await assert.rejects(
			client.tasks(7),
			(error: unknown) => error instanceof MLPlatformError && error.kind === "invalid-response",
		);
		assert.equal(taskReads, 0);
	} finally {
		delete process.env[variable];
	}
});

test("source marker parsing ignores unrelated tasks and rejects malformed marker fields", () => {
	const marked = task(1, {
		codex_ml: {
			dataset_id: "dataset-1",
			content_sha256: "a".repeat(64),
			split: "train",
		},
	});
	assert.deepEqual(parseLabelStudioTaskMarker(marked), {
		dataset_id: "dataset-1",
		content_sha256: "a".repeat(64),
		split: "train",
	});
	assert.equal(parseLabelStudioTaskMarker({ ...task(2, {}), data: { text: "other task" } }), null);
	assert.equal(
		parseLabelStudioTaskMarker(task(3, { codex_ml: { dataset_id: "dataset-1", content_sha256: "bad" } })),
		null,
	);
});

test("task import returns numeric task IDs and does not replay a rejected or uncertain write", async () => {
	let importCalls = 0;
	const tasks = [
		{
			data: { sample_id: "s1", text: "first" },
			meta: { codex_ml: { dataset_id: "d1", content_sha256: "a".repeat(64) } },
		},
		{
			data: { sample_id: "s2", text: "second" },
			meta: { codex_ml: { dataset_id: "d1", content_sha256: "b".repeat(64) } },
		},
	];
	const successful = setup(
		authHandler((url, init) => {
			if (url.pathname !== "/api/projects/7/import") throw new Error(`Unexpected endpoint ${url.pathname}`);
			assert.equal(url.searchParams.get("return_task_ids"), "true");
			assert.deepEqual(JSON.parse(String(init.body)), tasks);
			return json({ task_ids: [101, 102] }, 201);
		}),
	);
	const rejected = setup((url, init) => {
		if (url.pathname === "/api/token/refresh/") return json({ access: accessToken() });
		if (url.pathname === "/api/projects/7/import") {
			importCalls++;
			assert.equal(init.method, "POST");
			return new Response(secret, { status: 401 });
		}
		throw new Error(`Unexpected request ${init.method} ${url.pathname}`);
	});
	const uncertain = setup((url, init) => {
		if (url.pathname === "/api/token/refresh/") return json({ access: accessToken() });
		if (url.pathname === "/api/projects/7/import") {
			importCalls++;
			return json({ server: "accepted but response lost" }, 503);
		}
		throw new Error(`Unexpected request ${init.method} ${url.pathname}`);
	});
	const networkFailure = setup((url, init) => {
		if (url.pathname === "/api/token/refresh/") return json({ access: accessToken() });
		if (url.pathname === "/api/projects/7/import") {
			importCalls++;
			throw new TypeError(`network error ${secret}`);
		}
		throw new Error(`Unexpected request ${init.method} ${url.pathname}`);
	});
	const invalidSuccess = setup((url, init) => {
		if (url.pathname === "/api/token/refresh/") return json({ access: accessToken() });
		if (url.pathname === "/api/projects/7/import") {
			importCalls++;
			return new Response("invalid private response", { status: 201 });
		}
		throw new Error(`Unexpected request ${init.method} ${url.pathname}`);
	});
	try {
		assert.deepEqual(await successful.client.importTasks(7, tasks), [101, 102]);
		await assert.rejects(rejected.client.importTasks(7, tasks), (error: unknown) => {
			assert.ok(error instanceof MLPlatformError);
			assert.equal(error.kind, "unauthenticated");
			assert.equal(error.writeOutcome, "rejected");
			assert.equal(error.message.includes(secret), false);
			return true;
		});
		await assert.rejects(uncertain.client.importTasks(7, tasks), (error: unknown) => {
			assert.ok(error instanceof MLPlatformError);
			assert.equal(error.kind, "unavailable");
			assert.equal(error.writeOutcome, "unknown");
			return true;
		});
		await assert.rejects(networkFailure.client.importTasks(7, tasks), (error: unknown) => {
			assert.ok(error instanceof MLPlatformError);
			assert.equal(error.kind, "unavailable");
			assert.equal(error.writeOutcome, "unknown");
			assert.equal(error.message.includes(secret), false);
			return true;
		});
		await assert.rejects(invalidSuccess.client.importTasks(7, tasks), (error: unknown) => {
			assert.ok(error instanceof MLPlatformError);
			assert.equal(error.kind, "invalid-response");
			assert.equal(error.writeOutcome, "unknown");
			assert.equal(error.message.includes("invalid private response"), false);
			return true;
		});
		assert.equal(importCalls, 4);
	} finally {
		delete process.env[variable];
	}
});

test("annotation reads validate only structural IDs and preserve result and optional attribution fields", async () => {
	const annotation = {
		id: 45,
		task: 12,
		project: 7,
		result: [{ from_name: "label", value: { choices: ["yes"] } }],
		was_cancelled: false,
		created_at: "2026-12-02T00:00:00Z",
		updated_at: "2026-12-02T00:01:00Z",
		completed_by: 18,
		created_username: "private@example.invalid",
	};
	const { client } = setup(
		authHandler((url) => {
			if (url.pathname === "/api/tasks/12/annotations/") return json([annotation]);
			throw new Error(`Unexpected endpoint ${url.pathname}`);
		}),
	);
	try {
		assert.deepEqual(await client.annotations(12), [
			{
				id: 45,
				task: 12,
				project: 7,
				result: annotation.result,
				was_cancelled: false,
				created_at: annotation.created_at,
				updated_at: annotation.updated_at,
				completed_by: 18,
			},
		]);
	} finally {
		delete process.env[variable];
	}
});

test("every request uses a timeout signal and rejects redirects without following them", async () => {
	let options: RequestInit | undefined;
	const { client, calls } = setup((_url, init) => {
		options = init;
		throw new DOMException(`redirect to ${secret}`, "TimeoutError");
	});
	try {
		await assert.rejects(client.health(), (error: unknown) => {
			assert.ok(error instanceof MLPlatformError);
			assert.equal(error.kind, "unavailable");
			assert.equal(error.message.includes(secret), false);
			return true;
		});
		assert.ok(options?.signal instanceof AbortSignal);
		assert.equal(options?.redirect, "error");
		assert.equal(calls.length, 1);
	} finally {
		delete process.env[variable];
	}
});

test("default fetch refuses redirects and aborts a stalled local faux server after five seconds", async () => {
	let mode: "redirect" | "stall" = "redirect";
	let redirected = false;
	const server = createServer((request, response) => {
		if (request.url === "/redirected") {
			redirected = true;
			response.end(JSON.stringify({ status: "UP" }));
			return;
		}
		if (mode === "redirect") {
			response.writeHead(302, { location: "/redirected" });
			response.end();
		}
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Local faux server did not bind");
	const client = new LabelStudioClient(
		{ url: `http://127.0.0.1:${address.port}`, credential: { kind: "environment", name: variable } },
		fetch,
	);
	try {
		await assert.rejects(
			client.health(),
			(error: unknown) => error instanceof MLPlatformError && error.kind === "unavailable",
		);
		assert.equal(redirected, false);
		mode = "stall";
		await assert.rejects(
			client.health(),
			(error: unknown) => error instanceof MLPlatformError && error.kind === "unavailable",
		);
		assert.equal(redirected, false);
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
		delete process.env[variable];
	}
});

test("oversized streamed JSON is cancelled and released without buffering the full response", async () => {
	let cancelled = false;
	let chunks = 0;
	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			chunks++;
			controller.enqueue(new Uint8Array(1024 * 1024));
		},
		cancel() {
			cancelled = true;
		},
	});
	const { client } = setup(() => new Response(stream));
	try {
		await assert.rejects(client.health(), (error: unknown) => {
			assert.ok(error instanceof MLPlatformError);
			assert.equal(error.kind, "invalid-response");
			return true;
		});
		assert.equal(cancelled, true);
		assert.ok(chunks <= 6, `Expected bounded reads, got ${chunks} chunks`);
	} finally {
		delete process.env[variable];
	}
});
