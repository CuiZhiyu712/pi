// Reads opt-in platform endpoints from the server profile, never from browser input.
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export interface OpikConfig {
	url: string;
	projectName: string;
	datasetName: string;
	workspace: string;
}

/** Return an explicitly configured local endpoint, or null when not configured. */
export async function readOpikConfig(agentDir: string): Promise<OpikConfig | null> {
	let raw: string;
	try {
		raw = await readFile(join(agentDir, "platforms.json"), "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
		throw new Error("Unable to read platform configuration");
	}
	try {
		// Profile JSON is a file trust boundary; only these fields enter the adapter.
		const value: unknown = JSON.parse(raw);
		if (!isRecord(value)) throw new Error();
		if (!Object.hasOwn(value, "opik")) return null;
		if (value.opik === null) return null;
		const opik = value.opik;
		if (!isRecord(opik) || typeof opik.url !== "string") throw new Error();
		const url = new URL(opik.url);
		if (
			url.protocol !== "http:" ||
			!["127.0.0.1", "localhost"].includes(url.hostname) ||
			url.username ||
			url.password ||
			url.pathname !== "/" ||
			url.search ||
			url.hash
		)
			throw new Error();
		if (typeof opik.projectName !== "string" || !opik.projectName.trim() || opik.projectName.length > 100)
			throw new Error();
		if (typeof opik.datasetName !== "string" || !opik.datasetName.trim() || opik.datasetName.length > 100)
			throw new Error();
		const workspace = opik.workspace === undefined ? "default" : opik.workspace;
		if (typeof workspace !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(workspace)) throw new Error();
		return { url: url.origin, projectName: opik.projectName, datasetName: opik.datasetName, workspace };
	} catch {
		throw new Error("Invalid platform configuration; expected a loopback Opik endpoint and named project/dataset");
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
