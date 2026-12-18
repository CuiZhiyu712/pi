// Keeps project settings in the local profile, keyed by the canonical workspace directory.
import { createHash, randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { type FileHandle, lstat, mkdir, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type ProjectConfig, parseProjectConfig } from "./project-config.ts";
import type { ModelOption } from "./shared.ts";

const fileLimit = 128 * 1024;
const revisionPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export class ProjectConfigError extends Error {
	readonly status: 400 | 409 | 500;

	constructor(status: 400 | 409 | 500, message: string) {
		super(message);
		this.status = status;
	}
}

/** One store serves one server-owned workspace. No path comes from a save request. */
export class ProjectStore {
	private readonly agentDir: string;
	private readonly cwd: string;

	constructor(agentDir: string, cwd: string) {
		this.agentDir = resolve(agentDir);
		this.cwd = resolve(cwd);
	}

	async read(): Promise<ProjectConfig> {
		try {
			const workspace = await realpath(this.cwd);
			if (!(await lstat(workspace)).isDirectory()) throw new Error();
			const directory = join(this.agentDir, "projects");
			if (!(await isDirectory(this.agentDir)) || !(await isDirectory(directory))) return emptyConfig(workspace);
			return await readConfig(projectPath(directory, workspace), workspace);
		} catch {
			throw new ProjectConfigError(500, "无法读取项目配置，请检查工作目录和配置文件。");
		}
	}

	async save(input: unknown, availableModels?: readonly ModelOption[]): Promise<ProjectConfig> {
		const config = parseProjectConfig(input);
		if (!config) throw new ProjectConfigError(400, "项目配置格式无效，请检查模型、编码约定和检查命令。");
		try {
			const workspace = await realpath(this.cwd);
			if (!(await lstat(workspace)).isDirectory()) throw new Error();
			if (config.workspace !== workspace) throw new ProjectConfigError(409, "工作目录已变化，请重新加载项目配置。");
			const directory = join(this.agentDir, "projects");
			await mkdir(this.agentDir, { recursive: true, mode: 0o700 });
			if (!(await isDirectory(this.agentDir))) throw new Error();
			await mkdir(directory, { recursive: true, mode: 0o700 });
			if (!(await isDirectory(directory))) throw new Error();
			return await replaceConfig(projectPath(directory, workspace), config, availableModels);
		} catch (error) {
			if (error instanceof ProjectConfigError) throw error;
			throw new ProjectConfigError(500, "无法保存项目配置，请检查配置文件和目录权限。");
		}
	}
}

function projectPath(directory: string, workspace: string): string {
	return join(directory, `${createHash("sha256").update(workspace).digest("hex")}.json`);
}

async function isDirectory(path: string): Promise<boolean> {
	try {
		// lstat excludes junctions and symbolic links before opening profile data.
		if (!(await lstat(path)).isDirectory()) throw new Error();
		return true;
	} catch (error) {
		if (isNodeError(error, "ENOENT")) return false;
		throw error;
	}
}

function emptyConfig(workspace: string): ProjectConfig {
	return { workspace, revision: "0", model: null, conventions: "", checks: [] };
}

async function readConfig(path: string, workspace: string): Promise<ProjectConfig> {
	let info: Stats;
	try {
		info = await lstat(path);
	} catch (error) {
		if (isNodeError(error, "ENOENT")) return emptyConfig(workspace);
		throw error;
	}
	if (!info.isFile() || info.nlink !== 1 || info.size > fileLimit) throw new Error();
	const raw = await readFile(path);
	if (raw.length > fileLimit) throw new Error();
	const config = parseProjectConfig(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)));
	if (!config || config.workspace !== workspace || !revisionPattern.test(config.revision)) throw new Error();
	return config;
}

async function replaceConfig(
	path: string,
	config: ProjectConfig,
	availableModels?: readonly ModelOption[],
): Promise<ProjectConfig> {
	// Exclusive creation serializes the read/compare/rename across workbench processes.
	const temporary = `${path}.tmp`;
	let file: FileHandle;
	try {
		file = await open(temporary, "wx", 0o600);
	} catch (error) {
		if (isNodeError(error, "EEXIST"))
			throw new ProjectConfigError(409, "项目配置正在保存或存在未完成的保存，请核对后重试。");
		throw error;
	}
	try {
		const saved = { ...config, revision: randomUUID() };
		try {
			const current = await readConfig(path, config.workspace);
			if (current.revision !== config.revision) throw new ProjectConfigError(409, "项目配置已更新，请重新加载。");
			const model = config.model;
			if (
				model &&
				availableModels &&
				(model.provider !== current.model?.provider || model.id !== current.model.id) &&
				!availableModels.some((item) => item.provider === model.provider && item.id === model.id)
			)
				throw new ProjectConfigError(400, "所选模型不可用，请重新选择。");
			const content = JSON.stringify(saved);
			if (Buffer.byteLength(content) > fileLimit) throw new Error();
			await file.writeFile(content);
		} finally {
			await file.close();
		}
		await rename(temporary, path);
		return saved;
	} catch (error) {
		// After a successful rename the next writer may already own this temporary name.
		await unlink(temporary);
		throw error;
	}
}

function isNodeError(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}
