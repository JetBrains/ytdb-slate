import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export interface WorkerMcpGrant {
	readonly definition: string;
	readonly allowsTool: (tool: string) => boolean;
}

export interface WorkerMcpPermissions {
	readonly serverNames: readonly string[];
	readonly grantFor: (server: string) => WorkerMcpGrant | undefined;
}

export function createWorkerMcpPermissions(grants: ReadonlyMap<string, WorkerMcpGrant>): WorkerMcpPermissions {
	const snapshot = new Map([...grants].map(([name, grant]) => [name, Object.freeze({ ...grant })]));
	return Object.freeze({
		serverNames: Object.freeze([...snapshot.keys()]),
		grantFor: (server: string) => snapshot.get(server),
	});
}

export const NO_WORKER_MCP = createWorkerMcpPermissions(new Map());

export function hasBuiltinMcp(pi: Pick<ExtensionAPI, "getCommands">): boolean {
	return pi.getCommands?.().some(command => command.sourceInfo?.path === "builtin:mcp") ?? false;
}

export type WorkerMcpList = ReadonlyMap<string, readonly string[]> | undefined | null;

export function readWorkerMcpList(value: unknown, warn: (message: string) => void): WorkerMcpList {
	if (value === undefined) return;
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		warn("slate: workerMcp must map server names to lists of tool entries.");
		return null;
	}
	const entriesByServer = new Map<string, readonly string[]>();
	for (const [server, entries] of Object.entries(value)) {
		if (server.length === 0 || server.length > 64 || /[^A-Za-z0-9_-]/.test(server)) {
			warn("slate: workerMcp ignored an invalid server name. Use 1 to 64 letters A to Z or a to z, digits, underscores or hyphens.");
			continue;
		}
		if (!Array.isArray(entries)) {
			warn(`slate: workerMcp for "${server}" must be a list of tool entries.`);
			entriesByServer.set(server, Object.freeze([]));
			continue;
		}
		const valid: string[] = [];
		for (const [index, entry] of entries.entries()) {
			if (typeof entry === "string" && entry.length > 0) valid.push(entry);
			else warn(`slate: workerMcp ignored tool entry ${index + 1} for "${server}". Use a nonempty string.`);
		}
		entriesByServer.set(server, Object.freeze(valid));
	}
	return entriesByServer;
}

/** Compare a valid entry with a whole original tool name. */
export function matchesWorkerMcpEntry(entry: string, tool: string): boolean {
	const parts = entry.split("*");
	if (parts.length === 1) return entry === tool;
	const first = parts[0]!;
	const last = parts[parts.length - 1]!;
	const end = tool.length - last.length;
	if (first.length > end || !tool.startsWith(first) || !tool.endsWith(last)) return false;
	let cursor = first.length;
	for (let i = 1; i < parts.length - 1; i++) {
		const part = parts[i]!;
		const found = tool.indexOf(part, cursor);
		if (found === -1 || found + part.length > end) return false;
		cursor = found + part.length;
	}
	return true;
}

export function assertWorkerMcpRequest(value: unknown): asserts value is readonly string[] | undefined {
	const message = "mcpServers must be a list of exact Model Context Protocol (MCP) server names, not tool names.";
	if (value === undefined) return;
	if (!Array.isArray(value)) throw new Error(message);
	for (const server of value) {
		if (typeof server !== "string") throw new Error(message);
	}
}

export function selectWorkerMcpServers(permissions: WorkerMcpPermissions | undefined, value: unknown): string[] {
	assertWorkerMcpRequest(value);
	const names = [...new Set(value)];
	for (const server of names) {
		if (!permissions?.grantFor(server)) {
			throw new Error(`This action cannot request MCP server ${JSON.stringify(server)}. It was not available at session start or a setting closes access. The definition may be missing, disabled, or rejected by pi. The name may be too long or a permission list may restrict access. Built-in MCP may be off or replaced, or only an extension may register the server. Slate settings may be invalid or Slate may have failed to prepare definitions. Check the MCP status in pi and the Slate warnings from session start. Reload after correcting the problem. No worker started.`);
		}
	}
	return names;
}

export function renderWorkerMcpGuidance(permissions: WorkerMcpPermissions): string | undefined {
	if (permissions.serverNames.length === 0) return undefined;
	return `Model Context Protocol (MCP) servers provide external tools. Use mcpServers to request only the servers the action needs: ${permissions.serverNames.join(", ")}.`;
}
