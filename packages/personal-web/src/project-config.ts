// Project settings shared by the browser and its local workspace host.
import type { ModelOption } from "./shared.ts";

/** Commands are inert text. Model authentication stays in the Pi profile. */
export interface ProjectConfig {
	workspace: string;
	revision: string;
	model: Pick<ModelOption, "provider" | "id"> | null;
	conventions: string;
	checks: string[];
}

/** Validate the shared HTTP and on-disk format, including nested model references. */
export function parseProjectConfig(value: unknown): ProjectConfig | undefined {
	if (!hasFields(value, ["workspace", "revision", "model", "conventions", "checks"])) return undefined;
	const { workspace, revision, model, conventions, checks } = value;
	if (
		typeof workspace !== "string" ||
		!workspace ||
		typeof revision !== "string" ||
		!revision ||
		typeof conventions !== "string" ||
		conventions.length > 8000 ||
		conventions.includes("\0") ||
		!Array.isArray(checks) ||
		checks.length > 20
	)
		return undefined;
	const commands: string[] = [];
	for (const command of checks) {
		if (!singleLine(command, 500)) return undefined;
		commands.push(command);
	}
	let reference: ProjectConfig["model"] = null;
	if (model !== null) {
		if (!hasFields(model, ["provider", "id"]) || !singleLine(model.provider, 256) || !singleLine(model.id, 256))
			return undefined;
		reference = { provider: model.provider, id: model.id };
	}
	return { workspace, revision, model: reference, conventions, checks: commands };
}

function hasFields(value: unknown, keys: string[]): value is Record<string, unknown> {
	return (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		Object.keys(value).length === keys.length &&
		keys.every((key) => Object.hasOwn(value, key))
	);
}

function singleLine(value: unknown, limit: number): value is string {
	return (
		typeof value === "string" &&
		value.length <= limit &&
		!!value.trim() &&
		!/[\r\n\u2028\u2029]/.test(value) &&
		!value.includes("\0")
	);
}
