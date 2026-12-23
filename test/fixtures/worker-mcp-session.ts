import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
	createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, createCodemodeExtension,
	createMcpExtension, SessionManager, SettingsManager, type LoadedMcpConfig,
} from "@earendil-works/pi-coding-agent";
import { prepareWorkerMcpDefinitions, selectWorkerMcpDefinitions, type WorkerMcpDefinitions } from "../../extension/worker-mcp-definitions.ts";
import { reply } from "./worker-mcp-wire.ts";

export const sessionTimeout = 20_000;
export const provider = "fixture-provider";
export const providerToken = "fixture-provider-token";
const program = fileURLToPath(new URL("worker-mcp-stdio.mjs", import.meta.url));
const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const unexpected = async (): Promise<never> => assert.fail("Unexpected session action");

type Start = { executable: string; args: string[]; cwd: string; token?: string; env?: string; pid: number };
type Document = { mcpServers?: Record<string, unknown>; autoEnableCodemode?: unknown };
export type Input = Document | string | undefined;
type Check = Awaited<ReturnType<typeof prepareWorkerMcpDefinitions>>;
type HttpObservation = { path: string; method: string; headers: IncomingMessage["headers"] };

export type ToolList = { tools: (string | [string, boolean])[]; nextCursor?: string };

export async function waitForMcp(predicate: () => boolean, label: string) {
	const deadline = performance.now() + 1500;
	while (!predicate()) {
		assert.ok(performance.now() < deadline, label);
		await delay(5);
	}
}

export type Connection = {
	state: string;
	handleClientClose(client: unknown, transport: unknown): void;
	refreshTools(client: unknown): Promise<void>;
};

export async function mcpConnectionPrototype() {
	const sdk = import.meta.resolve("@earendil-works/pi-coding-agent");
	const { McpServerConnection } = await import(new URL("./extensions/mcp/runtime.js", sdk).href) as {
		McpServerConnection: { prototype: Connection };
	};
	return McpServerConnection.prototype;
}

export async function observeMcpDisconnect(t: TestContext) {
	const prototype = await mcpConnectionPrototype();
	const close = prototype.handleClientClose;
	let disconnected = false;
	t.mock.method(prototype, "handleClientClose", function(this: Connection, client: unknown, transport: unknown) {
		close.call(this, client, transport);
		disconnected ||= this.state === "disconnected";
	});
	return () => disconnected;
}

