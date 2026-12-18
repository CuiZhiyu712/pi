import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionRecovery } from "../src/session-recovery.ts";

test("recovery stores only bounded metadata atomically and validates the file boundary", async () => {
	const dir = await mkdtemp(join(tmpdir(), "recovery-"));
	try {
		const store = new SessionRecovery(dir, dir);
		assert.deepEqual(await store.read(), { record: null, warning: null });
		const record = {
			version: 2 as const,
			workspace: dir,
			sessionId: "session",
			leafId: "leaf",
			entryCount: 3,
			run: { kind: "preparing" as const, id: "run" },
		};
		await store.write(record);
		assert.deepEqual((await store.read()).record, record);
		assert.equal((await readFile(store.path, "utf8")).includes("apiKey"), false);
		await writeFile(store.path, "broken");
		assert.match((await store.read()).warning ?? "", /recovery/i);
		await writeFile(store.path, JSON.stringify({ ...record, run: { kind: "running", id: 4 } }));
		assert.equal((await store.read()).record, null);
		await writeFile(store.path, JSON.stringify({ ...record, run: { kind: ["running"], id: "run" } }));
		assert.equal((await store.read()).record, null);
		await writeFile(
			store.path,
			JSON.stringify({
				...record,
				run: { kind: "failed", id: "run", error: "failure sk-local-secret", apiKey: "must not cross DTO" },
			}),
		);
		assert.deepEqual((await store.read()).record?.run, { kind: "failed", id: "run", error: "failure [redacted]" });
		await writeFile(store.path, JSON.stringify({ ...record, workspace: "other" }));
		assert.equal((await store.read()).record, null);
		for (const entryCount of [-1, 1.5]) {
			await writeFile(store.path, JSON.stringify({ ...record, entryCount }));
			assert.equal((await store.read()).record, null);
		}
		await writeFile(store.path, JSON.stringify({ ...record, version: 1 }));
		assert.equal((await store.read()).record, null);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
