import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { EvaluationWriteDescriptor } from "../src/evaluation/write-claims.ts";
import { EvaluationWriteClaimStore, evaluationWriteOperationId } from "../src/evaluation/write-claims.ts";

const resourceId = "00000000-0000-7000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const aliasedRunId = "ABCDEF01-2345-4ABC-8DEF-0123456789AB";
const aliasedDatasetItemId = "ABCDEF01-2345-4ABC-8DEF-0123456789AC";

function publicationDescriptor() {
	return {
		schemaVersion: 1 as const,
		kind: "dataset_items" as const,
		owner: { kind: "publication" as const, taskSetId: "a".repeat(64) },
		target: { url: "http://127.0.0.1:5173", workspace: "fixture" },
		resourceId,
		payloadHash: "b".repeat(64),
	};
}

async function temporaryAgentDir(): Promise<{ agentDir: string; dispose: () => Promise<void> }> {
	const agentDir = await mkdtemp(join(tmpdir(), "evaluation-write-claims-"));
	return { agentDir, dispose: () => rm(agentDir, { recursive: true, force: true }) };
}

function claimsDirectory(agentDir: string): string {
	return join(agentDir, "platforms", "opik", "evaluations", "write-claims");
}

function claimPath(agentDir: string, operationId: string): string {
	return join(claimsDirectory(agentDir), `${operationId}.claim.json`);
}

function confirmationPath(agentDir: string, operationId: string): string {
	return join(claimsDirectory(agentDir), `${operationId}.confirmed.json`);
}

test("independent stores race for one permanent first claim", async () => {
	const temporary = await temporaryAgentDir();
	try {
		const descriptor = publicationDescriptor();
		const operationId = evaluationWriteOperationId(descriptor);
		const [left, right] = await Promise.all([
			new EvaluationWriteClaimStore(temporary.agentDir).claim(descriptor),
			new EvaluationWriteClaimStore(temporary.agentDir).claim(descriptor),
		]);
		assert.deepEqual([left.kind, right.kind].sort(), ["existing", "first_claim"]);
		assert.equal(left.operationId, operationId);
		assert.equal(right.operationId, operationId);
		assert.equal(
			(await new EvaluationWriteClaimStore(temporary.agentDir).read(operationId)).kind,
			"claimed_outcome_unknown",
		);
		assert.deepEqual(await readdir(join(temporary.agentDir, "platforms", "opik", "evaluations")), ["write-claims"]);
		assert.deepEqual(await readdir(claimsDirectory(temporary.agentDir)), [`${operationId}.claim.json`]);
	} finally {
		await temporary.dispose();
	}
});

test("a restarted store treats a claimed but unconfirmed operation as unknown", async () => {
	const temporary = await temporaryAgentDir();
	try {
		const descriptor = publicationDescriptor();
		const operationId = evaluationWriteOperationId(descriptor);
		const firstStore = new EvaluationWriteClaimStore(temporary.agentDir);
		assert.equal((await firstStore.claim(descriptor)).kind, "first_claim");
		const restartedStore = new EvaluationWriteClaimStore(temporary.agentDir);
		assert.deepEqual(await restartedStore.claim(descriptor), { kind: "existing", operationId });
		assert.equal((await restartedStore.read(operationId)).kind, "claimed_outcome_unknown");
	} finally {
		await temporary.dispose();
	}
});

test("logical operation identity excludes target, resource ID, and payload hash but conflicts on them", async () => {
	const temporary = await temporaryAgentDir();
	try {
		const descriptor = publicationDescriptor();
		const operationId = evaluationWriteOperationId(descriptor);
		const store = new EvaluationWriteClaimStore(temporary.agentDir);
		await store.claim(descriptor);
		const changedDescriptors = [
			{ ...descriptor, target: { url: "http://localhost:5174", workspace: "other" } },
			{ ...descriptor, resourceId: "00000000-0000-7000-8000-000000000003" },
			{ ...descriptor, payloadHash: "c".repeat(64) },
		];
		for (const changed of changedDescriptors) {
			assert.equal(evaluationWriteOperationId(changed), operationId);
			await assert.rejects(store.claim(changed), /conflict/i);
			await assert.rejects(store.confirm(changed), /conflict/i);
		}
	} finally {
		await temporary.dispose();
	}
});

