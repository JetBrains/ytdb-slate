import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export const WORKER_STEP_TOOL = "slate_step";
export const WORKER_STEP_COMPONENT = "slate-worker-step";
export const WORKER_STEP_SOURCE = `<inline:${WORKER_STEP_COMPONENT}>`;
export const WORKER_STEP_GUIDANCE = "Send a step before each new group of actions in the same message as its first calls.";

export function createWorkerStep(onStep?: (label: string) => void) {
	// Pi keeps this schema object on the executable tool in each request snapshot.
	const parameters = Type.Object({ label: Type.String() });
	let ownsTurnTool = false;
	const extension: ExtensionFactory = (pi) => {
		pi.registerTool({
			name: WORKER_STEP_TOOL,
			label: "Worker step",
			exposure: "model-only",
			description: `Show the next group of actions on the thread row. Give a short, plain label for the user. ${WORKER_STEP_GUIDANCE} Never send a step beside the final answer.`,
			parameters,
			execute: async (_id, { label }) => {
				onStep?.(label);
				return { content: [{ type: "text", text: "Step received." }], details: {} };
			},
		});
	};
	return {
		extension,
		capture(tools: readonly { name: string; parameters: unknown }[] | undefined) {
			ownsTurnTool = tools?.some(tool => tool.name === WORKER_STEP_TOOL && tool.parameters === parameters) === true;
		},
		isCall(name: unknown, parent?: unknown) {
			return name === WORKER_STEP_TOOL && parent === undefined && ownsTurnTool;
		},
	};
}