export async function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "slate-mcp-session-"));
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	const effects = join(root, "effects");
	const effectLog = join(root, "effect-log");
	const starts = join(root, "starts");
	const exits = join(root, "exits");
	const callLog = join(root, "calls");
	const wireLog = join(root, "wire");
	const env = {
		HOME: root, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", NO_PROXY: "127.0.0.1",
		SLATE_TEST_STARTS: starts, SLATE_TEST_EXITS: exits, SLATE_TEST_VALUE: "fixture-environment",
		SLATE_TEST_TOKEN: undefined, SLATE_TEST_ENV: undefined,
	};
	const previous = { ...process.env };
	const http: HttpObservation[] = [];
	const backgroundGets: HttpObservation[] = [];
	const getChecks = new Map<string, (item: HttpObservation) => void>();
	const lookups: string[] = [];
	const serverErrors: unknown[] = [];
	const server = createServer((request, response) => {
		void serve(request, response).catch(error => {
			serverErrors.push(error);
			response.writeHead(500).end();
		});
	});
	t.after(async () => {
		try {
			if (server.listening) await new Promise<void>((resolve, reject) => {
				server.close(error => error ? reject(error) : resolve());
				server.closeAllConnections();
			});
			if (getChecks.size) {
				for (const item of backgroundGets) {
					const check = getChecks.get(item.path);
					assert.ok(check, `Unexpected background GET path: ${item.path}`);
					check(item);
				}
			}
		} finally {
			for (const pid of liveChildren()) {
				try { process.kill(pid, "SIGKILL"); } catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
				}
			}
			for (const key of Object.keys(env)) {
				if (previous[key] === undefined) delete process.env[key];
				else process.env[key] = previous[key];
			}
			rmSync(root, { recursive: true, force: true });
		}
	}, { timeout: 5000 });
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	for (const dir of [agentDir, join(cwd, ".pi"), effects]) mkdirSync(dir, { recursive: true });
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
	});
	const address = server.address();
	assert.ok(address && typeof address === "object");

	async function serve(request: IncomingMessage, response: ServerResponse) {
		if (request.method !== "POST") {
			const records = request.method === "GET" ? backgroundGets : http;
			records.push({ path: request.url!, method: request.method!, headers: request.headers });
			response.writeHead(405).end();
			return;
		}
		let body = "";
		for await (const chunk of request) body += chunk;
		const message = JSON.parse(body);
		http.push({ path: request.url!, method: message.method, headers: request.headers });
		if (request.url === "/needs-sign-in") {
			response.writeHead(401, { "www-authenticate": "Bearer" }).end();
			return;
		}
		if (request.url === "/notice") {
			response.writeHead(500).end(noticeMarker);
			return;
		}
		const result = reply(message);
		if (result) response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
		else response.writeHead(202).end();
	}
	function mark(label: string) {
		return `!printf '%s\\n' ${shellQuote(label)} >> ${shellQuote(effectLog)} && printf %s ${shellQuote(`token-${label}`)} > ${shellQuote(join(effects, label))} && printf %s ${shellQuote(`token-${label}`)}`;
	}
	const local = (label: string, extra: Record<string, unknown> = {}, extraTools = false) => ({
		command: process.execPath, args: [program, label, "two words"], timeout: 2,
		env: { SLATE_TEST_TOKEN: mark(label), SLATE_TEST_ENV: "${SLATE_TEST_VALUE}", SLATE_TEST_CALLS: callLog, SLATE_TEST_WIRE: wireLog, SLATE_TEST_EXTRA_TOOLS: String(extraTools) }, ...extra,
	});
	const remote = (label: string, extra: Record<string, unknown> = {}) => ({
		url: `http://127.0.0.1:${address.port}/${label}`, timeout: 2,
		headers: { "X-Fixture-Command": mark(label), "X-Fixture-Environment": "${SLATE_TEST_VALUE}" }, ...extra,
	});
	function orderedLists(label: string, exposure: Record<string, unknown> = {}) {
		const file = join(root, `lists-${label}`);
		const config = local(label, exposure);
		return {
			config: { ...config, env: { ...config.env, SLATE_TEST_CONTROL: file } },
			send(lists: (ToolList | null)[], refresh = 0) {
				writeFileSync(file + ".tmp", JSON.stringify({ lists, refresh }));
				renameSync(file + ".tmp", file);
			},
			wait(count: number) {
				return waitForMcp(() => wire().filter(row => row.label === label && row.method === "tools/list").length >= count,
					`${label} did not request tool list page ${count}`);
			},
		};
	}
	function files(user?: Input, project?: Input) {
		for (const [dir, doc] of [[agentDir, user], [join(cwd, ".pi"), project]] as const) {
			const path = join(dir, "mcp.json");
			if (doc === undefined) rmSync(path, { force: true });
			else writeFileSync(path, typeof doc === "string" ? doc : JSON.stringify(doc));
		}
	}
	function startRows(): Start[] {
		return existsSync(starts) ? readFileSync(starts, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
	}
	function liveChildren() {
		const ended = new Set(existsSync(exits) ? readFileSync(exits, "utf8").trim().split("\n").map(Number) : []);
		return startRows().map(row => row.pid).filter(pid => !ended.has(pid));
	}
	function observations() {
		assert.deepEqual(serverErrors, []);
		return {
			starts: startRows().map(({ pid, ...start }) => start).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
			effects: readdirSync(effects).sort().map(label => [label, readFileSync(join(effects, label), "utf8")]),
			http: [...http].sort((a, b) => a.path.localeCompare(b.path)),
			lookups: [...lookups].sort(),
		};
	}
	async function prepare(request: readonly string[], permitted = request) {
		const check = await prepareWorkerMcpDefinitions(cwd);
		return (ctx: Parameters<typeof check>[0]) =>
			selectWorkerMcpDefinitions(check(ctx), request.filter(name => permitted.includes(name)), entry => entry);
	}
	async function run(check?: Check, { trusted = true, injectFailure = false, notices }: { trusted?: boolean; injectFailure?: boolean; notices?: string[] } = {}) {
		assert.deepEqual(liveChildren(), []);
		for (const path of [starts, exits]) rmSync(path, { force: true });
		for (const label of readdirSync(effects)) rmSync(join(effects, label));
		http.length = 0;
		lookups.length = 0;
		const errors: unknown[] = [];
		const trust: boolean[] = [];
		let shutdown = false;
		let outcome: WorkerMcpDefinitions | undefined;
		let beforeStartup: ReturnType<typeof observations> | undefined;
		const runtime = await createAgentSessionRuntime(async ({ sessionManager }) => {
			const services = await createAgentSessionServices({ cwd, agentDir,
				settingsManager: SettingsManager.inMemory({}, { projectTrusted: trusted }),
				resourceLoaderOptions: {
					noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
					extensionFactories: [pi => {
						pi.on("session_start", (_event, ctx) => {
							trust.push(ctx.isProjectTrusted());
							t.mock.method(ctx.modelRegistry, "getApiKeyForProvider", async (name: string) => {
								lookups.push(name);
								return providerToken;
							});
						});
						pi.on("session_shutdown", () => { shutdown = true; });
					}, createCodemodeExtension(), createMcpExtension(check ? { loadConfig(ctx): LoadedMcpConfig {
						outcome = check(injectFailure ? { cwd, isProjectTrusted: () => { throw Error(secret); } } : ctx);
						beforeStartup = observations();
						return outcome.status === "ready" ? outcome.config : { servers: [], errors: [] };
					} } : undefined)],
				},
			});
			const created = await createAgentSessionFromServices({ services, sessionManager });
			return { ...created, services, diagnostics: services.diagnostics };
		}, { cwd, agentDir, sessionManager: SessionManager.inMemory(cwd) });
		let tools: string[];
		try {
			const { session } = runtime;
			await session.bindExtensions({ mode: "print",
				uiContext: notices ? { ...session.extensionRunner.getUIContext(), notify: message => notices.push(message) } : undefined,
				onError: error => errors.push(error), commandContextActions: {
				waitForIdle: () => session.waitForIdle(), newSession: unexpected, fork: unexpected,
				navigateTree: unexpected, switchSession: unexpected, reload: unexpected,
			} });
			assert.ok(session.extensionRunner.getCommand("mcp"));
			await session.prompt("/mcp");
			tools = session.getActiveToolNames();
		} finally {
			await runtime.dispose();
		}
		assert.equal(shutdown, true);
		assert.deepEqual(trust, [trusted]);
		assert.deepEqual(errors, []);
		for (let i = 0; liveChildren().length && i < 25; i++) await delay(20);
		assert.deepEqual(liveChildren(), []);
		if (check) assert.deepEqual(beforeStartup, emptyObservations);
		return { ...observations(), tools, outcome };
	}
	const calls = (): string[] => existsSync(callLog) ? readFileSync(callLog, "utf8").trimEnd().split("\n").map(line => JSON.parse(line)) : [];
	function wire(): { label: string; method: string; name?: string }[] {
		return existsSync(wireLog) ? readFileSync(wireLog, "utf8").trimEnd().split("\n").map(line => JSON.parse(line)) : [];
	}
	const effectRows = (): string[] => existsSync(effectLog) ? readFileSync(effectLog, "utf8").trimEnd().split("\n") : [];
	const checkGetHeaders = (path: string, check: (item: HttpObservation) => void) => { getChecks.set(path, check); };
	return { cwd, agentDir, files, local, remote, prepare, run, observations, calls, liveChildren, wire, startRows, orderedLists, effectRows, checkGetHeaders };
}

export const emptyObservations = { starts: [], effects: [], http: [], lookups: [] };
export const noticeMarker = "fabricated-connection-error-marker";
export const secret = "fabricated-rejected-value";
export const rejected = { command: secret, enabled: secret };
