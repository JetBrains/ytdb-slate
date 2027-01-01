import { AsyncLocalStorage } from "node:async_hooks";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { sanitizeForNotify } from "./notify.ts";

export const NESTED_SETTLEMENT_WARNING_MS = 5000;
export const NESTED_SETTLEMENT_WARNING_PREFIX = "slate: nested tool call has not reported its end — ";
export const WORKER_NESTED_CLOSED_REASON = "Slate worker tool admission is closed.";

const admission = new AsyncLocalStorage<{ id: string; seenEnd?: true; finish?: () => void } | undefined>();

/** Keep an admitted direct call pending until Pi delivers its end to subscribers. */
export function trackDirectNested<T>(id: string | undefined, run: () => Promise<T>): Promise<T> {
	if (id === undefined) return admission.run(undefined, run);
	const record: NonNullable<ReturnType<typeof admission.getStore>> = { id };
	return admission.run(record, async () => {
		try { return await run(); }
		finally { if (record.seenEnd) record.finish?.(); }
	});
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
	const finish = (id: string, entry: { unadmitted: number; admitted: number }, admitted: boolean) => {
		if (admitted) { entry.admitted--; pending--; }
		else entry.unadmitted--;
		if (entry.unadmitted + entry.admitted === 0) calls.delete(id);
		if (pending === 0) resolveJoin?.();
	};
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
				if (record?.id === event.toolCallId) record.finish = () => finish(event.toolCallId, entry, true);
			}
			return undefined;
		});
		pi.on("tool_execution_end", (event) => {
			if (typeof event.parentToolCallId !== "string" || scriptOwns(event.parentToolCallId)) return;
			const entry = calls.get(event.toolCallId);
			if (!entry) return;
			const record = admission.getStore();
			if (record?.id === event.toolCallId && record.finish) {
				record.seenEnd = true;
				return;
			}
			if (entry.unadmitted > 0) finish(event.toolCallId, entry, false);
			else if (entry.admitted > 0) finish(event.toolCallId, entry, true);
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
