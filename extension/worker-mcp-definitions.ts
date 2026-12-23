import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	CONFIG_DIR_NAME, DefaultResourceLoader, getAgentDir, SettingsManager,
	type ExtensionAPI, type ExtensionContext, type LoadedMcpConfig, type McpExposure, type McpServerConfig, type McpServerEntry,
} from "@earendil-works/pi-coding-agent";
import {
	createWorkerMcpPermissions, matchesWorkerMcpEntry, NO_WORKER_MCP,
	type WorkerMcpGrant, type WorkerMcpList, type WorkerMcpPermissions,
} from "./worker-mcp.ts";

type Context = Pick<ExtensionContext, "cwd" | "isProjectTrusted">;
type Problem = { category: "configuration problem"; server?: string };
type Unavailable = { category: "disabled" | "not defined" | "changed since session start"; server: string };
export type WorkerMcpDefinitions =
	| { status: "ready"; config: LoadedMcpConfig; outcomes: (Problem | Unavailable)[] }
	| { status: "failed"; outcomes: [{ category: "failed" }] };

const failed = (): WorkerMcpDefinitions => ({ status: "failed", outcomes: [{ category: "failed" }] });
const ready = (config: LoadedMcpConfig, outcomes: (Problem | Unavailable)[] = []) =>
	({ status: "ready" as const, config, outcomes });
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

function compose(api: ExtensionAPI, ctx: Context, agentDir: string) {
	const entries = new Map<string, McpServerEntry>();
	const outcomes: Problem[] = [];
	let autoEnableCodemode: boolean | undefined;

	function reject(server: string) {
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
	const config: LoadedMcpConfig = { servers: [...entries.values()], errors: [] };
	if (autoEnableCodemode !== undefined) config.autoEnableCodemode = autoEnableCodemode;
	if (projectConfig !== undefined) config.projectConfig = projectConfig;
	return ready(config, outcomes);
}

/** Prepare a connection-free entry check. Call it once with pi's context. */
export async function prepareWorkerMcpDefinitions(cwd: string): Promise<(ctx: Context) => WorkerMcpDefinitions> {
	try {
		const agentDir = getAgentDir();
		let check: ExtensionAPI | undefined = await prepareEntryCheck(cwd, agentDir);
		return ctx => {
			const current = check;
			check = undefined;
			if (!current) return failed();
			try {
				return compose(current, ctx, agentDir);
			} catch {
				return failed();
			}
		};
	} catch {
		return failed;
	}
}

export function selectWorkerMcpDefinitions(
	result: WorkerMcpDefinitions, names: readonly string[], select: (entry: McpServerEntry) => McpServerEntry | undefined,
): WorkerMcpDefinitions {
	if (result.status === "failed") return result;
	const requested = new Set(names);
	const outcomes = result.outcomes.filter(({ server }) => server === undefined || requested.has(server));
	const rejected = new Set(outcomes.map(({ server }) => server));
	const available = new Map(result.config.servers.map(entry => [entry.name, entry]));
	const servers: McpServerEntry[] = [];
	for (const entry of result.config.servers) {
		if (!requested.has(entry.name) || entry.config.enabled === false) continue;
		const selected = select(entry);
		if (selected) servers.push(selected);
	}
	for (const server of requested) {
		const entry = available.get(server);
		if (entry?.config.enabled === false) outcomes.push({ category: "disabled", server });
		else if (!entry && !rejected.has(server)) outcomes.push({ category: "not defined", server });
	}
	return ready({ ...result.config, servers }, outcomes);
}

const directUnlessHidden = (exposure?: McpExposure): McpExposure => exposure === "hidden" ? "hidden" : "direct";

function definitionText(config: McpServerConfig): string {
	// Tag numbers and strings separately. Keep the sign of zero and preserve field order.
	return JSON.stringify(config, (_key, value: unknown) => {
		if (typeof value === "string") return `s:${value}`;
		if (typeof value === "number") return Object.is(value, -0) ? "n:-0" : `n:${value}`;
		return value;
	});
}

export function workerMcpDefinition(entry: McpServerEntry) {
	const config = {
		...entry.config,
		exposure: directUnlessHidden(entry.config.exposure),
		// Pi checks exact keys before patterns. Inherited keys are not overrides.
		toolExposure: Object.setPrototypeOf(Object.fromEntries(Object.entries(entry.config.toolExposure ?? {}).map(([name, exposure]) =>
			[name, directUnlessHidden(exposure)])), null),
	};
	// The worker configuration follows from the complete composed configuration.
	return { entry: { ...entry, config }, signature: definitionText(entry.config) };
}

export async function prepareWorkerMcpPermissions(
	ctx: Context, builtin: boolean, home: WorkerMcpList, project: WorkerMcpList, warn: (message: string) => void,
): Promise<WorkerMcpPermissions> {
	if (!builtin && !home) return NO_WORKER_MCP;
	const agentDir = getAgentDir();
	const api = await prepareEntryCheck(ctx.cwd, agentDir);
	const result = compose(api, ctx, agentDir);
	if (!builtin) {
		for (const { server } of result.outcomes) {
			if (server === undefined) warn("slate: Skipped a worker MCP server file at session start.");
			else if (home?.has(server) || project?.has(server)) {
				warn("slate: Rejected a worker MCP definition for a server in a permission list at session start.");
			}
		}
	}
	const grants = new Map<string, WorkerMcpGrant>();
	for (const entry of result.config.servers) {
		const { name, config } = entry;
		if (name.length > 64) {
			warn("slate: Ignored a worker MCP server name longer than 64 characters.");
			continue;
		}
		if (config.enabled === false || home === null || project === null) continue;
		const homeEntries = home?.get(name);
		const projectEntries = project?.get(name);
		if ((home && !homeEntries?.length) || (project && !projectEntries?.length)) continue;
		grants.set(name, {
			definition: definitionText(config),
			allowsTool: tool => (homeEntries?.some(pattern => matchesWorkerMcpEntry(pattern, tool)) ?? true)
				&& (projectEntries?.some(pattern => matchesWorkerMcpEntry(pattern, tool)) ?? true),
		});
	}
	return createWorkerMcpPermissions(grants);
}
