import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	CONFIG_DIR_NAME, DefaultResourceLoader, getAgentDir, SettingsManager,
	type ExtensionAPI, type ExtensionContext, type LoadedMcpConfig, type McpServerConfig, type McpServerEntry,
} from "@earendil-works/pi-coding-agent";
import type { WorkerMcpPermissions } from "./worker-mcp.ts";

type Context = Pick<ExtensionContext, "cwd" | "isProjectTrusted">;
type Problem = { category: "configuration problem"; server?: string };
type Unavailable = { category: "disabled" | "not defined"; server: string };
export type WorkerMcpDefinitions =
	| { status: "ready"; config: LoadedMcpConfig; outcomes: (Problem | Unavailable)[] }
	| { status: "failed"; outcomes: [{ category: "failed" }] };

const failed = (): WorkerMcpDefinitions => ({ status: "failed", outcomes: [{ category: "failed" }] });
const ready = (config: LoadedMcpConfig, outcomes: (Problem | Unavailable)[] = []): WorkerMcpDefinitions =>
	({ status: "ready", config, outcomes });
const record = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);
const overrideFields = new Set(["enabled", "exposure", "toolExposure"]);

async function prepareEntryCheck(cwd: string, agentDir: string): Promise<ExtensionAPI> {
	let api: ExtensionAPI | undefined;
	const loader = new DefaultResourceLoader({
		cwd, agentDir, settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
		systemPrompt: "", appendSystemPrompt: [],
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		extensionFactories: [instance => { api = instance; }],
	});
	await loader.reload();
	if (!api || loader.getExtensions().errors.length) throw new Error("MCP entry check unavailable");
	return api;
}

function checkEntry(api: ExtensionAPI, name: string, candidate: unknown): McpServerConfig | undefined {
	try {
		// The registration interface checks file values at run time.
		api.registerMcpServer(name, candidate as McpServerConfig);
	} catch (error) {
		if (error instanceof Error && (error.message.startsWith("Invalid MCP server registered by extension ") ||
			error.message.startsWith(`MCP server "${name}" conflicts with registered server `))) return undefined;
		throw error;
	}
	const accepted = api.getMcpServers().find(server => server.name === name);
	if (!accepted) throw new Error("MCP entry check lost a registration");
	return accepted.config;
}

function compose(api: ExtensionAPI, ctx: Context, agentDir: string,
	requested: ReadonlySet<string>, permitted: ReadonlySet<string>): WorkerMcpDefinitions {
	const entries = new Map<string, McpServerEntry>();
	const outcomes: (Problem | Unavailable)[] = [];
	const rejected = new Set<string>();
	let autoEnableCodemode: boolean | undefined;

	function reject(server: string) {
		if (!requested.has(server)) return;
		rejected.add(server);
		outcomes.push({ category: "configuration problem", server });
	}

	function acceptFile(source: string, scope: McpServerEntry["scope"]) {
		let content: string;
		try {
			content = readFileSync(source, "utf8");
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | undefined)?.code;
			if (code === "ENOENT" || code === "ENOTDIR") return;
			outcomes.push({ category: "configuration problem" });
			return;
		}
		let doc: unknown;
		try {
			doc = JSON.parse(content.replace(/^\uFEFF/, ""));
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
			outcomes.push({ category: "configuration problem" });
			return;
		}
		if (!record(doc) || (doc.mcpServers !== undefined && !record(doc.mcpServers))) {
			outcomes.push({ category: "configuration problem" });
			return;
		}
		if (typeof doc.autoEnableCodemode === "boolean") autoEnableCodemode = doc.autoEnableCodemode;
		for (const [name, value] of Object.entries(doc.mcpServers ?? {})) {
			const project = scope === "project";
			const base = entries.get(name);
			if (project && record(value)) {
				if (!["command", "url", "type"].some(key => Object.hasOwn(value, key))) {
					if (!base || Object.keys(value).some(key => !overrideFields.has(key))) {
						reject(name);
						continue;
					}
					const config = checkEntry(api, name, { ...base.config, ...value });
					if (config) entries.set(name, { ...base, config, override: source });
					else reject(name);
					continue;
				}
				if (Object.hasOwn(value, "url") && value.auth) {
					reject(name);
					continue;
				}
			}
			const config = checkEntry(api, name, value);
			if (config) entries.set(name, { name, config, scope, source });
			else reject(name);
		}
	}

	acceptFile(join(agentDir, "mcp.json"), "global");
	const projectConfig = ctx.isProjectTrusted() ? join(ctx.cwd, CONFIG_DIR_NAME, "mcp.json") : undefined;
	if (projectConfig) acceptFile(projectConfig, "project");
	const servers = [...entries.values()].filter(({ name, config }) =>
		config.enabled !== false && requested.has(name) && permitted.has(name));
	for (const name of requested) {
		if (!permitted.has(name)) continue;
		const entry = entries.get(name);
		if (entry?.config.enabled === false) outcomes.push({ category: "disabled", server: name });
		else if (!entry && !rejected.has(name)) outcomes.push({ category: "not defined", server: name });
	}
	const config: LoadedMcpConfig = { servers, errors: [] };
	if (autoEnableCodemode !== undefined) config.autoEnableCodemode = autoEnableCodemode;
	if (projectConfig !== undefined) config.projectConfig = projectConfig;
	return ready(config, outcomes);
}

/** Prepare one action's entry check. Call the returned function once with pi's context. */
export async function prepareWorkerMcpDefinitions(cwd: string, request: readonly string[], permissions: WorkerMcpPermissions):
Promise<(ctx: Context) => WorkerMcpDefinitions> {
	if (!request.length) return () => ready({ servers: [], errors: [] });
	try {
		const requested = new Set(request);
		const permitted = new Set(permissions.serverNames);
		const agentDir = getAgentDir();
		let check: ExtensionAPI | undefined = await prepareEntryCheck(cwd, agentDir);
		return ctx => {
			const current = check;
			check = undefined;
			if (!current) return failed();
			try {
				return compose(current, ctx, agentDir, requested, permitted);
			} catch {
				return failed();
			}
		};
	} catch {
		return failed;
	}
}
