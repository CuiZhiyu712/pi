// Reads and normalizes the optional MLflow target from the local agent profile.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** Describes one validated local MLflow target and its stable identity. */
export interface MlflowConfig {
	url: string;
	targetId: string;
}

const loopbackUrlPattern = /^http:\/\/(127\.0\.0\.1|localhost)(?::([0-9]+))?\/?$/i;

/** Reads the optional MLflow section, returning null when it is disabled or absent. */
export async function readMlflowConfig(agentDir: string): Promise<MlflowConfig | null> {
	let raw: string;
	try {
		raw = await readFile(join(agentDir, "platforms.json"), "utf8");
	} catch (error) {
		if (isMissingFile(error)) return null;
		throw new Error("Unable to read MLflow configuration");
	}

	try {
		const value: unknown = JSON.parse(raw);
		if (!isRecord(value)) throw new Error();
		if (!Object.hasOwn(value, "mlflow") || value.mlflow === null) return null;
		if (!isRecord(value.mlflow)) throw new Error();
		const section = value.mlflow;
		if (section.enabled === false && hasExactKeys(section, ["enabled"])) return null;
		if (section.enabled !== true || !hasExactKeys(section, ["enabled", "url"]) || typeof section.url !== "string")
			throw new Error();
		return normalizeTarget(section.url);
	} catch {
		throw new Error("Invalid MLflow configuration; expected an enabled loopback HTTP endpoint");
	}
}

function normalizeTarget(input: string): MlflowConfig {
	const match = loopbackUrlPattern.exec(input);
	if (!match || input.trim() !== input || input.includes("\\")) throw new Error();
	if (match[2] !== undefined) {
		const port = Number(match[2]);
		if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error();
	}
	const url = new URL(input).origin;
	return { url, targetId: createHash("sha256").update(url, "utf8").digest("hex") };
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
	const keys = Object.keys(value);
	return keys.length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isMissingFile(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}
