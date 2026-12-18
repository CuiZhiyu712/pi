import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AnnotationVersionQuota } from "../src/ml/annotation-quota.ts";
import { annotationVersionId, type StoredAnnotationVersion } from "../src/ml/annotations.ts";
import { DatasetStore } from "../src/ml/datasets.ts";
import { MlIntegration, MlIntegrationError } from "../src/ml/integration.ts";
import type { MlAnnotationVersion } from "../src/ml/integration-types.ts";
import { MLPlatformError } from "../src/ml/platform-types.ts";

interface FauxTask {
	id: number;
	project: number;
	data: { sample_id: string; text: string };
	meta: { codex_ml: { dataset_id: string; content_sha256: string; split?: string } };
}

interface FauxProject {
	id: number;
	title: string;
	description: string;
	label_config: string;
	created_by: { id: number };
}

interface FauxOptions {
	userId?: number;
	organizationId?: number | null;
	projectWrite?: "ok" | "lost-before" | "lost-after";
	importWrite?: "ok" | "lost-before" | "lost-after";
	projectRejectStatus?: 401 | 403;
	importRejectStatus?: 401 | 403;
	importRejectCount?: number;
	importNoWriteAttempts?: number[];
	importStarted?: () => void;
	importWait?: Promise<void>;
	duplicateImportedTaskIds?: boolean;
	annotations?: Map<number, unknown[]>;
}

interface FauxLabelStudio {
	dir: string;
	url: string;
	variable: string;
	options: FauxOptions;
	integration: () => Promise<MlIntegration>;
	projectPosts: number;
	importPosts: number;
	projects: FauxProject[];
	tasks: FauxTask[];
	unexpected: string[];
	close: () => Promise<void>;
}

const projectTitleMaxCodePoints = 50;