test("every operation kind persists only with its correlated owner", async () => {
	const temporary = await temporaryAgentDir();
	try {
		const base = publicationDescriptor();
		const runItemOwner = {
			kind: "run_item" as const,
			runId,
			datasetItemId: "00000000-0000-7000-8000-000000000020",
		};
		const descriptors: EvaluationWriteDescriptor[] = [
			{ ...base, kind: "dataset_create" },
			base,
			{
				...base,
				kind: "experiment_create",
				owner: { kind: "run", runId },
				resourceId: "00000000-0000-7000-8000-000000000021",
			},
			{
				...base,
				kind: "experiment_finalize",
				owner: { kind: "run", runId },
				resourceId: "00000000-0000-7000-8000-000000000022",
			},
			{
				...base,
				kind: "trace_create",
				owner: runItemOwner,
				resourceId: "00000000-0000-7000-8000-000000000023",
			},
			{
				...base,
				kind: "feedback_score",
				owner: runItemOwner,
				resourceId: "00000000-0000-7000-8000-000000000024",
			},
			{
				...base,
				kind: "experiment_item",
				owner: runItemOwner,
				resourceId: "00000000-0000-7000-8000-000000000025",
			},
		];
		const store = new EvaluationWriteClaimStore(temporary.agentDir);
		const operationIds: string[] = [];
		for (const descriptor of descriptors) {
			const operationId = evaluationWriteOperationId(descriptor);
			operationIds.push(operationId);
			assert.equal((await store.claim(descriptor)).kind, "first_claim");
			assert.equal((await store.read(operationId)).kind, "claimed_outcome_unknown");
		}
		assert.equal(new Set(operationIds).size, descriptors.length);
	} finally {
		await temporary.dispose();
	}
});

test("run owner UUID case aliases reuse the original claim and preserve conflicts", async () => {
	const temporary = await temporaryAgentDir();
	try {
		const base = publicationDescriptor();
		const uppercase: EvaluationWriteDescriptor = {
			...base,
			kind: "experiment_create",
			owner: { kind: "run", runId: aliasedRunId },
		};
		const lowercase: EvaluationWriteDescriptor = {
			...uppercase,
			owner: { kind: "run", runId: aliasedRunId.toLowerCase() },
		};
		const operationId = evaluationWriteOperationId(uppercase);
		assert.equal(evaluationWriteOperationId(lowercase), operationId);
		const store = new EvaluationWriteClaimStore(temporary.agentDir);
		assert.deepEqual(await store.claim(uppercase), { kind: "first_claim", operationId });
		assert.deepEqual(await store.claim(lowercase), { kind: "existing", operationId });
		const changed: EvaluationWriteDescriptor = {
			...lowercase,
			target: { url: "http://localhost:5174", workspace: "other" },
			resourceId: "00000000-0000-7000-8000-000000000026",
			payloadHash: "c".repeat(64),
		};
		assert.equal(evaluationWriteOperationId(changed), operationId);
		await assert.rejects(store.claim(changed), /conflict/i);
		await writeFile(
			claimPath(temporary.agentDir, operationId),
			JSON.stringify({ schemaVersion: 1, operationId, descriptor: uppercase, claimedAt: new Date().toISOString() }),
			{ mode: 0o600 },
		);
		await assert.rejects(store.read(operationId), /invalid|corrupt/i);
	} finally {
		await temporary.dispose();
	}
});

