// Offline startup checks use only Node built-ins, even when the workspace build is missing.
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packages = fileURLToPath(new URL("../../", import.meta.url));
const usage = "node packages/personal-web/dist/doctor.js [--cwd <目录>] [--agent-dir <目录>] [--port <端口>]";

function check(ok: boolean, label: string, action: string) {
	if (!ok) process.exitCode = 1;
	console.log(ok ? `[通过] ${label}` : `[失败] ${label}。请${action}。`);
}

function file(path: string, mode = constants.R_OK): boolean {
	try {
		const info = statSync(path);
		if (!info.isFile() || !info.size) return false;
		accessSync(path, mode);
		return true;
	} catch {
		return false;
	}
}

function versions() {
	const [major, minor] = process.versions.node.split(".").map(Number);
	check(major > 22 || (major === 22 && minor >= 19), `Node ${process.versions.node}`, "使用 Node 22.19 或更高版本");
	for (const [name, expected] of Object.entries({
		"personal-web": "0.1.0",
		"personal-agent": "0.1.0",
		"coding-agent": "1.7.0",
		mcp: "1.7.0",
		schema: "1.7.0",
	})) {
		let matches = false;
		try {
			const pkg: unknown = JSON.parse(readFileSync(join(packages, name, "package.json"), "utf8"));
			matches = !!pkg && typeof pkg === "object" && "version" in pkg && pkg.version === expected;
		} catch {
			// Never print a parse error, which can contain file contents.
		}
		check(matches, `${name} ${expected}`, "核对本地版本与锁定的源码");
	}
}

function builds() {
	for (const entry of [
		"coding-agent/dist/index.js",
		"coding-agent/dist/bundle/cli.js",
		"mcp/dist/index.js",
		"schema/dist/index.js",
		"personal-agent/dist/cli.js",
		"personal-agent/dist/brand.js",
		"personal-agent/dist/controlled-tools.js",
		"personal-web/dist/server.js",
		"personal-web/dist/public/index.html",
		"personal-web/dist/public/styles.css",
		"personal-web/dist/public/client.js",
	]) {
		const command = entry.startsWith("personal-") ? "build --workspace personal-web" : "build:offline";
		check(file(join(packages, entry)), entry, `在仓库根目录运行 npm run ${command}`);
	}
}

function directories(cwd: string, profile: string) {
	let readable = false;
	try {
		accessSync(cwd, constants.R_OK | constants.X_OK);
		readable = statSync(cwd).isDirectory();
	} catch {
		// No probe files are created, even in a new profile.
	}
	check(readable, "工作目录可读", "核对 --cwd 和目录权限");
	let parent = profile;
	while (true) {
		try {
			const info = statSync(parent, { throwIfNoEntry: false });
			if (!info && dirname(parent) !== parent) {
				parent = dirname(parent);
				continue;
			}
			if (!info?.isDirectory()) break;
			accessSync(parent, constants.R_OK | constants.W_OK | constants.X_OK);
			const label = parent === profile ? "配置目录权限预检" : "新配置目录的上级目录权限预检";
			check(true, label, "");
			return;
		} catch {
			break;
		}
	}
	check(false, "配置目录权限预检", "核对 --agent-dir 和目录读写权限");
}

function executables() {
	// Never execute an untrusted PATH candidate or read shell startup files.
	const dirs = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute);
	const windows = process.platform === "win32";
	const git = dirs.map((dir) => join(dir, windows ? "git.exe" : "git")).find((path) => file(path, constants.X_OK));
	const candidates = dirs.map((dir) => join(dir, windows ? "bash.exe" : "bash"));
	if (windows) {
		for (const base of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]) {
			if (base && isAbsolute(base)) candidates.push(join(base, "Git", "bin", "bash.exe"));
		}
		if (git) candidates.push(resolve(dirname(git), "../bin/bash.exe"), resolve(dirname(git), "../../bin/bash.exe"));
	} else candidates.push("/bin/bash");
	console.log(git ? "[通过] 找到 Git 文件" : "[提示] 未找到 Git，文件差异可能缺失。");
	console.log(
		candidates.some((path) => file(path, constants.X_OK))
			? "[通过] 找到 Bash 文件"
			: "[提示] 未找到 Bash，命令检查可能不可用。",
	);
}

async function main(args: string[]) {
	let cwd = process.cwd();
	let profile = join(homedir(), ".personal-agent", "agent");
	let port = 4317;
	for (let i = 0; i < args.length; i += 2) {
		const flag = args[i];
		const value = args[i + 1];
		if (!value?.trim() || value.startsWith("--")) throw new Error();
		if (flag === "--cwd") cwd = resolve(value);
		else if (flag === "--agent-dir") profile = resolve(value);
		else if (flag === "--port" && /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65535)
			port = Number(value);
		else throw new Error();
	}
	versions();
	builds();
	directories(cwd, profile);
	executables();
	const available = await new Promise<boolean>((done) => {
		const server = createServer((socket) => socket.destroy());
		server.once("error", () => done(false));
		server.listen(port, "127.0.0.1", () => server.close((error) => done(!error)));
	});
	check(available, `127.0.0.1:${port} 可绑定`, "检查端口占用或传入其他 --port");
	console.log("仅检查本机文件、权限和端口。未执行外部程序，未验证模型或平台连接。");
}

try {
	await main(process.argv.slice(2));
} catch {
	console.error(`诊断失败，请检查参数。用法 ${usage}`);
	process.exitCode = 1;
}
