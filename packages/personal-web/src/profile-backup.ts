// Offline data-only profile transfer. No restore path is ever taken from a manifest.
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const scopes = [
	"sessions",
	"workbench",
	"projects",
	"history",
	"studio",
	"snapshots",
	"ml/datasets",
	"ml/evaluation",
	"ml/label-studio",
	"platforms/opik/evaluations",
	"platforms/opik/exports",
];
const manifest = "profile-backup.json";
const manifestLimit = 32 * 1024 * 1024;

/** Copy a stopped profile into a new directory, or recover verified data into a fresh profile. */
export async function transferProfile(mode: "backup" | "restore", from: string, to: string): Promise<number> {
	if (!from.trim() || !to.trim()) throw new Error("Both paths are required");
	const source = resolve(from);
	const target = resolve(to);
	await plainDirectory(source);
	await plainDirectory(dirname(target));
	if (contains(source, target) || contains(target, source)) throw new Error("Directories must be separate");
	const expected = mode === "restore" ? await readManifest(source) : undefined;
	const files = await inventory(source, mode);
	if (!files.length) throw new Error("No supported profile data found");
	if (expected) {
		if (expected.size !== files.length) throw new Error("Incomplete backup");
		for (const file of files) {
			if (expected.get(file) !== (await hash(join(source, file)))) throw new Error("Backup verification failed");
		}
	}
	// Exclusive creation also protects an existing empty directory. Never remove an incomplete copy automatically.
	await mkdir(target, { mode: 0o700 });
	const records = [];
	for (const file of files) {
		const input = join(source, file);
		const output = join(target, file);
		await mkdir(dirname(output), { recursive: true, mode: 0o700 });
		await plainDirectory(dirname(output));
		await plainFile(input);
		await pipeline(createReadStream(input), createWriteStream(output, { flags: "wx", mode: 0o600 }));
		const sha256 = await hash(output);
		if (sha256 !== (expected?.get(file) ?? (await hash(input)))) throw new Error("Copy verification failed");
		records.push({ path: file, sha256 });
	}
	if (mode === "backup") {
		const content = JSON.stringify({ version: 1, files: records });
		if (Buffer.byteLength(content) > manifestLimit) throw new Error("Manifest too large");
		await writeFile(join(target, manifest), content, {
			flag: "wx",
			mode: 0o600,
		});
	}
	return records.length;
}

async function plainDirectory(path: string) {
	if (!(await lstat(path)).isDirectory() || relative(path, await realpath(path))) throw new Error("Unsafe directory");
}

async function plainFile(path: string) {
	const stat = await lstat(path);
	if (!stat.isFile() || stat.nlink !== 1 || relative(path, await realpath(path))) throw new Error("Unsafe data file");
	return stat;
}

function contains(root: string, path: string) {
	const rel = relative(root, path);
	return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

async function readManifest(source: string) {
	const path = join(source, manifest);
	if ((await plainFile(path)).size > manifestLimit) throw new Error("Manifest too large");
	const raw: unknown = JSON.parse(await readFile(path, "utf8"));
	if (
		!raw ||
		typeof raw !== "object" ||
		!("version" in raw) ||
		raw.version !== 1 ||
		!("files" in raw) ||
		!Array.isArray(raw.files)
	)
		throw new Error("Invalid backup manifest");
	const expected = new Map<string, string>();
	for (const item of raw.files as unknown[]) {
		if (
			!item ||
			typeof item !== "object" ||
			!("path" in item) ||
			typeof item.path !== "string" ||
			!("sha256" in item) ||
			typeof item.sha256 !== "string" ||
			!/^[a-f0-9]{64}$/.test(item.sha256) ||
			expected.has(item.path)
		)
			throw new Error("Invalid manifest entry");
		expected.set(item.path, item.sha256);
	}
	return expected;
}

async function inventory(source: string, mode: "backup" | "restore") {
	const files: string[] = [];
	async function walk(prefix: string) {
		for (const name of await readdir(join(source, prefix))) {
			const key = prefix ? `${prefix}/${name}` : name;
			if (mode === "restore" && key === manifest) continue;
			const included = scopes.some((scope) => key.startsWith(`${scope}/`));
			if (!included && !scopes.some((scope) => scope === key || scope.startsWith(`${key}/`))) {
				if (mode === "restore") throw new Error("Unexpected backup path");
				continue;
			}
			if (/[\\:\p{Cc}]|[. ]$/u.test(name) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name))
				throw new Error("Unsafe filename");
			const path = join(source, key);
			const stat = await lstat(path);
			if (stat.isDirectory()) {
				await plainDirectory(path);
				await walk(key);
				continue;
			}
			await plainFile(path);
			const data = key.startsWith("sessions/") ? name.endsWith(".jsonl") : /\.(?:json|claim)$/.test(name);
			if (included && data && !/^(?:auth|models|account|platforms|trusted-resources)\.json$/i.test(name))
				files.push(key);
			else if (mode === "restore") throw new Error("Unexpected backup file");
		}
	}
	await walk("");
	return files;
}

async function hash(path: string) {
	const digest = createHash("sha256");
	for await (const chunk of createReadStream(path)) digest.update(chunk);
	return digest.digest("hex");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const [mode, from, to, ...extra] = process.argv.slice(2);
	if ((mode !== "backup" && mode !== "restore") || !from || !to || extra.length) {
		console.error("Usage: node profile-backup.js backup <profile> <new-backup> | restore <backup> <new-profile>");
		process.exitCode = 2;
	} else {
		try {
			const count = await transferProfile(mode, from, to);
			console.log(`${mode}: ${count} verified files. Data is not encrypted. Credentials and settings are excluded.`);
		} catch (error) {
			console.error(
				`${mode} failed: ${error instanceof Error ? error.message : "I/O error"}. Do not use a partial copy.`,
			);
			process.exitCode = 1;
		}
	}
}