test("run-item UUID case aliases reuse the original claim and preserve conflicts", async () => {
	const temporary = await temporaryAgentDir();
	try {
		const base = publicationDescriptor();
		const uppercase: EvaluationWriteDescriptor = {
			...base,
			kind: "trace_create",
			owner: { kind: "run_item", runId: aliasedRunId, datasetItemId: aliasedDatasetItemId },
		};
		const lowercaseRun: EvaluationWriteDescriptor = {
			...uppercase,
			owner: { kind: "run_item", runId: aliasedRunId.toLowerCase(), datasetItemId: aliasedDatasetItemId },
		};
		const lowercaseItem: EvaluationWriteDescriptor = {
			...uppercase,
			owner: { kind: "run_item", runId: aliasedRunId, datasetItemId: aliasedDatasetItemId.toLowerCase() },
		};
		const lowercase: EvaluationWriteDescriptor = {
			...uppercase,
			owner: {
				kind: "run_item",
				runId: aliasedRunId.toLowerCase(),
				datasetItemId: aliasedDatasetItemId.toLowerCase(),
			},
		};
		const operationId = evaluationWriteOperationId(uppercase);
		assert.equal(evaluationWriteOperationId(lowercaseRun), operationId);
		assert.equal(evaluationWriteOperationId(lowercaseItem), operationId);
		assert.equal(evaluationWriteOperationId(lowercase), operationId);
		const store = new EvaluationWriteClaimStore(temporary.agentDir);
		assert.deepEqual(await store.claim(uppercase), { kind: "first_claim", operationId });
		assert.deepEqual(await store.claim(lowercaseRun), { kind: "existing", operationId });
		assert.deepEqual(await store.claim(lowercaseItem), { kind: "existing", operationId });
		assert.deepEqual(await store.claim(lowercase), { kind: "existing", operationId });
		const changed: EvaluationWriteDescriptor = {
			...lowercase,
			target: { url: "http://localhost:5174", workspace: "other" },
			resourceId: "00000000-0000-7000-8000-000000000027",
			payloadHash: "c".repeat(64),
		};
		assert.equal(evaluationWriteOperationId(changed), operationId);
		await assert.rejects(store.claim(changed), /conflict/i);
		await writeFile(
			claimPath(temporary.agentDir, operationId),
			JSON.stringify({ schemaVersion: 1, operationId, descriptor: uppercase, claimedAt: new Date().toISOString() }),
			{ mode: 0o600 },
		);
		await assert.rejects(store.read(operationId), /invalid|corrupt/i);
	} finally {
		await temporary.dispose();
	}
});

test("confirmation requires an existing claim and adds a stable independent marker", async () => {
	const temporary = await temporaryAgentDir();
	try {
		const descriptor = publicationDescriptor();
		const operationId = evaluationWriteOperationId(descriptor);
		const store = new EvaluationWriteClaimStore(temporary.agentDir);
		assert.deepEqual(await store.read(operationId), { kind: "missing" });
		await assert.rejects(store.confirm(descriptor), /claim/i);
		assert.equal((await store.claim(descriptor)).kind, "first_claim");
		const originalClaim = await readFile(claimPath(temporary.agentDir, operationId), "utf8");
		const confirmed = await store.confirm(descriptor);
		assert.equal(confirmed.kind, "confirmed");
		assert.equal(confirmed.operationId, operationId);
		const restartedStore = new EvaluationWriteClaimStore(temporary.agentDir);
		assert.deepEqual(await restartedStore.confirm(descriptor), confirmed);
		assert.deepEqual(await restartedStore.read(operationId), confirmed);
		assert.equal(await readFile(claimPath(temporary.agentDir, operationId), "utf8"), originalClaim);
		assert.deepEqual(
			(await readdir(claimsDirectory(temporary.agentDir))).sort(),
			[`${operationId}.claim.json`, `${operationId}.confirmed.json`].sort(),
		);
		assert.equal(Number.isFinite(Date.parse(confirmed.claimedAt)), true);
		assert.equal(Number.isFinite(Date.parse(confirmed.confirmedAt)), true);
	} finally {
		await temporary.dispose();
	}
});

test("a malformed claim is rejected and never replaced", async () => {
	const temporary = await temporaryAgentDir();
	try {
		const descriptor = publicationDescriptor();
		const operationId = evaluationWriteOperationId(descriptor);
		const malformed = '{"schemaVersion":1}';
		await mkdir(claimsDirectory(temporary.agentDir), { recursive: true, mode: 0o700 });
		await writeFile(claimPath(temporary.agentDir, operationId), malformed, { mode: 0o600 });
		const store = new EvaluationWriteClaimStore(temporary.agentDir);
		await assert.rejects(store.read(operationId), /invalid|corrupt/i);
		await assert.rejects(store.claim(descriptor), /invalid|corrupt/i);
		assert.equal(await readFile(claimPath(temporary.agentDir, operationId), "utf8"), malformed);
	} finally {
		await temporary.dispose();
	}
});

test("an oversized claim is rejected and never replaced", async () => {
	const temporary = await temporaryAgentDir();
	try {
		const descriptor = publicationDescriptor();
		const operationId = evaluationWriteOperationId(descriptor);
		const oversized = Buffer.alloc(16 * 1024 + 1, 0x78);
		await mkdir(claimsDirectory(temporary.agentDir), { recursive: true, mode: 0o700 });
		await writeFile(claimPath(temporary.agentDir, operationId), oversized, { mode: 0o600 });
		const store = new EvaluationWriteClaimStore(temporary.agentDir);
		await assert.rejects(store.read(operationId), /invalid|corrupt|size/i);
		await assert.rejects(store.claim(descriptor), /invalid|corrupt|size/i);
		assert.deepEqual(await readFile(claimPath(temporary.agentDir, operationId)), oversized);
	} finally {
		await temporary.dispose();
	}
});

