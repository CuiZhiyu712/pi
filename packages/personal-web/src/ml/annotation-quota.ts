// Atomically caps immutable annotation versions per dataset across server instances.

import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { link, lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const versionLimit = 1000;
const storedFileLimit = 10 * 1024 * 1024;
const idPattern = /^[a-f0-9]{64}$/;

export interface AnnotationVersionSlot {
	slot: number;
	path: string;
}

export type AnnotationVersionCapacity = { kind: "existing" } | { kind: "available" } | { kind: "full" };

export type AnnotationVersionPublish = { kind: "created" } | { kind: "existing" } | { kind: "full" };

interface DatasetSlots {
	bySlot: Map<number, string>;
	byVersionId: Map<string, number>;
}

/** Stores annotation snapshots as atomic numbered slots shared by all integration instances. */
export class AnnotationVersionQuota {
	private readonly root: string;
	private readonly slotsByDataset = new Map<string, DatasetSlots>();

	constructor(root: string) {
		this.root = root;
	}

	/** Check whether a snapshot already exists or a slot remains before writing its payload. */
	async inspect(datasetId: string, versionId: string): Promise<AnnotationVersionCapacity> {
		const slots = await this.refresh(datasetId);
		if (slots.byVersionId.has(versionId)) return { kind: "existing" };
		return slots.bySlot.size >= versionLimit ? { kind: "full" } : { kind: "available" };
	}

	/** Publish the snapshot and reserve its slot in one atomic link operation. */
	async publish(datasetId: string, versionId: string, content: string): Promise<AnnotationVersionPublish> {
		let slots = await this.refresh(datasetId);
		if (slots.byVersionId.has(versionId)) return { kind: "existing" };
		if (slots.bySlot.size >= versionLimit) return { kind: "full" };
		const directory = this.slotDirectory(datasetId);
		await mkdir(directory, { recursive: true, mode: 0o700 });
		for (let slot = 0; slot < versionLimit; slot++) {
			if (slots.bySlot.has(slot)) continue;
			const path = this.slotPath(datasetId, slot);
			if (await publishImmutable(path, content)) {
				slots.bySlot.set(slot, versionId);
				slots.byVersionId.set(versionId, slot);
				return { kind: "created" };
			}
			const winnerId = await readSlotVersionId(path, datasetId);
			slots = await this.refresh(datasetId);
			if (winnerId === versionId) return { kind: "existing" };
		}
		slots = await this.refresh(datasetId);
		return slots.byVersionId.has(versionId) ? { kind: "existing" } : { kind: "full" };
	}

	/** Enumerate committed slot files in stable order without reading their snapshots. */
	async entries(datasetId: string): Promise<AnnotationVersionSlot[]> {
		const entries = await this.slotEntries(datasetId);
		return entries.map((entry) => ({ slot: entry.slot, path: this.slotPath(datasetId, entry.slot) }));
	}

	/** Remember a snapshot ID after its committed slot has been validated by the integration boundary. */
	remember(datasetId: string, slot: number, versionId: string): void {
		const slots = this.datasetSlots(datasetId);
		this.addSlot(slots, slot, versionId);
	}

	/** Return committed version IDs in stable slot order. */
	async versionIds(datasetId: string): Promise<string[]> {
		const slots = await this.refresh(datasetId);
		return [...slots.bySlot.entries()].sort((left, right) => left[0] - right[0]).map((entry) => entry[1]);
	}

	/** Find the committed slot that contains a version, using cached IDs before scanning disk. */
	async pathFor(datasetId: string, versionId: string): Promise<AnnotationVersionSlot | null> {
		const slots = await this.refresh(datasetId);
		const knownSlot = slots.byVersionId.get(versionId);
		if (knownSlot !== undefined) return { slot: knownSlot, path: this.slotPath(datasetId, knownSlot) };
		return null;
	}

	private async refresh(datasetId: string): Promise<DatasetSlots> {
		const entries = await this.slotEntries(datasetId);
		const slots = this.datasetSlots(datasetId);
		for (const entry of entries) {
			if (slots.bySlot.has(entry.slot)) continue;
			const versionId = await readSlotVersionId(this.slotPath(datasetId, entry.slot), datasetId);
			this.addSlot(slots, entry.slot, versionId);
		}
		const presentSlots = new Set(entries.map((entry) => entry.slot));
		for (const [slot, versionId] of slots.bySlot) {
			if (presentSlots.has(slot)) continue;
			slots.bySlot.delete(slot);
			slots.byVersionId.delete(versionId);
		}
		return slots;
	}

	private async slotEntries(datasetId: string): Promise<{ slot: number }[]> {
		if (!idPattern.test(datasetId)) throw new Error("Invalid annotation dataset ID");
		let entries: Dirent[];
		try {
			entries = await readdir(this.slotDirectory(datasetId), { withFileTypes: true });
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
			throw new Error("Annotation quota records could not be read");
		}
		const slots: { slot: number }[] = [];
		for (const entry of entries) {
			const match = /^(\d{4})\.json$/.exec(entry.name);
			if (!match || !entry.isFile()) continue;
			const slot = Number(match[1]);
			if (slot < versionLimit) slots.push({ slot });
		}
		slots.sort((left, right) => left.slot - right.slot);
		return slots;
	}

	private datasetSlots(datasetId: string): DatasetSlots {
		let slots = this.slotsByDataset.get(datasetId);
		if (!slots) {
			slots = { bySlot: new Map(), byVersionId: new Map() };
			this.slotsByDataset.set(datasetId, slots);
		}
		return slots;
	}

	private addSlot(slots: DatasetSlots, slot: number, versionId: string): void {
		const existingSlot = slots.byVersionId.get(versionId);
		if (existingSlot !== undefined && existingSlot !== slot)
			throw new Error("Annotation version occupies multiple quota slots");
		const existingVersion = slots.bySlot.get(slot);
		if (existingVersion !== undefined && existingVersion !== versionId)
			throw new Error("Annotation quota slot changed unexpectedly");
		slots.bySlot.set(slot, versionId);
		slots.byVersionId.set(versionId, slot);
	}

	private slotDirectory(datasetId: string): string {
		return join(this.root, datasetId, "slots");
	}

	private slotPath(datasetId: string, slot: number): string {
		return join(this.slotDirectory(datasetId), `${slot.toString().padStart(4, "0")}.json`);
	}
}

async function readSlotVersionId(path: string, datasetId: string): Promise<string> {
	try {
		const info = await lstat(path);
		if (!info.isFile() || info.size > storedFileLimit) throw new Error();
		const value: unknown = JSON.parse(await readFile(path, "utf8"));
		if (
			!isRecord(value) ||
			value.version !== 2 ||
			typeof value.operationId !== "string" ||
			!idPattern.test(value.operationId) ||
			!Array.isArray(value.source) ||
			!isRecord(value.annotationVersion) ||
			value.annotationVersion.datasetId !== datasetId ||
			typeof value.annotationVersion.id !== "string" ||
			!idPattern.test(value.annotationVersion.id)
		)
			throw new Error();
		return value.annotationVersion.id;
	} catch {
		throw new Error("Annotation quota record is invalid");
	}
}

async function publishImmutable(path: string, content: string): Promise<boolean> {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
		try {
			await link(temporary, path);
			return true;
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
			throw error;
		}
	} finally {
		await rm(temporary, { force: true }).catch(() => undefined);
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
