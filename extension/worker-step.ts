import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { MAX_LONG_DESCRIPTION_CHARACTERS, MAX_STEP_CHARACTERS } from "./state.ts";
import { descriptionParameter } from "./writing-reminder.ts";

export const WORKER_STEP_TOOL = "slate_step";
export const WORKER_STEP_COMPONENT = "slate-worker-step";
export const WORKER_STEP_SOURCE = `<inline:${WORKER_STEP_COMPONENT}>`;
export const WORKER_STEP_GUIDANCE = "Send a step before each new group of actions in the same message as its first calls.";

export function createWorkerStep(onStep?: (label: string, longDescription: string) => void) {
	let ownsTurnTool = false;
	const extension: ExtensionFactory = (pi) => {
		pi.registerTool({
			name: WORKER_STEP_TOOL,
			label: "Worker step",
			exposure: "model-only",
			description: `Show the next group of actions on the thread row. ${WORKER_STEP_GUIDANCE} Never send a step beside the final answer.`,
			parameters: Type.Object({
				label: Type.String({ description: descriptionParameter(`Short step description, at most ${MAX_STEP_CHARACTERS} characters.`) }),
				longDescription: Type.String({ description: descriptionParameter(`Long step description, at most ${MAX_LONG_DESCRIPTION_CHARACTERS.toLocaleString("en-US")} characters.`) }),
			}),
			execute: async (_id, { label, longDescription }) => {
				onStep?.(label, longDescription);
				return { content: [{ type: "text", text: "Step received." }], details: {} };
			},
		});
	};
	return {
		extension,
		capture(owned: boolean) {
			ownsTurnTool = owned;
		},
		isCall(name: unknown, parent?: unknown) {
			return name === WORKER_STEP_TOOL && parent === undefined && ownsTurnTool;
		},
	};
}
