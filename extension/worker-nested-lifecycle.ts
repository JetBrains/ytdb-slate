import { AsyncLocalStorage } from "node:async_hooks";
import { isSkippedNestedReply } from "./worker-scripts.ts";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { sanitizeForNotify } from "./notify.ts";

export const NESTED_SETTLEMENT_WARNING_MS = 5000;
export const NESTED_SETTLEMENT_WARNING_PREFIX = "slate: nested tool call has not reported its end — ";
export const WORKER_NESTED_CLOSED_REASON = "Slate worker tool admission is closed.";

const admission = new AsyncLocalStorage<{ entered: boolean }>();
const directEnds = new WeakMap<object, boolean>();

/** Match a direct nested end to its admission even when Pi repeats an identifier. */
export async function trackDirectNested<T extends { result: object }>(run: () => Promise<T>): Promise<T> {
	const record = { entered: false };
	const outcome = await admission.run(record, run);
	directEnds.set(outcome.result, record.entered);
	return outcome;
}

/** Own nested admission and terminal evidence for one worker session. */
export function createWorkerNestedLifecycle(
	warn: (message: string) => void,
	warningMs = NESTED_SETTLEMENT_WARNING_MS,
	scriptOwns = (_parent: string) => false,
	scriptCalls: () => { id: string; name: string }[] = () => [],
) {
	let open = true;
	const calls = new Map<string, { unadmitted: number; admitted: number; name: string }>();
	let pending = 0;
	let resolveJoin: (() => void) | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const extension: ExtensionFactory = (pi) => {
		pi.on("tool_execution_start", (event) => {
			if (typeof event.parentToolCallId !== "string" || scriptOwns(event.parentToolCallId)) return;
			const entry = calls.get(event.toolCallId);
			if (entry) entry.unadmitted++;
			else calls.set(event.toolCallId, { unadmitted: 1, admitted: 0, name: event.toolName });
		});
		pi.on("tool_call", (event) => {
			if (!open) return { block: true, reason: WORKER_NESTED_CLOSED_REASON };
			const entry = calls.get(event.toolCallId);
			if (entry && entry.unadmitted > 0) {
				entry.unadmitted--;
				entry.admitted++;
				pending++;
				const record = admission.getStore();
				if (record) record.entered = true;
			}
			return undefined;
		});
		pi.on("tool_execution_end", (event) => {
			if (typeof event.parentToolCallId !== "string" || scriptOwns(event.parentToolCallId)) return;
			const entry = calls.get(event.toolCallId);
			if (!entry) return;
			const entered = isSkippedNestedReply(event.result) ? false : directEnds.get(event.result);
			if (entered === true || (entered === undefined && entry.unadmitted === 0)) {
				if (entry.admitted > 0) { entry.admitted--; pending--; }
			} else if (entry.unadmitted > 0) entry.unadmitted--;
			if (entry.unadmitted + entry.admitted === 0) calls.delete(event.toolCallId);
			if (pending === 0) resolveJoin?.();
		});
	};
	return {
		extension,
		close() { open = false; },
		startWarning() {
			timer = setTimeout(() => {
				const names = [...calls].filter(([, entry]) => entry.admitted > 0).map(([id, entry]) =>
					`identifier "${sanitizeForNotify(id)}", tool "${sanitizeForNotify(entry.name)}", count ${entry.admitted}`);
				for (const { id, name } of scriptCalls()) {
					names.push(`identifier "${sanitizeForNotify(id)}", tool "${sanitizeForNotify(name)}", count 1`);
				}
				if (names.length) warn(`${NESTED_SETTLEMENT_WARNING_PREFIX}${names.join(" | ")}. Settlement is still waiting.`);
			}, warningMs);
		},
		join(): Promise<void> {
			return pending === 0 ? Promise.resolve() : new Promise(resolve => { resolveJoin = resolve; });
		},
		clearWarning() { clearTimeout(timer); },
	};
}