async function fauxLabelStudio(options: FauxOptions = {}): Promise<FauxLabelStudio> {
	const dir = await mkdtemp(join(tmpdir(), "ml-integration-"));
	const variable = `LABEL_STUDIO_INTEGRATION_${process.pid}_${Date.now()}_${Math.random().toString(16).slice(2)}`;
	process.env[variable] = "test-only-label-studio-pat";
	const projects: FauxProject[] = [];
	const tasks: FauxTask[] = [];
	const unexpected: string[] = [];
	let projectPosts = 0;
	let importPosts = 0;
	let nextTaskId = 100;
	const server: Server = createServer(async (request, response) => {
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		let body: unknown;
		if (request.method === "POST") {
			const chunks: Buffer[] = [];
			for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
			try {
				body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
			} catch {
				body = undefined;
			}
		}
		const json = (value: unknown, status = 200) => {
			response.statusCode = status;
			response.setHeader("content-type", "application/json");
			response.end(JSON.stringify(value));
		};
		if (url.pathname === "/health/" && request.method === "GET") return json({ status: "UP" });
		if (url.pathname === "/api/token/refresh/" && request.method === "POST")
			return json({
				access: `header.${Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + 600 })).toString("base64url")}.signature`,
			});
		if (url.pathname === "/api/current-user/whoami" && request.method === "GET")
			return json({
				id: options.userId ?? 7,
				active_organization: options.organizationId === undefined ? 8 : options.organizationId,
			});
		if (url.pathname === "/api/projects/" && request.method === "GET")
			return json({ count: projects.length, next: null, previous: null, results: projects });
		if (url.pathname === "/api/projects/" && request.method === "POST") {
			projectPosts++;
			const input = body as { title: string; description: string; label_config: string };
			if ([...input.title].length > projectTitleMaxCodePoints) return json({ error: "title too long" }, 400);
			if (projectPosts === 1 && options.projectRejectStatus)
				return json({ error: "hidden" }, options.projectRejectStatus);
			if (options.projectWrite === "lost-before") return json({ error: "hidden" }, 503);
			const project: FauxProject = {
				id: 50 + projectPosts,
				title: input.title,
				description: input.description,
				label_config: input.label_config,
				created_by: { id: options.userId ?? 7 },
			};
			projects.push(project);
			if (options.projectWrite === "lost-after") return json({ error: "hidden" }, 503);
			return json(project, 201);
		}
		const projectMatch = /^\/api\/projects\/(\d+)\/$/.exec(url.pathname);
		if (projectMatch && request.method === "GET") {
			const project = projects.find((candidate) => candidate.id === Number(projectMatch[1]));
			return project ? json(project) : json({ error: "hidden" }, 404);
		}
		const tasksMatch = /^\/api\/projects\/(\d+)\/tasks\/$/.exec(url.pathname);
		if (tasksMatch && request.method === "GET") {
			const projectTasks = tasks.filter((task) => task.project === Number(tasksMatch[1]));
			const page = Number(url.searchParams.get("page") ?? 1);
			const pageSize = Number(url.searchParams.get("page_size") ?? 50);
			const start = (page - 1) * pageSize;
			if (start >= projectTasks.length && page > 1) return json({ error: "hidden" }, 404);
			return json(projectTasks.slice(start, start + pageSize));
		}
		const importMatch = /^\/api\/projects\/(\d+)\/import$/.exec(url.pathname);
		if (importMatch && request.method === "POST") {
			importPosts++;
			if (options.importWrite === "lost-before") return json({ error: "hidden" }, 503);
			const inputTasks = body as FauxTask[];
			const rejectImport =
				options.importRejectStatus !== undefined && importPosts <= (options.importRejectCount ?? 1);
			const importedTasks = rejectImport
				? options.importNoWriteAttempts?.includes(importPosts)
					? []
					: inputTasks.slice(0, 1)
				: inputTasks;
			const ids = importedTasks.map((task) => {
				const id = nextTaskId++;
				const storedId = options.duplicateImportedTaskIds && task.data.sample_id === "s2" ? 100 : id;
				tasks.push({ ...task, id: storedId, project: Number(importMatch[1]) });
				return id;
			});
			if (rejectImport && options.importRejectStatus) return json({ error: "hidden" }, options.importRejectStatus);
			if (options.importWrite === "lost-after") return json({ error: "hidden" }, 503);
			options.importStarted?.();
			if (options.importWait) await options.importWait;
			return json({ task_ids: ids, task_count: ids.length }, 201);
		}
		const annotationMatch = /^\/api\/tasks\/(\d+)\/annotations\/$/.exec(url.pathname);
		if (annotationMatch && request.method === "GET")
			return json(options.annotations?.get(Number(annotationMatch[1])) ?? []);
		unexpected.push(`${request.method} ${url.pathname}`);
		return json({ error: "unexpected" }, 500);
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const url = `http://127.0.0.1:${address.port}`;
	await writeFile(join(dir, "platforms.json"), JSON.stringify({ labelStudio: { url, tokenEnv: variable } }));
	return {
		dir,
		url,
		variable,
		options,
		integration: () => MlIntegration.create(dir),
		get projectPosts() {
			return projectPosts;
		},
		get importPosts() {
			return importPosts;
		},
		projects,
		tasks,
		unexpected,
		close: async () => {
			await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
			delete process.env[variable];
			await rm(dir, { recursive: true, force: true });
		},
	};
}

async function dataset(integration: MlIntegration, labels = true, includeUnlabeled = false): Promise<string> {
	const samples = [
		{ sample_id: "s1", text: "first <text>", ...(labels ? { label: "A" } : {}), split: "train" },
		{ sample_id: "s2", text: "second & text", ...(labels ? { label: "B" } : {}), split: "test" },
	];
	if (includeUnlabeled) samples.push({ sample_id: "s3", text: "third", split: "validation" });
	const content = JSON.stringify(samples);
	const created = await integration.createDataset({
		name: "example",
		format: "json",
		content,
		...(labels ? {} : { classes: ["A", "B"] }),
	});
	return created.manifest.id;
}

test("local datasets remain available when Label Studio is disabled or profile configuration is invalid", async () => {
	const dir = await mkdtemp(join(tmpdir(), "ml-integration-disabled-"));
	try {
		const integration = await MlIntegration.create(dir);
		const id = await dataset(integration);
		assert.equal((await integration.status()).kind, "disabled");
		assert.equal((await integration.dataset(id)).manifest.id, id);
		await assert.rejects(
			integration.preview(id),
			(error: unknown) => error instanceof MLPlatformError && error.status === 503,
		);
		await writeFile(join(dir, "platforms.json"), "{bad");
		const invalid = await MlIntegration.create(dir);
		assert.equal((await invalid.status()).kind, "unavailable");
		assert.equal((await invalid.dataset(id)).manifest.id, id);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("preview contains exact project and task payloads without exporting source labels or writing remotely", async () => {
	const faux = await fauxLabelStudio();
	try {
		const integration = await faux.integration();
		const id = await dataset(integration);
		const preview = await integration.preview(id);
		assert.match(preview.previewId, /^[a-f0-9]{64}$/);
		assert.equal(preview.datasetId, id);
		assert.deepEqual(preview.target, { url: faux.url, userId: 7, organizationId: 8 });
		assert.equal(preview.project.title, `Personal ML: example (${id.slice(0, 8)})`);
		assert.equal(preview.project.label_config.includes('<Choice value="A" />'), true);
		assert.match(preview.project.label_config, /<Text name="text" value="\$text" \/>/);
		assert.equal(preview.tasks.length, 2);
		assert.deepEqual(preview.tasks[0], {
			data: { sample_id: "s1", text: "first <text>" },
			meta: { codex_ml: { dataset_id: id, content_sha256: id, split: "train" } },
		});
		assert.equal(JSON.stringify(preview.tasks).includes('"label":"A"'), false);
		assert.equal(faux.projectPosts, 0);
		assert.equal(faux.importPosts, 0);
		assert.deepEqual(faux.unexpected, []);
	} finally {
		await faux.close();
	}
});

test("long Unicode dataset names keep their manifest while project titles fit Label Studio's limit", async () => {
	const faux = await fauxLabelStudio();
	try {
		const integration = await faux.integration();
		const name = "🧬".repeat(80);
		const created = await integration.createDataset({
			name,
			format: "json",
			content: '[{"sample_id":"s1","text":"first","label":"A"},{"sample_id":"s2","text":"second","label":"B"}]',
		});
		const preview = await integration.preview(created.manifest.id);
		const projectState = await integration.sync(preview.previewId);
		assert.equal(projectState.kind, "prepared");
		if (projectState.kind !== "prepared") throw new Error("Expected the project to be prepared for task import");
		assert.equal(faux.projectPosts, 1);
		assert.equal(faux.projects.length, 1);
		assert.equal(projectState.stage, "tasks");
		assert.equal(created.manifest.name, name);
		assert.equal((await integration.dataset(created.manifest.id)).manifest.name, name);
		assert.equal([...preview.project.title].length, projectTitleMaxCodePoints);
		assert.equal(preview.project.title, `Personal ML: ${"🧬".repeat(26)} (${created.manifest.id.slice(0, 8)})`);
		assert.equal((await integration.sync(preview.previewId)).kind, "confirmed");
		const restarted = await faux.integration();
		assert.equal((await restarted.reconcile(preview.previewId)).kind, "confirmed");
		assert.equal((await restarted.preview(created.manifest.id)).previewId, preview.previewId);
		assert.equal(faux.projectPosts, 1);
		assert.equal(faux.importPosts, 1);
		assert.deepEqual(faux.unexpected, []);
	} finally {
		await faux.close();
	}
});

test("a persisted legacy title rejection retries under a new operation without replacing its claim", async () => {
	const faux = await fauxLabelStudio({ projectRejectStatus: 403 });
	try {
		const integration = await faux.integration();
		const name = "🧬".repeat(80);
		const created = await integration.createDataset({
			name,
			format: "json",
			content: '[{"sample_id":"s1","text":"first","label":"A"},{"sample_id":"s2","text":"second","label":"B"}]',
		});
		const oldPreview = await integration.preview(created.manifest.id);
		assert.equal((await integration.sync(oldPreview.previewId)).kind, "rejected");
		const oldOperationDir = join(faux.dir, "ml", "label-studio", "operations", oldPreview.previewId);
		const previewPath = join(oldOperationDir, "preview.json");
		const originalPreview = await readFile(previewPath, "utf8");
		const legacyTitle = `Personal ML: ${[...name].slice(0, 100).join("")} (${created.manifest.id.slice(0, 8)})`;
		const legacyPreview = originalPreview.replace(
			`"title":${JSON.stringify(oldPreview.project.title)}`,
			`"title":${JSON.stringify(legacyTitle)}`,
		);
		assert.notEqual(legacyPreview, originalPreview);
		await writeFile(previewPath, legacyPreview);
		const rejectedStatePath = join(oldOperationDir, "25-rejected-project.json");
		const rejectedState = await readFile(rejectedStatePath);
		const claimPath = join(oldOperationDir, "project.claim");
		const claim = await readFile(claimPath);

		const restarted = await faux.integration();
		assert.equal((await restarted.sync(oldPreview.previewId)).kind, "rejected");
		const retryPreview = await restarted.preview(created.manifest.id);
		assert.notEqual(retryPreview.previewId, oldPreview.previewId);
		assert.equal([...retryPreview.project.title].length, projectTitleMaxCodePoints);
		assert.equal(faux.projectPosts, 1);
		assert.equal(await readFile(previewPath, "utf8"), legacyPreview);
		assert.deepEqual(await readFile(rejectedStatePath), rejectedState);
		assert.deepEqual(await readFile(claimPath), claim);

		const project = await restarted.sync(retryPreview.previewId);
		assert.equal(project.kind, "prepared");
		assert.equal(await restarted.sync(oldPreview.previewId).then((state) => state.kind), "rejected");
		assert.equal(await restarted.sync(retryPreview.previewId).then((state) => state.kind), "confirmed");
		assert.equal(faux.projectPosts, 2);
		assert.equal(faux.importPosts, 1);
		assert.deepEqual(faux.unexpected, []);
	} finally {
		await faux.close();
	}
});

test("sync requires separate project and task confirmations, then shares same-instance imports", async () => {
	const faux = await fauxLabelStudio();
	try {
		const integration = await faux.integration();
		const id = await dataset(integration);
		const preview = await integration.preview(id);
		const projectState = await integration.sync(preview.previewId);
		assert.equal(projectState.kind, "prepared");
		if (projectState.kind !== "prepared") throw new Error("Expected the project confirmation boundary");
		assert.equal(projectState.stage, "tasks");
		assert.equal(projectState.projectId, 51);
		assert.equal(faux.projectPosts, 1);
		const [first, duplicate] = await Promise.all([
			integration.sync(preview.previewId),
			integration.sync(preview.previewId),
		]);
		assert.deepEqual(first, duplicate);
		assert.equal(first.kind, "confirmed");
		if (first.kind !== "confirmed") throw new Error("Expected a confirmed import");
		assert.equal(first.taskMap.length, 2);
		assert.equal(faux.importPosts, 1);
		assert.deepEqual((await integration.dataset(id)).samples.length, 2);
		assert.deepEqual(faux.unexpected, []);
	} finally {
		await faux.close();
	}
});

test("unknown project response reconciles by exact marker without reposting", async () => {
	const faux = await fauxLabelStudio({ projectWrite: "lost-after" });
	try {
		const integration = await faux.integration();
		const id = await dataset(integration);
		const preview = await integration.preview(id);
		const uncertain = await integration.sync(preview.previewId);
		assert.equal(uncertain.kind, "uncertain");
		const recovered = await integration.reconcile(preview.previewId);
		assert.equal(recovered.kind, "prepared");
		if (recovered.kind !== "prepared") throw new Error("Expected recovered project");
		assert.equal(recovered.stage, "tasks");
		assert.equal(recovered.projectId, 51);
		assert.equal(faux.projectPosts, 1);
	} finally {
		await faux.close();
	}
});

test("unknown project writes with zero or multiple exact markers remain uncertain", async () => {
	for (const write of ["lost-before", "lost-after"] as const) {
		const faux = await fauxLabelStudio({ projectWrite: write });
		try {
			const integration = await faux.integration();
			const id = await dataset(integration);
			const preview = await integration.preview(id);
			assert.equal((await integration.sync(preview.previewId)).kind, "uncertain");
			if (write === "lost-after") faux.projects.push({ ...faux.projects[0], id: 99 });
			assert.equal((await integration.reconcile(preview.previewId)).kind, "uncertain");
			assert.equal(faux.projectPosts, 1);
		} finally {
			await faux.close();
		}
	}
});

test("known project rejection creates a fresh attempt and keeps the rejected claim isolated", async () => {
	for (const status of [401, 403] as const) {
		const faux = await fauxLabelStudio({ projectRejectStatus: status });
		try {
			const first = await faux.integration();
			const id = await dataset(first);
			const rejectedPreview = await first.preview(id);
			const rejected = await first.sync(rejectedPreview.previewId);
			assert.equal(rejected.kind, "rejected");
			if (rejected.kind !== "rejected") throw new Error("Expected an explicit project rejection");
			assert.equal(rejected.stage, "project");
			const second = await faux.integration();
			const [retryPreview, concurrentRetryPreview] = await Promise.all([first.preview(id), second.preview(id)]);
			assert.notEqual(retryPreview.previewId, rejectedPreview.previewId);
			assert.equal(concurrentRetryPreview.previewId, retryPreview.previewId);
			assert.equal((await first.sync(rejectedPreview.previewId)).kind, "rejected");
			const project = await first.sync(retryPreview.previewId);
			assert.equal(project.kind, "prepared");
			if (project.kind !== "prepared") throw new Error("Expected retry project confirmation");
			assert.equal(project.stage, "tasks");
			assert.equal((await first.sync(retryPreview.previewId)).kind, "confirmed");
			assert.equal(faux.projectPosts, 2);
			assert.equal(faux.importPosts, 1);
		} finally {
			await faux.close();
		}
	}
});

test("unknown import response reconciles exact remote tasks and never posts twice", async () => {
	const faux = await fauxLabelStudio({ importWrite: "lost-after" });
	try {
		const integration = await faux.integration();
		const id = await dataset(integration);
		const preview = await integration.preview(id);
		await integration.sync(preview.previewId);
		assert.equal((await integration.sync(preview.previewId)).kind, "uncertain");
		const recovered = await integration.reconcile(preview.previewId);
		assert.equal(recovered.kind, "confirmed");
		assert.equal(faux.importPosts, 1);
		assert.equal((await integration.sync(preview.previewId)).kind, "confirmed");
		assert.equal(faux.importPosts, 1);
	} finally {
		await faux.close();
	}
});

test("unknown import with no recovered tasks remains uncertain and does not post again", async () => {
	const faux = await fauxLabelStudio({ importWrite: "lost-before" });
	try {
		const integration = await faux.integration();
		const id = await dataset(integration);
		const preview = await integration.preview(id);
		await integration.sync(preview.previewId);
		assert.equal((await integration.sync(preview.previewId)).kind, "uncertain");
		assert.equal((await integration.reconcile(preview.previewId)).kind, "uncertain");
		assert.equal(faux.tasks.length, 0);
		assert.equal(faux.importPosts, 1);
	} finally {
		await faux.close();
	}
});

test("known import rejection retries only verified missing tasks in the same project", async () => {
	const faux = await fauxLabelStudio({ importRejectStatus: 403 });
	try {
		const integration = await faux.integration();
		const id = await dataset(integration);
		const rejectedPreview = await integration.preview(id);
		assert.equal((await integration.sync(rejectedPreview.previewId)).kind, "prepared");
		const rejected = await integration.sync(rejectedPreview.previewId);
		assert.equal(rejected.kind, "rejected");
		if (rejected.kind !== "rejected") throw new Error("Expected an explicit task rejection");
		assert.equal(rejected.stage, "tasks");
		assert.equal(faux.tasks.length, 1);
		const retryPreview = await integration.preview(id);
		assert.notEqual(retryPreview.previewId, rejectedPreview.previewId);
		assert.equal(retryPreview.tasks.length, 1);
		assert.equal(retryPreview.tasks[0].data.sample_id, "s2");
		const confirmed = await integration.sync(retryPreview.previewId);
		assert.equal(confirmed.kind, "confirmed");
		if (confirmed.kind !== "confirmed") throw new Error("Expected complete task mapping");
		assert.equal(confirmed.taskMap.length, 2);
		assert.equal(faux.projectPosts, 1);
		assert.equal(faux.importPosts, 2);
		assert.deepEqual(faux.tasks.map((task) => task.data.sample_id).sort(), ["s1", "s2"]);
	} finally {
		await faux.close();
	}
});

test("repeated task rejections preserve project marker lineage and the latest confirmed retry", async () => {
	const faux = await fauxLabelStudio({
		importRejectStatus: 403,
		importRejectCount: 2,
		importNoWriteAttempts: [2],
	});
	try {
		const integration = await faux.integration();
		const id = await dataset(integration);
		const firstPreview = await integration.preview(id);
		assert.equal((await integration.sync(firstPreview.previewId)).kind, "prepared");
		assert.equal((await integration.sync(firstPreview.previewId)).kind, "rejected");
		const secondPreview = await integration.preview(id);
		assert.equal(secondPreview.tasks.length, 1);
		assert.equal((await integration.sync(secondPreview.previewId)).kind, "rejected");
		const thirdPreview = await integration.preview(id);
		assert.equal(thirdPreview.tasks.length, 1);
		assert.equal(thirdPreview.project.description, firstPreview.project.description);
		const confirmed = await integration.sync(thirdPreview.previewId);
		assert.equal(confirmed.kind, "confirmed");
		assert.equal(faux.projectPosts, 1);
		assert.equal(faux.importPosts, 3);
		for (let attempt = 0; attempt < 2; attempt++) {
			const repeatedPreview = await integration.preview(id);
			assert.equal(repeatedPreview.previewId, thirdPreview.previewId);
			const view = (await integration.list())[0];
			assert.equal(view.sync.kind, "confirmed");
			if (view.sync.kind !== "confirmed") throw new Error("Expected the latest retry to remain active");
			assert.equal(view.sync.operationId, thirdPreview.previewId);
			assert.equal((await integration.annotations(id)).rows.length, 2);
		}
		faux.options.userId = 8;
		const otherTargetPreview = await integration.preview(id);
		const otherTargetView = (await integration.list())[0];
		assert.equal(otherTargetView.sync.kind, "prepared");
		if (otherTargetView.sync.kind !== "prepared") throw new Error("Expected the other target preview to be prepared");
		assert.equal(otherTargetView.sync.operationId, otherTargetPreview.previewId);
		faux.options.userId = 7;
		const switchedBackPreview = await integration.preview(id);
		assert.equal(switchedBackPreview.previewId, thirdPreview.previewId);
		const switchedBackView = (await integration.list())[0];
		assert.equal(switchedBackView.sync.kind, "confirmed");
		if (switchedBackView.sync.kind !== "confirmed")
			throw new Error("Expected the latest target A retry to remain active");
		assert.equal(switchedBackView.sync.operationId, thirdPreview.previewId);
		assert.equal((await integration.annotations(id)).rows.length, 2);
		assert.equal(faux.projectPosts, 1);
		assert.equal(faux.importPosts, 3);
	} finally {
		await faux.close();
	}
});

test("previewing a prepared task retry keeps its operation active without posting again", async () => {
	const faux = await fauxLabelStudio({ importRejectStatus: 403 });
	try {
		const integration = await faux.integration();
		const id = await dataset(integration);
		const initialPreview = await integration.preview(id);
		assert.equal((await integration.sync(initialPreview.previewId)).kind, "prepared");
		assert.equal((await integration.sync(initialPreview.previewId)).kind, "rejected");
		const retryPreview = await integration.preview(id);
		assert.equal(retryPreview.tasks.length, 1);
		const repeatedPreview = await integration.preview(id);
		assert.equal(repeatedPreview.previewId, retryPreview.previewId);
		const view = (await integration.list())[0];
		assert.equal(view.sync.kind, "prepared");
		if (view.sync.kind !== "prepared") throw new Error("Expected the prepared task retry to remain active");
		assert.equal(view.sync.stage, "tasks");
		assert.equal(view.sync.operationId, retryPreview.previewId);
		assert.equal(faux.projectPosts, 1);
		assert.equal(faux.importPosts, 1);
	} finally {
		await faux.close();
	}
});

test("duplicate task IDs from a malformed import mapping cannot be confirmed", async () => {
	const faux = await fauxLabelStudio({ duplicateImportedTaskIds: true });
	try {
		const integration = await faux.integration();
		const id = await dataset(integration);
		const preview = await integration.preview(id);
		await integration.sync(preview.previewId);
		const state = await integration.sync(preview.previewId);
		assert.equal(state.kind, "uncertain");
		assert.equal(faux.importPosts, 1);
	} finally {
		await faux.close();
	}
});

test("unknown imports with changed or duplicate source markers remain uncertain", async () => {
	for (const mutation of ["changed-text", "duplicate-marker"] as const) {
		const faux = await fauxLabelStudio({ importWrite: "lost-before" });
		try {
			const integration = await faux.integration();
			const id = await dataset(integration);
			const preview = await integration.preview(id);
			await integration.sync(preview.previewId);
			assert.equal((await integration.sync(preview.previewId)).kind, "uncertain");
			if (mutation === "changed-text") {
				faux.tasks.push({ ...preview.tasks[0], id: 100, project: 51 });
				faux.tasks[0].data.text = "changed source text";
			} else {
				faux.tasks.push({ ...preview.tasks[0], id: 999, project: 51 });
			}
			assert.equal((await integration.reconcile(preview.previewId)).kind, "uncertain");
			assert.equal(faux.importPosts, 1);
		} finally {
			await faux.close();
		}
	}
});

test("reconciliation rejects a complete-looking task map with duplicate remote IDs", async () => {
	const faux = await fauxLabelStudio({ importWrite: "lost-before" });
	try {
		const integration = await faux.integration();
		const id = await dataset(integration);
		const preview = await integration.preview(id);
		await integration.sync(preview.previewId);
		await integration.sync(preview.previewId);
		faux.tasks.push({ ...preview.tasks[0], id: 100, project: 51 }, { ...preview.tasks[1], id: 100, project: 51 });
		assert.equal((await integration.reconcile(preview.previewId)).kind, "uncertain");
		assert.equal(faux.importPosts, 1);
	} finally {
		await faux.close();
	}
});

test("a restarted integration treats a submitted state as uncertain and never resends", async () => {
	const faux = await fauxLabelStudio({ importWrite: "lost-before" });
	try {
		const integration = await faux.integration();
		const id = await dataset(integration);
		const preview = await integration.preview(id);
		await integration.sync(preview.previewId);
		assert.equal((await integration.sync(preview.previewId)).kind, "uncertain");
		await unlink(join(faux.dir, "ml", "label-studio", "operations", preview.previewId, "50-uncertain-tasks.json"));
		const restarted = await faux.integration();
		assert.equal((await restarted.sync(preview.previewId)).kind, "uncertain");
		assert.equal(faux.importPosts, 1);
	} finally {
		await faux.close();
	}
});

test("a changed Label Studio URL cannot use an old preview", async () => {
	const faux = await fauxLabelStudio();
	try {
		const integration = await faux.integration();
		const id = await dataset(integration);
		const preview = await integration.preview(id);
		await writeFile(
			join(faux.dir, "platforms.json"),
			JSON.stringify({ labelStudio: { url: "http://127.0.0.1:1", tokenEnv: faux.variable } }),
		);
		await assert.rejects(
			integration.sync(preview.previewId),
			(error: unknown) => error instanceof MlIntegrationError && error.status === 409,
		);
		assert.equal(faux.projectPosts, 0);
	} finally {
		await faux.close();
	}
});

test("a new target preview becomes the dataset's current sync without reusing the old project", async () => {
	const faux = await fauxLabelStudio();
	try {
		const integration = await faux.integration();
		const id = await dataset(integration);
		const original = await integration.preview(id);
		await integration.sync(original.previewId);
		assert.equal((await integration.sync(original.previewId)).kind, "confirmed");
		faux.options.userId = 8;
		const changed = await integration.preview(id);
		assert.notEqual(changed.previewId, original.previewId);
		const view = await integration.list();
		assert.equal(view[0].sync.kind, "prepared");
		if (view[0].sync.kind !== "prepared") throw new Error("Expected the new target preview");
		assert.equal(view[0].sync.target.userId, 8);
		assert.equal(faux.projectPosts, 1);
		assert.equal(faux.importPosts, 1);
	} finally {
		await faux.close();
	}
});

test("preview rejects fewer than two classes and escapes XML category values", async () => {
	const faux = await fauxLabelStudio();
	try {
		const integration = await faux.integration();
		const oneClass = await integration.createDataset({
			name: "one class",
			format: "json",
			content: '[{"sample_id":"a","text":"text"}]',
			classes: ["only"],
		});
		await assert.rejects(
			integration.preview(oneClass.manifest.id),
			(error: unknown) => error instanceof MLPlatformError && error.status === 400,
		);
		const special = await integration.createDataset({
			name: "xml classes",
			format: "json",
			content: JSON.stringify([
				{ sample_id: "a", text: "text", label: 'A & <B> "one"' },
				{ sample_id: "b", text: "text", label: "C's" },
			]),
		});
		const preview = await integration.preview(special.manifest.id);
		assert.match(preview.project.label_config, /A &amp; &lt;B&gt; &quot;one&quot;/);
		assert.match(preview.project.label_config, /C&apos;s/);
		assert.equal(faux.projectPosts, 0);
		assert.equal(faux.importPosts, 0);
	} finally {
		await faux.close();
	}
});

test("preview rejects task payloads that expand past the 2 MiB send limit", async () => {
	const faux = await fauxLabelStudio();
	try {
		const integration = await faux.integration();
		const content = `sample_id,text,label\ns1,"${"\0".repeat(400_000)}",A\ns2,plain,B\n`;
		const created = await integration.createDataset({ name: "expanded payload", format: "csv", content });
		await assert.rejects(
			integration.preview(created.manifest.id),
			(error: unknown) => error instanceof MlIntegrationError && error.status === 413,
		);
		assert.equal(faux.projectPosts, 0);
		assert.equal(faux.importPosts, 0);
	} finally {
		await faux.close();
	}
});

test("a second integration instance cannot repeat a claimed import", async () => {
	const faux = await fauxLabelStudio({ importWrite: "lost-before" });
	try {
		const first = await faux.integration();
		const id = await dataset(first);
		const preview = await first.preview(id);
		await first.sync(preview.previewId);
		assert.equal((await first.sync(preview.previewId)).kind, "uncertain");
		const second = await faux.integration();
		assert.equal((await second.sync(preview.previewId)).kind, "uncertain");
		assert.equal(faux.importPosts, 1);
	} finally {
		await faux.close();
	}
});

test("concurrent same-target instances share one task import claim", async () => {
	const faux = await fauxLabelStudio({ importWrite: "lost-after" });
	try {
		const first = await faux.integration();
		const id = await dataset(first);
		const preview = await first.preview(id);
		assert.equal((await first.sync(preview.previewId)).kind, "prepared");
		const second = await faux.integration();
		await Promise.all([first.sync(preview.previewId), second.sync(preview.previewId)]);
		assert.equal(faux.importPosts, 1);
		assert.equal((await first.reconcile(preview.previewId)).kind, "confirmed");
	} finally {
		await faux.close();
	}
});

test("an old target can finish after a new preview without replacing the active intent", async () => {
	let releaseImport: (() => void) | undefined;
	let signalImportStarted: (() => void) | undefined;
	const importWait = new Promise<void>((resolve) => {
		releaseImport = resolve;
	});
	const importStarted = new Promise<void>((resolve) => {
		signalImportStarted = resolve;
	});
	const faux = await fauxLabelStudio({
		importStarted: () => signalImportStarted?.(),
		importWait,
	});
	try {
		const integration = await faux.integration();
		const id = await dataset(integration);
		const oldPreview = await integration.preview(id);
		assert.equal((await integration.sync(oldPreview.previewId)).kind, "prepared");
		const oldSync = integration.sync(oldPreview.previewId);
		await importStarted;
		const submittedPath = join(
			faux.dir,
			"ml",
			"label-studio",
			"operations",
			oldPreview.previewId,
			"40-submitted-tasks.json",
		);
		const submittedSidecar = JSON.parse(await readFile(submittedPath, "utf8"));
		assert.equal(submittedSidecar.state.kind, "submitted");
		faux.options.userId = 8;
		const newPreview = await integration.preview(id);
		assert.notEqual(newPreview.previewId, oldPreview.previewId);
		const restarted = await faux.integration();
		const activeBeforeOldFinish = (await restarted.list())[0].sync;
		assert.equal(activeBeforeOldFinish.kind, "prepared");
		if (activeBeforeOldFinish.kind !== "prepared") throw new Error("Expected the new target's prepared state");
		assert.equal(activeBeforeOldFinish.operationId, newPreview.previewId);
		assert.ok(
			(await restarted.list())[0].pendingOperations.some(
				(operation) => operation.operationId === oldPreview.previewId,
			),
		);
		const submittedAfterList = JSON.parse(await readFile(submittedPath, "utf8"));
		assert.equal(submittedAfterList.state.kind, "submitted");
		assert.equal(submittedAfterList.updatedAt, submittedSidecar.updatedAt);
		releaseImport?.();
		assert.equal((await oldSync).kind, "confirmed");
		const activeAfterOldFinish = (await restarted.list())[0].sync;
		assert.equal(activeAfterOldFinish.kind, "prepared");
		if (activeAfterOldFinish.kind !== "prepared")
			throw new Error("Expected old completion not to replace active intent");
		assert.equal(activeAfterOldFinish.operationId, newPreview.previewId);
		assert.equal(faux.importPosts, 1);
	} finally {
		releaseImport?.();
		await faux.close();
	}
});

test("an older uncertain operation stays visible and can reconcile without replacing the active target", async () => {
	const faux = await fauxLabelStudio({ importWrite: "lost-after" });
	try {
		const integration = await faux.integration();
		const id = await dataset(integration);
		const oldPreview = await integration.preview(id);
		assert.equal((await integration.sync(oldPreview.previewId)).kind, "prepared");
		assert.equal((await integration.sync(oldPreview.previewId)).kind, "uncertain");
		faux.options.importWrite = "ok";
		faux.options.userId = 8;
		const activePreview = await integration.preview(id);
		assert.equal((await integration.sync(activePreview.previewId)).kind, "prepared");
		assert.equal((await integration.sync(activePreview.previewId)).kind, "confirmed");
		const listed = (await integration.list())[0];
		const activeState = listed.sync;
		assert.equal(activeState.kind, "confirmed");
		if (activeState.kind !== "confirmed") throw new Error("Expected the active target to be confirmed");
		const activeOperationId = activeState.operationId;
		assert.equal(activeOperationId, activePreview.previewId);
		const oldPending = listed.pendingOperations.find((operation) => operation.operationId === oldPreview.previewId);
		assert.ok(oldPending);
		assert.equal(oldPending.kind, "uncertain");
		assert.equal(oldPending.stage, "tasks");
		assert.deepEqual(oldPending.target, { url: faux.url, userId: 7, organizationId: 8 });
		faux.options.userId = 7;
		assert.equal((await integration.reconcile(oldPreview.previewId)).kind, "confirmed");
		const afterReconcile = (await integration.list())[0];
		const activeStateAfterReconcile = afterReconcile.sync;
		assert.equal(activeStateAfterReconcile.kind, "confirmed");
		if (activeStateAfterReconcile.kind !== "confirmed")
			throw new Error("Expected reconciliation to preserve the confirmed active target");
		const activeOperationIdAfterReconcile = activeStateAfterReconcile.operationId;
		assert.equal(activeOperationIdAfterReconcile, activePreview.previewId);
		assert.ok(!afterReconcile.pendingOperations.some((operation) => operation.operationId === oldPreview.previewId));
	} finally {
		await faux.close();
	}
});

test("confirmed state for 2,000 samples survives restart and annotation reads without resending", async () => {
	const faux = await fauxLabelStudio();
	try {
		const integration = await faux.integration();
		const samples = Array.from({ length: 2000 }, (_, index) => ({
			sample_id: `sample-${index.toString().padStart(4, "0")}`,
			text: `sample text ${index}`,
			label: index % 2 === 0 ? "A" : "B",
		}));
		const created = await integration.createDataset({
			name: "large valid dataset",
			format: "json",
			content: JSON.stringify(samples),
		});
		const preview = await integration.preview(created.manifest.id);
		assert.equal(preview.tasks.length, 2000);
		assert.equal((await integration.sync(preview.previewId)).kind, "prepared");
		const confirmed = await integration.sync(preview.previewId);
		assert.equal(confirmed.kind, "confirmed");
		if (confirmed.kind !== "confirmed") throw new Error("Expected a full task map");
		assert.equal(confirmed.taskMap.length, 2000);
		const restarted = await faux.integration();
		const listed = (await restarted.list())[0];
		assert.equal(listed.sync.kind, "confirmed");
		if (listed.sync.kind !== "confirmed") throw new Error("Expected confirmed state after restart");
		assert.equal(listed.sync.taskMap.length, 2000);
		const version = await restarted.annotations(created.manifest.id);
		assert.equal(version.unlabeledCount, 2000);
		assert.equal((await restarted.list())[0].annotationVersions[0].id, version.id);
		assert.equal(faux.projectPosts, 1);
		assert.equal(faux.importPosts, 1);
	} finally {
		await faux.close();
	}
});

test("annotation history stops at 1,000 versions and retains old versions and dataset", async (context) => {
	const annotations = new Map<number, unknown[]>([[100, []]]);
	const faux = await fauxLabelStudio({ annotations });
	try {
		const integration = await faux.integration();
		const created = await integration.createDataset({
			name: "quota dataset",
			format: "json",
			content: '[{"sample_id":"s1","text":"source","label":"A"}]',
			classes: ["A", "B"],
		});
		const preview = await integration.preview(created.manifest.id);
		assert.equal((await integration.sync(preview.previewId)).kind, "prepared");
		assert.equal((await integration.sync(preview.previewId)).kind, "confirmed");
		const makeSnapshot = (annotationId: number): StoredAnnotationVersion => {
			const updatedAt = new Date(Date.UTC(2026, 0, 1) + annotationId).toISOString();
			const rows = [
				{
					sampleId: "s1",
					taskId: 100,
					status: "consistent" as const,
					resolvedLabel: "B",
					annotations: [{ id: annotationId, label: "B", updatedAt }],
				},
			];
			const source = [{ taskId: 100, annotationId, updatedAt }];
			const id = annotationVersionId(created.manifest.id, 51, preview.previewId, rows, source);
			const annotationVersion: MlAnnotationVersion = {
				id,
				datasetId: created.manifest.id,
				projectId: 51,
				createdAt: updatedAt,
				labeledCount: 1,
				unlabeledCount: 0,
				conflictCount: 0,
				rows,
			};
			return { version: 2, operationId: preview.previewId, source, annotationVersion };
		};
		const makeRemoteAnnotation = (annotationId: number) => ({
			id: annotationId,
			task: 100,
			project: 51,
			result: [{ from_name: "label", to_name: "text", type: "choices", value: { choices: ["B"] } }],
			created_at: "2026-12-02T00:00:00.000Z",
			updated_at: new Date(Date.UTC(2026, 0, 1) + annotationId).toISOString(),
		});
		const quota = new AnnotationVersionQuota(join(faux.dir, "ml", "label-studio", "annotations"));
		const versionIds = new Set<string>();
		for (let id = 1; id <= 1000; id++) {
			const stored = makeSnapshot(id);
			assert.deepEqual(
				await quota.publish(created.manifest.id, stored.annotationVersion.id, JSON.stringify(stored)),
				{ kind: "created" },
			);
			versionIds.add(stored.annotationVersion.id);
		}
		assert.equal(versionIds.size, 1000);
		annotations.set(100, [makeRemoteAnnotation(1000)]);
		assert.equal((await integration.annotations(created.manifest.id)).id, makeSnapshot(1000).annotationVersion.id);
		annotations.set(100, [makeRemoteAnnotation(1001)]);
		await assert.rejects(
			integration.annotations(created.manifest.id),
			(error: unknown) => error instanceof MlIntegrationError && error.status === 413,
		);
		assert.equal((await quota.versionIds(created.manifest.id)).length, 1000);

		let datasetReads = 0;
		const originalRead = DatasetStore.prototype.read;
		context.mock.method(DatasetStore.prototype, "read", function (this: DatasetStore, id: string) {
			datasetReads++;
			return originalRead.call(this, id);
		});
		const listed = (await integration.list())[0];
		assert.equal(listed.annotationVersions.length, 1000);
		assert.equal(datasetReads, 3);
		assert.equal((await integration.dataset(created.manifest.id)).samples[0].label, "A");
		assert.equal(faux.projectPosts, 1);
		assert.equal(faux.importPosts, 1);
	} finally {
		await faux.close();
	}
});

test("annotation pulls preserve unlabeled rows, conflicts, immutable versions, and source labels", async () => {
	const annotations = new Map<number, unknown[]>([
		[
			100,
			[
				{
					id: 1,
					task: 100,
					project: 51,
					result: [{ from_name: "label", to_name: "text", type: "choices", value: { choices: ["A"] } }],
					created_at: "2026-12-02T00:00:00.123456Z",
					updated_at: "2026-12-02T00:00:00.123456Z",
					completed_by: 4,
				},
			],
		],
		[
			101,
			[
				{
					id: 2,
					task: 101,
					project: 51,
					result: [{ from_name: "label", to_name: "text", type: "choices", value: { choices: ["A"] } }],
					created_at: "2026-12-02T00:00:00.123456Z",
					updated_at: "2026-12-02T00:00:00.123456Z",
					completed_by: 4,
				},
				{
					id: 3,
					task: 101,
					project: 51,
					result: [{ from_name: "label", to_name: "text", type: "choices", value: { choices: ["B"] } }],
					created_at: "2026-12-02T00:00:00.123456Z",
					updated_at: "2026-12-02T00:00:00.123456Z",
					completed_by: 5,
				},
			],
		],
		[102, []],
	]);
	const faux = await fauxLabelStudio({ annotations });
	try {
		const integration = await faux.integration();
		const id = await dataset(integration, true, true);
		const preview = await integration.preview(id);
		await integration.sync(preview.previewId);
		await integration.sync(preview.previewId);
		const version = await integration.annotations(id);
		assert.equal(version.rows[0].status, "consistent");
		if (version.rows[0].status !== "consistent") throw new Error("Expected resolved annotation");
		assert.equal(version.rows[0].resolvedLabel, "A");
		assert.equal(version.rows[1].status, "conflict");
		assert.equal(version.rows[1].annotations.length, 2);
		assert.deepEqual(version.rows[2], {
			sampleId: "s3",
			taskId: 102,
			split: "validation",
			status: "unlabeled",
			annotations: [],
		});
		assert.equal(version.conflictCount, 1);
		assert.equal(version.labeledCount, 1);
		assert.equal(version.unlabeledCount, 1);
		const listed = await integration.list();
		assert.equal(listed[0].annotationVersions[0].id, version.id);
		const repeated = await integration.annotations(id);
		assert.equal(repeated.id, version.id);
		annotations.set(101, [...(annotations.get(101) ?? [])].reverse());
		assert.equal((await integration.annotations(id)).id, version.id);
		annotations.set(100, [
			{
				id: 1,
				task: 100,
				project: 51,
				result: [{ from_name: "label", to_name: "text", type: "choices", value: { choices: ["B"] } }],
				created_at: "2026-12-02T00:00:00.123456Z",
				updated_at: "2026-12-02T00:00:00.223456Z",
				completed_by: 4,
			},
		]);
		const changed = await integration.annotations(id);
		assert.notEqual(changed.id, version.id);
		assert.equal((await integration.list())[0].annotationVersions.length, 2);
		assert.equal((await integration.dataset(id)).samples[0].label, "A");
		assert.equal(faux.unexpected.length, 0);
	} finally {
		await faux.close();
	}
});

test("identical remote annotation IDs from different Label Studio targets remain distinct versions", async () => {
	const timestamp = "2026-12-02T00:00:00.123456Z";
	const annotations = new Map<number, unknown[]>([
		[
			100,
			[
				{
					id: 1,
					task: 100,
					project: 51,
					result: [{ from_name: "label", to_name: "text", type: "choices", value: { choices: ["A"] } }],
					created_at: timestamp,
					updated_at: timestamp,
				},
			],
		],
		[
			101,
			[
				{
					id: 2,
					task: 101,
					project: 51,
					result: [{ from_name: "label", to_name: "text", type: "choices", value: { choices: ["B"] } }],
					created_at: timestamp,
					updated_at: timestamp,
				},
			],
		],
	]);
	const firstFaux = await fauxLabelStudio({ annotations });
	const secondFaux = await fauxLabelStudio({ annotations });
	try {
		const first = await firstFaux.integration();
		const second = await secondFaux.integration();
		const firstDatasetId = await dataset(first);
		const secondDatasetId = await dataset(second);
		assert.equal(secondDatasetId, firstDatasetId);
		const firstPreview = await first.preview(firstDatasetId);
		const secondPreview = await second.preview(secondDatasetId);
		assert.notEqual(firstPreview.target.url, secondPreview.target.url);
		await first.sync(firstPreview.previewId);
		await first.sync(firstPreview.previewId);
		await second.sync(secondPreview.previewId);
		await second.sync(secondPreview.previewId);
		const firstVersion = await first.annotations(firstDatasetId);
		const secondVersion = await second.annotations(secondDatasetId);
		assert.notEqual(firstVersion.id, secondVersion.id);
	} finally {
		await Promise.all([firstFaux.close(), secondFaux.close()]);
	}
});

test("settle waits for active requests and rejects new work after shutdown begins", async () => {
	const faux = await fauxLabelStudio();
	try {
		const integration = await faux.integration();
		const active = integration.status();
		await integration.settle();
		assert.equal((await active).kind, "ready");
		await assert.rejects(
			integration.list(),
			(error: unknown) => error instanceof MlIntegrationError && error.status === 503,
		);
	} finally {
		await faux.close();
	}
});

test("annotation rows with invalid result shape or wrong task association do not publish a version", async () => {
	for (const invalid of [
		{
			id: 4,
			task: 999,
			project: 51,
			result: [],
			created_at: "2026-12-02T00:00:00.123456Z",
			updated_at: "2026-12-02T00:00:00.123456Z",
		},
		{
			id: 5,
			task: 100,
			project: 51,
			result: [{ from_name: "label", to_name: "text", type: "choices", value: { choices: ["unknown"] } }],
			created_at: "2026-12-02T00:00:00.123456Z",
			updated_at: "2026-12-02T00:00:00.123456Z",
		},
		{
			id: 6,
			task: 100,
			project: 51,
			result: [{ from_name: "label", to_name: "text", type: "choices", value: { choices: ["A"] } }],
			was_cancelled: true,
			created_at: "2026-12-02T00:00:00.123456Z",
			updated_at: "2026-12-02T00:00:00.123456Z",
		},
	]) {
		const faux = await fauxLabelStudio({ annotations: new Map([[100, [invalid]]]) });
		try {
			const integration = await faux.integration();
			const id = await dataset(integration);
			const preview = await integration.preview(id);
			await integration.sync(preview.previewId);
			await integration.sync(preview.previewId);
			await assert.rejects(
				integration.annotations(id),
				(error: unknown) => error instanceof MlIntegrationError && error.status === 500,
			);
			assert.equal((await integration.list())[0].annotationVersions.length, 0);
		} finally {
			await faux.close();
		}
	}
});

test("sync rejects changed source identity and current Label Studio account", async () => {
	const faux = await fauxLabelStudio();
	try {
		const integration = await faux.integration();
		const id = await dataset(integration);
		const preview = await integration.preview(id);
		faux.options.userId = 99;
		await assert.rejects(
			integration.sync(preview.previewId),
			(error: unknown) => error instanceof MlIntegrationError && error.status === 409,
		);
		assert.equal(faux.projectPosts, 0);
		assert.equal(faux.importPosts, 0);
	} finally {
		await faux.close();
	}
});
