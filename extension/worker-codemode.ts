import { createCodemodeExtension, type ExtensionAPI, type ExtensionFactory, type ExtensionToolContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { OWNED_SCRIPT_TOOLS, SLATE_TOOL_NAMES } from "./worker-extensions.ts";
import { scriptReply, type WorkerScripts } from "./worker-scripts.ts";
import { HEARTBEAT_GUIDANCE } from "./worker-heartbeat.ts";

export const WORKER_CODEMODE_COMPONENT_NAME = "slate-worker-codemode";
const OWNED_SOURCE = `<inline:${WORKER_CODEMODE_COMPONENT_NAME}>`;

const SHELL_COMMON = "Shell rules. Every process that a command starts must end with the command, also after a cancellation. Run commands in the foreground. Do not leave jobs running with & or nohup. Do not start daemons or services. Use an option such as gradle --no-daemon. For parallel work, use several bash calls with Promise.all. A trap does not run after a cancellation.";
const SHELL_UNIX = "Do not use setsid, set -m, open, launchctl or the timeout command. Use the bash timeout value. Run a server as its own bash call without await. Make the script fail if that call ends before the client. Pi stops the server when the script ends and lists the call as failed. kill $! does not stop child processes.";
const SHELL_WINDOWS = "A cancellation or the bash timeout value can leave processes in Git Bash, also of foreground commands. Do not use start, cmd //c start or scheduled tasks. Stop a server before the script ends, also after an error, and check that it ended. Do not start a server that you cannot stop. Report each process that remains.";

export function bashScriptGuidance(description: string, platform: NodeJS.Platform): string {
	const local = platform === "win32" ? SHELL_WINDOWS : platform === "linux" || platform === "darwin" ? SHELL_UNIX : "";
	return `${description} Bash works only from a script. Use tools.bash with command (shell text) and optional timeout (seconds). Check shell text for JavaScript escapes. ${SHELL_COMMON}${local ? ` ${local}` : ""}`;
}

/** Internal worker component. It uses Pi's executor and public tool hooks. */
export function createWorkerCodemodeComponent(warn: (message: string) => void, background?: {
	scripts: WorkerScripts;
	context: (owner: string, signal: AbortSignal) => ExtensionToolContext;
	attachEvidence: (owner: string, id: string) => void;
}): ExtensionFactory {
	return (pi) => {
		// Keep call identifiers for retained script call functions throughout this session.
		const codemodeCalls = new Set<string>();
		const register: ExtensionAPI["registerTool"] = definition => {
			if (!background) return pi.registerTool(definition);
			const parameters = Type.Object({
				code: Type.String({ description: "JavaScript source." }),
				heartbeatMinutes: Type.Integer({ minimum: 1, maximum: 15, description: "Whole minutes between progress messages for this script." }),
			});
			// Pi supplies the definition for a script with a code string.
			const script = definition as unknown as ToolDefinition<typeof parameters>;
			const description = script.description.replace(
				"the input is the raw body of an async function (not JSON, no code fence)",
				"set code to the body of an async function without a code fence",
			);
			const base = `${description} Waits up to 10 seconds. A longer script returns a number. Its result arrives in a hidden message. Four scripts can hold slots. ${HEARTBEAT_GUIDANCE}`;
			pi.registerTool({ ...script, parameters, constrainedSampling: false,
				description: base,
				prepareLoadout(loadout) {
					const prepared = script.prepareLoadout?.(loadout);
					if (!loadout.declared.some(tool => tool.name === "bash")) return prepared;
					const bash = loadout.registered.find(tool => tool.name === "bash");
					if (!bash) return prepared;
					return { ...prepared, hiddenDeclarations: [...(prepared?.hiddenDeclarations ?? []), "bash"],
						descriptions: { ...prepared?.descriptions,
							codemode: `${base}\n\n${bashScriptGuidance(prepared?.descriptions?.bash ?? bash.description, process.platform)}` } };
				},
				prepareArguments(raw) {
					const minutes = (raw as { heartbeatMinutes?: unknown } | null)?.heartbeatMinutes;
					if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > 15) {
						throw new Error("Send an object with code and heartbeatMinutes. Set heartbeatMinutes to a whole number from 1 to 15.");
					}
					return raw as { code: string; heartbeatMinutes: number };
				},
				execute: (id, args, signal, update) => background.scripts.submit(async (owner, scriptSignal, inCall) => {
					return script.execute(id, args, scriptSignal, partial => {
						if (inCall()) update?.(partial);
					}, background.context(owner, scriptSignal));
				}, signal, owner => background.attachEvidence(owner, id), args.heartbeatMinutes, { ...args }, id),
			});
		};
		const api = Object.create(pi) as ExtensionAPI;
		Object.defineProperty(api, "registerTool", { value: register });
		createCodemodeExtension({ mode: "on", models: false })(api);
		if (background) pi.registerTool({
			name: "codemode_cancel",
			exposure: "model-only",
			label: "Cancel script",
			description: "Direct worker call. Cancel a running codemode script by its returned number and get its partial result.",
			parameters: Type.Object({ number: Type.Integer({ minimum: 1 }) }),
			execute: (_id, args) => Number.isSafeInteger(args.number)
				? background.scripts.cancel(args.number, true) : Promise.resolve(scriptReply("Use a returned script number.", true)),
		});
		// Pi preserves the empty parent on execution events but omits it on call events.
		const emptyParents = new Set<string>();
		pi.on("tool_execution_start", event => {
			if (event.parentToolCallId === "") emptyParents.add(event.toolCallId);
		});
		pi.on("tool_execution_end", event => {
			if (event.parentToolCallId === "") emptyParents.delete(event.toolCallId);
		});
		pi.on("tool_call", (event) => {
			const parent = event.parentToolCallId;
			// Pi omits the parent field when the actual parent identifier is empty.
			const nested = parent !== undefined || emptyParents.has(event.toolCallId);
			if (background && event.toolName === "bash") {
				if (parent && background.scripts.owns(parent) && pi.getActiveTools().includes("bash")) return;
				const reason = !pi.getActiveTools().includes("codemode")
					? "Scripts are not available. Report that you cannot run shell commands."
					: !pi.getActiveTools().includes("bash") ? 'Slate scripts cannot call inactive tool "bash".' : "Call bash from a script.";
				return { block: true, reason };
			}
			if (OWNED_SCRIPT_TOOLS.includes(event.toolName)) {
				if (nested) return { block: true, reason: `Slate blocks nested ${event.toolName} calls. Call tools from the current script.` };
				const source = pi.getAllTools().find((tool) => tool.name === event.toolName)?.sourceInfo.path;
				if (source !== OWNED_SOURCE) {
					const reason = `Slate blocked ${event.toolName} because its registered tool is not owned by the worker component.`;
					warn(`slate: ${reason}`);
					return { block: true, reason };
				}
				if (!background) codemodeCalls.add(event.toolCallId);
			}
			if (!nested) return;
			if (SLATE_TOOL_NAMES.includes(event.toolName)) {
				return { block: true, reason: `Slate scripts cannot call the Slate tool "${event.toolName}".` };
			}
			const scriptCall = !parent || codemodeCalls.has(parent) || background?.scripts.direct(parent);
			if (scriptCall && !pi.getActiveTools().includes(event.toolName)) {
				return { block: true, reason: `Slate scripts cannot call inactive tool "${event.toolName}".` };
			}
			return undefined;
		});
	};
}
