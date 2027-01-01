import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MODEL_CATEGORIES } from "./logical-model-categories.ts";
import type { LogicalRuntime } from "./logical-model-runtime.ts";

export const CATEGORY_CHOICES_TYPE = "slate-category-choices";

export function registerCategoryChoices(
	pi: ExtensionAPI,
	getRuntime: () => Readonly<LogicalRuntime> | undefined,
	isActive: (ctx: ExtensionContext) => boolean,
): void {
	let warned = false;
	let pending: { id: string; previousLeaf: string | null | undefined } | undefined;
	const warn = (ctx: ExtensionContext) => {
		if (warned) return;
		warned = true;
		const text = "slate: could not deliver or store the current category choices. Work can continue.";
		try {
			if (ctx.hasUI) { ctx.ui.notify(text, "warning"); return; }
		} catch { /* Use the console when the notice fails. */ }
		try { console.warn(text); } catch { /* Reporting is best effort. */ }
	};
	const checkStorage = (ctx: ExtensionContext) => {
		const expected = pending;
		pending = undefined;
		if (!expected) return;
		try {
			let entry = ctx.sessionManager.getLeafEntry();
			while (entry && entry.id !== expected.previousLeaf) {
				if (entry.type === "custom_message" && entry.customType === CATEGORY_CHOICES_TYPE && entry.details === expected.id) return;
				entry = entry.parentId ? ctx.sessionManager.getEntry(entry.parentId) : undefined;
			}
		} catch { /* A read error cannot confirm storage. */ }
		warn(ctx);
	};
	pi.on("session_start", () => { warned = false; pending = undefined; });
	pi.on("agent_settled", (_event, ctx) => checkStorage(ctx));
	pi.on("context", (event, ctx) => {
		checkStorage(ctx);
		try {
			const isChoice = (message: (typeof event.messages)[number]) => message.role === "custom" && message.customType === CATEGORY_CHOICES_TYPE;
			const latest = event.messages.findLast(isChoice);
			const runtime = isActive(ctx) ? getRuntime() : undefined;
			if (!runtime?.policy || runtime.criticalErrors.length > 0) {
				return latest ? { messages: event.messages.filter((message) => !isChoice(message)) } : undefined;
			}
			const content = [
				"Current models for Slate categories:",
				...MODEL_CATEGORIES.map((category) => {
					const route = runtime.selectCategory(ctx, category);
					return route ? `${category}: ${route.logicalModel} at ${route.effort} via ${route.provider}`
						: `${category}: no usable variant`;
				}),
				"This message replaces earlier choices. A choice can change before an action starts. The thread result names the variant that started.",
			].join("\n");
			if (latest?.role === "custom" && latest.content === content) return;
			const message = { customType: CATEGORY_CHOICES_TYPE, content, display: false, details: randomUUID() };
			const reply = { messages: [...event.messages, { ...message, role: "custom" as const, timestamp: Date.now() }] };
			// The request uses a copy. Pi stores the queued message after the current turn.
			try {
				const previousLeaf = ctx.sessionManager.getLeafId();
				pi.sendMessage(message, { triggerTurn: false });
				pending = { id: message.details, previousLeaf };
			} catch { warn(ctx); }
			return reply;
		} catch { warn(ctx); }
		return undefined;
	});
}
