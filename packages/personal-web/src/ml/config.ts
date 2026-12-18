// Loads Label Studio loopback settings and resolves credentials only on the server.

import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { type LabelStudioConfig, MLPlatformError } from "./platform-types.ts";

/** Read an optional Label Studio endpoint and a reference to its server-side PAT. */
export async function readLabelStudioConfig(agentDir: string): Promise<LabelStudioConfig | null> {
	let raw: string;
	try {
		raw = await readFile(join(agentDir, "platforms.json"), "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
		throw new MLPlatformError(500, "unavailable", "Unable to read Label Studio configuration");
	}
	try {
		const value: unknown = JSON.parse(raw);
		if (!isRecord(value)) throw new Error();
		if (!Object.hasOwn(value, "labelStudio") || value.labelStudio === null) return null;
		const labelStudio = value.labelStudio;
		if (
			!isRecord(labelStudio) ||
			!Object.keys(labelStudio).every((key) => ["url", "tokenFile", "tokenEnv"].includes(key))
		)
			throw new Error();
		if (typeof labelStudio.url !== "string" || !/^https?:\/\/[^/?#]+\/?$/i.test(labelStudio.url)) throw new Error();
		const url = new URL(labelStudio.url);
		if (
			url.protocol !== "http:" ||
			(url.hostname !== "127.0.0.1" && url.hostname !== "localhost") ||
			url.username ||
			url.password ||
			url.pathname !== "/" ||
			url.search ||
			url.hash
		)
			throw new Error();
		const hasTokenFile = Object.hasOwn(labelStudio, "tokenFile");
		const hasTokenEnv = Object.hasOwn(labelStudio, "tokenEnv");
		if (hasTokenFile === hasTokenEnv) throw new Error();
		let credential: LabelStudioConfig["credential"];
		if (hasTokenFile) {
			if (typeof labelStudio.tokenFile !== "string" || !isAbsolute(labelStudio.tokenFile)) throw new Error();
			credential = { kind: "file", path: labelStudio.tokenFile };
		} else {
			if (typeof labelStudio.tokenEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(labelStudio.tokenEnv))
				throw new Error();
			credential = { kind: "environment", name: labelStudio.tokenEnv };
		}
		return { url: url.origin, credential };
	} catch {
		throw new MLPlatformError(400, "rejected", "Invalid Label Studio configuration");
	}
}

/** Read a referenced PAT without returning it through configuration or error messages. */
export async function readLabelStudioToken(config: LabelStudioConfig): Promise<string> {
	let token: string | undefined;
	switch (config.credential.kind) {
		case "environment":
			token = process.env[config.credential.name];
			break;
		case "file":
			try {
				token = (await readFile(config.credential.path, "utf8")).trim();
			} catch {
				throw new MLPlatformError(500, "unavailable", "Unable to read Label Studio credential");
			}
			break;
	}
	if (token === undefined || token.trim().length === 0)
		throw new MLPlatformError(500, "unavailable", "Label Studio credential is unavailable");
	return token;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
