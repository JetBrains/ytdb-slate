import {
	createMcpExtension, type ExtensionFactory, type LoadedMcpConfig, type McpExposure, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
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
		autoEnableCodemode: false,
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
		const owners = new Map<string, { label: string; server: string; tool: string }>();
		const conflicts = new Set<string>();
		const callable = new Set<string>();
		const seen = new WeakSet<ToolDefinition["execute"]>();
		const publish = <TParams extends TSchema, TDetails, TState>(definition: ToolDefinition<TParams, TDetails, TState>) => {
			const { name, exposure } = definition;
			const before = pi.getActiveTools();
			const known = pi.getAllTools().some(tool => tool.name === name && tool.exposure === "direct");
			pi.registerTool(definition);
			const after = pi.getActiveTools();
			const wanted = new Set(before);
			if (exposure === "hidden") wanted.delete(name);
			else if (!known && after.includes(name)) wanted.add(name);
			if (after.length !== wanted.size || after.some(tool => !wanted.has(tool))) pi.setActiveTools([...wanted]);
		};
		createMcpExtension({ loadConfig(ctx) {
			composition = check(ctx);
			if (composition.status === "failed") return { errors: [], servers: [], autoEnableCodemode: false };
			for (const entry of composition.config.servers) selected.add(entry.name);
			return directConfiguration(composition.config);
		} })({
			...pi,
			registerCommand() {},
			getMcpServers: () => [],
			getAllTools: () => pi.getAllTools().filter(tool => tool.name !== "tool_search"),
			registerPendingNamespace(_namespace, ready) { void ready.catch(() => undefined); },
			registerTool(definition) {
				// Pi uses a slash between the original server and tool names in its label.
				const slash = definition.label.indexOf("/");
				const server = definition.label.slice(0, slash);
				if (slash < 1 || !selected.has(server)) return;
				const tool = definition.label.slice(slash + 1);
				if (!permissions.entriesFor(server)?.some(entry => matchesWorkerMcpEntry(entry, tool))) return;
				const { name, label, execute } = definition;
				const owner = owners.get(name);
				const withdrawn = definition.exposure === "hidden" && seen.has(execute);
				seen.add(execute);
				const hide = () => {
					if (callable.delete(name)) publish({ ...definition, exposure: "hidden", execute: denied });
				};
				if (withdrawn && owner?.label === label) owners.delete(name);
				if (!withdrawn && owner !== undefined && owner.label !== label) {
					conflicts.add(owner.label);
					conflicts.add(label);
					unavailable.set(owner.label, { server: owner.server, tool: owner.tool, reason: "name not mapped" });
					unavailable.set(label, { server, tool, reason: "name not mapped" });
					hide();
					return;
				}
				if (!withdrawn && name.startsWith("mcp__")) owners.set(name, { label, server, tool });
				const reason = !name.startsWith("mcp__") || conflicts.has(label) ? "name not mapped"
					: definition.exposure === "hidden" ? "hidden"
					: definition.exposure !== "direct" ? "not declarable" : undefined;
				if (reason !== undefined) {
					if (!withdrawn && !unavailable.has(label)) unavailable.set(label, { server, tool, reason });
					if (!withdrawn || owner?.label === label) hide();
					return;
				}
				callable.add(name);
				publish({ ...definition, execute(id, params, signal, onUpdate, ctx) {
					return callable.has(name) && owners.get(name)?.label === label && !conflicts.has(label)
						? execute(id, params, signal, onUpdate, ctx) : denied();
				} });
			},
		});
	};
	return { factory, state };
}

function denied(): never {
	throw new Error("This Model Context Protocol tool is unavailable.");
}
