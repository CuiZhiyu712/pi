// Public resource descriptions never include a callable or a reusable approval.
export interface ResourceTool {
	name: string;
	description: string;
	inputSchema: unknown;
}

export interface ResourceConnection {
	readonly connected?: boolean;
	tools: ResourceTool[];
	call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string>;
	close(): Promise<void>;
}

export interface ResourceInfo {
	id: string;
	kind: "skill" | "extension" | "mcp";
	source: string;
	permissions: string;
	enabled: boolean;
	status: "disabled" | "active" | "error";
	tools: string[];
	error?: string;
}

export interface ResourcePage {
	revision: string;
	resources: ResourceInfo[];
	warning?: string;
}
