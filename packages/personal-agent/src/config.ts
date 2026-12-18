// Resolve this checkout's executable and isolate the personal configuration profile.
import { existsSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface LauncherPaths {
	repositoryRoot: string;
	cliPath: string;
	brandPath: string;
}

export interface LaunchPlan {
	executable: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
}

export interface LaunchContext {
	paths: LauncherPaths;
	home: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
}

// Pi derives these keys from the supported piConfig.name metadata in coding-agent/package.json.
export const ENV_AGENT_DIR = "PERSONAL-AGENT_CODING_AGENT_DIR";
export const ENV_SESSION_DIR = "PERSONAL-AGENT_CODING_AGENT_SESSION_DIR";

/** Resolve assets from either the src or dist layout, without a global Pi fallback. */
export function resolvePaths(moduleUrl: string): LauncherPaths {
	const modulePath = fileURLToPath(moduleUrl);
	const repositoryRoot = resolve(dirname(modulePath), "../../..");
	return {
		repositoryRoot,
		cliPath: join(repositoryRoot, "packages/coding-agent/dist/bundle/cli.js"),
		brandPath: join(dirname(modulePath), `brand${extname(modulePath)}`),
	};
}

/** Preserve Pi's argument order while adding a personal default profile and explicit brand extension. */
export function prepareLaunch(args: string[], context: LaunchContext): LaunchPlan {
	const defaultDir = join(context.home, ".personal-agent/agent");
	let agentDir = defaultDir;
	let firstArg: string | undefined;
	// CLI input boundary: Pi's early agent-dir parser scans every token until --; last value wins.
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg !== "--agent-dir") firstArg ??= arg;
		if (arg === "--") break;
		if (arg.startsWith("--agent-dir="))
			throw new Error("Use --agent-dir <directory>; Pi does not support --agent-dir=<directory>.");
		if (arg !== "--agent-dir") continue;
		const value = args[++i];
		if (!value?.trim()) throw new Error("--agent-dir requires a non-empty directory");
		agentDir = value;
	}
	if (!existsSync(context.paths.cliPath)) {
		throw new Error(
			`Missing local Pi build: ${context.paths.cliPath}\nIn ${context.paths.repositoryRoot}, run: npm run build:offline`,
		);
	}
	const env = { ...context.env };
	// Environment boundary: Windows keys are case-insensitive, including inherited session/package overrides.
	const profileKeys = [
		ENV_AGENT_DIR,
		ENV_SESSION_DIR,
		"PI_CODING_AGENT_DIR",
		"PI_CODING_AGENT_SESSION_DIR",
		"PI_PACKAGE_DIR",
	];
	for (const key of Object.keys(env)) {
		if (profileKeys.includes(key.toUpperCase())) delete env[key];
	}
	const expandedDir =
		agentDir === "~" ? context.home : /^~[/\\]/.test(agentDir) ? join(context.home, agentDir.slice(2)) : agentDir;
	env[ENV_AGENT_DIR] = resolve(context.cwd, expandedDir);
	// Upstream dispatches these before parsing session flags, so -e would hide or corrupt the command.
	const isSubcommand = ["auth", "mcp", "install", "remove", "uninstall", "update", "list", "config"].includes(
		firstArg ?? "",
	);
	const brandArgs = isSubcommand ? [] : ["-e", context.paths.brandPath];
	return {
		executable: process.execPath,
		args: [context.paths.cliPath, "--agent-dir", defaultDir, ...brandArgs, ...args],
		cwd: context.cwd,
		env,
	};
}