test("an orphan confirmation marker blocks reads and claims without being adopted", async () => {
	const temporary = await temporaryAgentDir();
	try {
		const descriptor = publicationDescriptor();
		const operationId = evaluationWriteOperationId(descriptor);
		const marker = JSON.stringify({
			schemaVersion: 1,
			operationId,
			descriptor,
			confirmedAt: new Date().toISOString(),
		});
		await mkdir(claimsDirectory(temporary.agentDir), { recursive: true, mode: 0o700 });
		await writeFile(confirmationPath(temporary.agentDir, operationId), marker, { mode: 0o600 });
		const store = new EvaluationWriteClaimStore(temporary.agentDir);
		await assert.rejects(store.read(operationId), /orphan|invalid|corrupt/i);
		await assert.rejects(store.claim(descriptor), /orphan|invalid|corrupt/i);
		assert.equal(await readFile(confirmationPath(temporary.agentDir, operationId), "utf8"), marker);
		await assert.rejects(store.confirm(descriptor), /claim|orphan|invalid|corrupt/i);
	} finally {
		await temporary.dispose();
	}
});

test("stored claims reject mismatched kind and owner tags", async () => {
	const temporary = await temporaryAgentDir();
	try {
		const descriptor = publicationDescriptor();
		const operationId = evaluationWriteOperationId(descriptor);
		const malformed = JSON.stringify({
			schemaVersion: 1,
			operationId,
			descriptor: { ...descriptor, owner: { kind: "run", runId } },
			claimedAt: new Date().toISOString(),
		});
		await mkdir(claimsDirectory(temporary.agentDir), { recursive: true, mode: 0o700 });
		await writeFile(claimPath(temporary.agentDir, operationId), malformed, { mode: 0o600 });
		await assert.rejects(new EvaluationWriteClaimStore(temporary.agentDir).read(operationId), /invalid|corrupt/i);
		assert.equal(await readFile(claimPath(temporary.agentDir, operationId), "utf8"), malformed);
	} finally {
		await temporary.dispose();
	}
});

test("claim schema rejects invalid IDs and noncanonical persisted fields", async () => {
	const temporary = await temporaryAgentDir();
	try {
		const descriptor = publicationDescriptor();
		const operationId = evaluationWriteOperationId(descriptor);
		const validRecord = {
			schemaVersion: 1,
			operationId,
			descriptor,
			claimedAt: "2026-12-03T00:00:00.000Z",
		};
		const records = [
			{ ...validRecord, extra: true },
			{ ...validRecord, operationId: "f".repeat(64) },
			{ ...validRecord, descriptor: { ...descriptor, payloadHash: "not-a-hash" } },
			{ ...validRecord, descriptor: { ...descriptor, resourceId: "00000000-0000-4000-8000-000000000003" } },
			{
				...validRecord,
				descriptor: { ...descriptor, target: { ...descriptor.target, url: `${descriptor.target.url}/` } },
			},
			{ ...validRecord, claimedAt: "December 3rd" },
		];
		const store = new EvaluationWriteClaimStore(temporary.agentDir);
		for (const invalid of records) {
			await mkdir(claimsDirectory(temporary.agentDir), { recursive: true, mode: 0o700 });
			await writeFile(claimPath(temporary.agentDir, operationId), JSON.stringify(invalid), { mode: 0o600 });
			await assert.rejects(store.read(operationId), /invalid|corrupt/i);
			await rm(claimPath(temporary.agentDir, operationId));
		}
	} finally {
		await temporary.dispose();
	}
});

test("write resources require UUIDv7 and read rejects IDs that can escape the claim directory", async () => {
	const temporary = await temporaryAgentDir();
	try {
		const descriptor = { ...publicationDescriptor(), resourceId: "00000000-0000-4000-8000-000000000004" };
		assert.throws(() => evaluationWriteOperationId(descriptor), /UUIDv7/i);
		await assert.rejects(new EvaluationWriteClaimStore(temporary.agentDir).claim(descriptor), /UUIDv7/i);
		const store = new EvaluationWriteClaimStore(temporary.agentDir);
		await assert.rejects(store.read("../outside"), /invalid/i);
		await assert.rejects(store.read("..\\outside"), /invalid/i);
	} finally {
		await temporary.dispose();
	}
});
