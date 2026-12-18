// Collects profile credentials for export redaction without invoking SDK auth resolution.
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/** Read known profile credentials without resolving command-backed values. */
export function readProfileCredentialValues(agentDir: string): readonly string[] {
	const secrets = new Set<string>();
	const auth = readProfileObject(join(agentDir, "auth.json"));
	for (const value of Object.values(auth)) {
		const credential = objectAtFileBoundary(value);
		switch (credential.type) {
			case "api_key": {
				const env = objectAtFileBoundary(credential.env);
				addConfigValue(credential.key, env, secrets);
				for (const [name, item] of Object.entries(env)) {
					if (/(key|token|secret|password)/i.test(name) && typeof item === "string" && item) secrets.add(item);
				}
				break;
			}
			case "oauth":
				for (const name of ["access", "refresh", "id_token"]) {
					const item = credential[name];
					if (typeof item === "string" && item) secrets.add(item);
				}
				break;
		}
	}
	const models = readProfileObject(join(agentDir, "models.json"));
	for (const value of Object.values(objectAtFileBoundary(models.providers))) {
		const provider = objectAtFileBoundary(value);
		addConfigValue(provider.apiKey, {}, secrets);
		addHeaders(provider.headers, secrets);
		if (Array.isArray(provider.models)) {
			for (const model of provider.models) addHeaders(objectAtFileBoundary(model).headers, secrets);
		}
		for (const model of Object.values(objectAtFileBoundary(provider.modelOverrides))) {
			addHeaders(objectAtFileBoundary(model).headers, secrets);
		}
	}
	addLabelStudioCredential(readPlatformsProfile(agentDir), secrets);
	addLabelStudioAccountSecrets(agentDir, secrets);
	return [...secrets].sort((left, right) => right.length - left.length);
}

function addLabelStudioCredential(profile: Record<string, unknown>, secrets: Set<string>): void {
	if (!Object.hasOwn(profile, "labelStudio") || profile.labelStudio === null) return;
	const labelStudio = objectAtFileBoundary(profile.labelStudio);
	if (
		!Object.keys(labelStudio).every((key) => ["url", "tokenFile", "tokenEnv"].includes(key)) ||
		typeof labelStudio.url !== "string" ||
		!/^https?:\/\/[^/?#]+\/?$/i.test(labelStudio.url)
	)
		throw new Error("Unable to read export credential configuration");
	try {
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
	} catch {
		throw new Error("Unable to read export credential configuration");
	}
	const hasFile = Object.hasOwn(labelStudio, "tokenFile");
	const hasEnvironment = Object.hasOwn(labelStudio, "tokenEnv");
	if (hasFile === hasEnvironment) throw new Error("Unable to read export credential configuration");
	if (hasFile) {
		if (typeof labelStudio.tokenFile !== "string" || !isAbsolute(labelStudio.tokenFile))
			throw new Error("Unable to read export credential configuration");
		try {
			const token = readFileSync(labelStudio.tokenFile, "utf8").trim();
			if (!token) throw new Error();
			addStaticSecret(token, secrets);
		} catch {
			throw new Error("Unable to read export credential configuration");
		}
		return;
	}
	if (typeof labelStudio.tokenEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(labelStudio.tokenEnv))
		throw new Error("Unable to read export credential configuration");
	const token = process.env[labelStudio.tokenEnv];
	if (!token) throw new Error("Unable to read export credential configuration");
	addStaticSecret(token, secrets);
}

function readPlatformsProfile(agentDir: string): Record<string, unknown> {
	let raw: string;
	try {
		raw = readFileSync(join(agentDir, "platforms.json"), "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return {};
		throw new Error("Unable to read export credential configuration");
	}
	try {
		const value: unknown = JSON.parse(raw);
		if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error();
		return objectAtFileBoundary(value);
	} catch {
		throw new Error("Unable to read export credential configuration");
	}
}

function addLabelStudioAccountSecrets(agentDir: string, secrets: Set<string>): void {
	let raw: string;
	try {
		raw = readFileSync(join(agentDir, "platforms", "label-studio", "account.json"), "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
		throw new Error("Unable to read export credential configuration");
	}
	try {
		const value: unknown = JSON.parse(raw);
		if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error();
		const account = objectAtFileBoundary(value);
		for (const name of ["password", "bootstrapToken"]) {
			const secret = account[name];
			if (secret === undefined) continue;
			if (typeof secret !== "string") throw new Error();
			if (secret) addStaticSecret(secret, secrets);
		}
	} catch {
		throw new Error("Unable to read export credential configuration");
	}
}

function addStaticSecret(value: string, secrets: Set<string>): void {
	secrets.add(value);
	const header = /^(?:Basic|Bearer)\s+(\S+)$/i.exec(value);
	if (header) secrets.add(header[1]);
}

function readProfileObject(path: string): Record<string, unknown> {
	try {
		// Match the SDK's models.json support for BOM, line comments and trailing commas without importing private SDK code.
		const text = readFileSync(path, "utf8")
			.replace(/^\uFEFF/, "")
			.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (match) => (match[0] === '"' ? match : ""))
			.replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (match, tail: string | undefined) => tail ?? match);
		const value: unknown = JSON.parse(text);
		if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error();
		return objectAtFileBoundary(value);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return {};
		// Failing closed prevents export with an incomplete redaction collection; parser messages can contain secrets.
		throw new Error("Unable to read export credential configuration");
	}
}

function objectAtFileBoundary(value: unknown): Record<string, unknown> {
	// These checks only validate decoded profile JSON, never typed SDK values.
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function addConfigValue(value: unknown, env: Record<string, unknown>, secrets: Set<string>): void {
	// Profile values use the SDK's literal/$ENV/!command format. No command resolver is called here.
	if (typeof value !== "string" || !value || value.startsWith("!")) return;
	let missing = false;
	const resolved = value.replace(
		/\$\$|\$!|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
		(match: string, braced: string | undefined, bare: string | undefined) => {
			if (match === "$$") return "$";
			if (match === "$!") return "!";
			const name = braced ?? bare ?? "";
			const scoped = env[name];
			const replacement = typeof scoped === "string" && scoped ? scoped : process.env[name];
			if (!replacement) missing = true;
			return replacement ?? "";
		},
	);
	if (!missing && resolved) {
		secrets.add(resolved);
		const header = /^(?:Basic|Bearer)\s+(\S+)$/i.exec(resolved);
		if (header) secrets.add(header[1]);
	}
}

function addHeaders(value: unknown, secrets: Set<string>): void {
	for (const [name, item] of Object.entries(objectAtFileBoundary(value))) {
		if (/(authorization|key|token|secret|password|cookie)/i.test(name)) addConfigValue(item, {}, secrets);
	}
}
