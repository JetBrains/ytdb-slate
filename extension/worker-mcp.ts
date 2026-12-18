export interface WorkerMcpPermissions {
	readonly serverNames: readonly string[];
	readonly entriesFor: (server: string) => readonly string[] | undefined;
}

const permissionsByConfig = new WeakMap<object, WorkerMcpPermissions>();
const noPermissions: WorkerMcpPermissions = Object.freeze({
	serverNames: Object.freeze([]),
	entriesFor: () => undefined,
});

export function workerMcpPermissions(config: object): WorkerMcpPermissions {
	return permissionsByConfig.get(config) ?? noPermissions;
}

export function bindWorkerMcpPermissions(config: object, value: unknown, warn: (message: string) => void): void {
	if (value === undefined) return;
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		warn("slate: workerMcp must map server names to lists of tool entries.");
		return;
	}
	const entriesByServer = new Map<string, readonly string[]>();
	for (const [server, entries] of Object.entries(value)) {
		if (server.length === 0 || server.length > 64 || /[^A-Za-z0-9_-]/.test(server)) {
			warn("slate: workerMcp ignored an invalid server name. Use 1 to 64 letters A to Z or a to z, digits, underscores or hyphens.");
			continue;
		}
		if (!Array.isArray(entries)) {
			warn(`slate: workerMcp for "${server}" must be a list of tool entries.`);
			continue;
		}
		const valid: string[] = [];
		for (const [index, entry] of entries.entries()) {
			if (typeof entry === "string" && entry.length > 0) valid.push(entry);
			else warn(`slate: workerMcp ignored tool entry ${index + 1} for "${server}". Use a nonempty string.`);
		}
		if (valid.length > 0) entriesByServer.set(server, Object.freeze(valid));
	}
	permissionsByConfig.set(config, Object.freeze({
		serverNames: Object.freeze([...entriesByServer.keys()]),
		entriesFor: (server: string) => entriesByServer.get(server),
	}));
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

export function selectWorkerMcpServers(permissions: WorkerMcpPermissions, value: unknown): string[] {
	assertWorkerMcpRequest(value);
	const names = [...new Set(value)];
	for (const server of names) {
		if (!permissions.entriesFor(server)) {
			throw new Error(`This action cannot request MCP server ${JSON.stringify(server)}. Set at least one valid tool entry for that server in workerMcp. No worker started.`);
		}
	}
	return names;
}

export function renderWorkerMcpGuidance(permissions: WorkerMcpPermissions, enabled: boolean): string | undefined {
	if (!enabled || permissions.serverNames.length === 0) return undefined;
	return `Model Context Protocol (MCP) servers provide external tools. Use mcpServers to request only the servers the action needs: ${permissions.serverNames.join(", ")}.`;
}
