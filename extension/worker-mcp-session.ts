import {
	createMcpExtension, type ExtensionFactory, type LoadedMcpConfig, type McpExposure, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { prepareWorkerMcpDefinitions, type WorkerMcpDefinitions } from "./worker-mcp-definitions.ts";
import { matchesWorkerMcpEntry, type WorkerMcpPermissions } from "./worker-mcp.ts";

type UnavailableTool = {
	server: string;
	tool: string;
	reason: "hidden" | "not declarable" | "name not mapped";
};

export interface WorkerMcpState {
	outcomes(): readonly WorkerMcpDefinitions["outcomes"][number][];
	unavailableTools(): readonly UnavailableTool[];
}

const directUnlessHidden = (exposure?: McpExposure): McpExposure => exposure === "hidden" ? "hidden" : "direct";

function directConfiguration(config: LoadedMcpConfig): LoadedMcpConfig {
	return {
		...config,
		servers: config.servers.map(entry => ({ ...entry, config: {
			...entry.config,
			exposure: directUnlessHidden(entry.config.exposure),
			// Pi resolves exact and pattern overrides in this order. Inherited keys are not overrides.
			toolExposure: Object.setPrototypeOf(Object.fromEntries(Object.entries(entry.config.toolExposure ?? {}).map(([name, exposure]) =>
				[name, directUnlessHidden(exposure)])), null),
		} })),
	};
}

export async function prepareWorkerMcpSession(cwd: string, request: readonly string[], permissions: WorkerMcpPermissions) {
	const failed = (): WorkerMcpDefinitions => ({ status: "failed", outcomes: [{ category: "failed" }] });
	const check = await prepareWorkerMcpDefinitions(cwd, request, permissions).catch(() => failed);
	let composition: WorkerMcpDefinitions | undefined;
	const unavailable = new Map<string, UnavailableTool>();
	const state: WorkerMcpState = {
		outcomes: () => composition?.outcomes ?? [],
		unavailableTools: () => [...unavailable.values()],
	};
	const factory: ExtensionFactory = pi => {
		const selected = new Set<string>();
		const owners = new Map<string, string>();
		const callable = new Set<string>();
		const seen = new WeakSet<ToolDefinition["execute"]>();
		createMcpExtension({ loadConfig(ctx) {
			composition = check(ctx);
			if (composition.status === "failed") return { errors: [], servers: [] };
			for (const entry of composition.config.servers) selected.add(entry.name);
			return directConfiguration(composition.config);
		} })({
			...pi,
			registerCommand() {},
			getMcpServers: () => composition?.status === "ready" ? pi.getMcpServers() : [],
			getAllTools: () => pi.getAllTools().filter(tool => tool.name !== "tool_search"),
			registerPendingNamespace(_namespace, ready) { void ready.catch(() => undefined); },
			registerTool(definition) {
				// Pi uses a slash between the original server and tool names in its label.
				const slash = definition.label.indexOf("/");
				const server = definition.label.slice(0, slash);
				if (slash < 1 || !selected.has(server)) return;
				const tool = definition.label.slice(slash + 1);
				if (!permissions.entriesFor(server)?.some(entry => matchesWorkerMcpEntry(entry, tool))) return;
				const { name, execute } = definition;
				const owner = owners.get(name);
				const withdrawn = definition.exposure === "hidden" && seen.has(execute);
				seen.add(execute);
				const reason = !name.startsWith("mcp__") || (owner !== undefined && owner !== definition.label)
					? "name not mapped"
					: definition.exposure === "hidden" ? "hidden"
					: definition.exposure !== "direct" ? "not declarable" : undefined;
				if (reason !== undefined) {
					if (!withdrawn && !unavailable.has(definition.label)) unavailable.set(definition.label, { server, tool, reason });
					if (callable.delete(name)) pi.registerTool({ ...definition, exposure: "hidden", execute: denied });
					return;
				}
				owners.set(name, definition.label);
				callable.add(name);
				pi.registerTool({ ...definition, execute(id, params, signal, onUpdate, ctx) {
					return callable.has(name) ? execute(id, params, signal, onUpdate, ctx) : denied();
				} });
			},
		});
	};
	return { factory, state };
}

function denied(): never {
	throw new Error("This Model Context Protocol tool is unavailable.");
}
