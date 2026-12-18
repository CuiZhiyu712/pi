#!/usr/bin/env node
// Launch the checkout's Pi process with the personal profile and preserve terminal ownership.
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { constants, homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { type LaunchPlan, prepareLaunch, resolvePaths } from "./config.ts";

export type ChildResult =
	| { kind: "exit"; code: number }
	| { kind: "signal"; signal: NodeJS.Signals }
	| { kind: "error"; message: string };

/** Run a Node child without a shell and forward termination signals until it closes. */
export function runChild(plan: LaunchPlan): Promise<ChildResult> {
	return new Promise((resolveResult) => {
		const child = spawn(plan.executable, plan.args, { cwd: plan.cwd, env: plan.env, stdio: "inherit", shell: false });
		// Windows does not support POSIX signal delivery; Node maps termination to its child-process API.
		const onInterrupt = () => {
			child.kill("SIGINT");
		};
		const onTerminate = () => {
			child.kill("SIGTERM");
		};
		process.on("SIGINT", onInterrupt);
		process.on("SIGTERM", onTerminate);
		let spawnError: string | undefined;
		child.once("error", (error) => {
			spawnError = error.message;
		});
		child.once("close", (code, signal) => {
			process.off("SIGINT", onInterrupt);
			process.off("SIGTERM", onTerminate);
			resolveResult(
				spawnError
					? { kind: "error", message: spawnError }
					: signal
						? { kind: "signal", signal }
						: { kind: "exit", code: code ?? 1 },
			);
		});
	});
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
		console.log("personal-agent 0.1.0 (powered by pinned Pi 1.7.0)");
		return;
	}
	if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
		console.log(
			"personal-agent 0.1.0 — powered by Pi\nUsage: personal-agent [Pi options] [--] [messages...]\nDefault profile: ~/.personal-agent/agent\nOverride: --agent-dir <directory>\nThe following help describes the underlying Pi engine:\n",
		);
	}
	try {
		const plan = prepareLaunch(args, {
			paths: resolvePaths(import.meta.url),
			home: homedir(),
			cwd: process.cwd(),
			env: process.env,
		});
		const result = await runChild(plan);
		switch (result.kind) {
			case "exit":
				process.exitCode = result.code;
				break;
			case "error":
				console.error(`personal-agent: ${result.message}`);
				process.exitCode = 1;
				break;
			case "signal":
				process.exitCode = 128 + constants.signals[result.signal];
				if (process.platform !== "win32") process.kill(process.pid, result.signal);
				break;
		}
	} catch (error) {
		console.error(`personal-agent: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	}
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	await main();
}
