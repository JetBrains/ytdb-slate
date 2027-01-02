import type { ContextEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MODEL_CATEGORIES } from "./logical-model-categories.ts";
import type { LogicalRuntime } from "./logical-model-runtime.ts";

export const CATEGORY_CHOICES_TYPE = "slate-category-choices";

type Message = ContextEvent["messages"][number];
function isChoice(message: Message): message is Extract<Message, { role: "custom" }> {
	return message.role === "custom" && message.customType === CATEGORY_CHOICES_TYPE;
}

export function registerCategoryChoices(
	pi: ExtensionAPI,
	getRuntime: () => Readonly<LogicalRuntime> | undefined,
	isActive: (ctx: ExtensionContext) => boolean,
): void {
	let warned = false;
	const warn = (ctx: ExtensionContext) => {
		if (warned) return;
		warned = true;
		const text = "slate: could not show the current model choices to the orchestrator. Work can continue.";
		try {
			if (ctx.hasUI) { ctx.ui.notify(text, "warning"); return; }
		} catch { /* Use the console when the notice fails. */ }
		try { console.warn(text); } catch { /* Reporting is best effort. */ }
	};
	const render = (ctx: ExtensionContext) => {
		const runtime = isActive(ctx) ? getRuntime() : undefined;
		if (!runtime?.policy || runtime.criticalErrors.length > 0) return;
		return [
			"Current models for Slate categories:",
			...MODEL_CATEGORIES.map((category) => {
				const route = runtime.selectCategory(ctx, category);
				return route ? `${category}: ${route.logicalModel} at ${route.effort} via ${route.provider}/${route.model}`
					: `${category}: no usable variant`;
			}),
			"This message replaces earlier choices. A choice can change before an action starts. The thread result names the variant that started.",
		].join("\n");
	};
	pi.on("session_start", () => { warned = false; });
	pi.on("context", (event, ctx) => {
		try {
			const content = render(ctx);
			const latest = event.messages.findLast(isChoice);
			if (content === undefined) return latest ? { messages: event.messages.filter((message) => !isChoice(message)) } : undefined;
			if (latest?.content === content) return;
			return { messages: [...event.messages, { role: "custom", customType: CATEGORY_CHOICES_TYPE, content, display: false, timestamp: Date.now() }] };
		} catch { warn(ctx); }
		return undefined;
	});
	pi.on("turn_end", (event, ctx) => {
		if (event.outcome !== "completed" || event.toolResults.length === 0) return;
		try {
			const content = render(ctx);
			if (content === undefined || event.context.contextMessages.findLast(isChoice)?.content === content) return;
			return { entries: [...event.entries, { type: "custom_message", customType: CATEGORY_CHOICES_TYPE, content, display: false }] };
		} catch { warn(ctx); }
		return undefined;
	});
}
