import { stripVTControlCharacters } from "node:util";
import {
	AssistantMessageComponent, UserMessageComponent, CustomMessageComponent,
	CompactionSummaryMessageComponent, BranchSummaryMessageComponent, ToolExecutionComponent,
	createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition,
	createBashToolDefinition, createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition,
	getMarkdownTheme, type SettingsManager, type Theme,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth, wrapTextWithAnsi, type TUI } from "@earendil-works/pi-tui";
import { protectDisplay } from "./render.ts";
import type { TranscriptEntry } from "./transcript-file.ts";

// Remove control strings that can contain text before stripping individual controls.
const controlString = /(?:\x1b\]|\x9d)[^\x1b\x07\x90\x98\x9c\x9d\x9e\x9f]*(?:\x07|\x1b\\|\x9c)|(?:\x1b[P_X^]|[\x90\x98\x9e\x9f])[^\x1b\x90\x98\x9c\x9d\x9e\x9f]*(?:\x1b\\|\x9c)/gu;
export const transcriptText = (text: string, oneLine = false): string =>
	protectDisplay(stripVTControlCharacters(text.replace(controlString, "")), oneLine);
export const wrapTranscript = (text: string, width: number) => text.split("\n").flatMap(line => wrapTextWithAnsi(line.replaceAll("\t", "   "), width));
const wrap = wrapTranscript;
const object = (data: unknown): TranscriptEntry => data && typeof data === "object" && !Array.isArray(data) ? data as TranscriptEntry : {};
const string = (data: unknown) => typeof data === "string" ? data : "";
const array = (data: unknown): TranscriptEntry[] => Array.isArray(data) ? data.map(object) : [];

function clean(data: unknown): unknown {
	if (typeof data === "string") return transcriptText(data);
	if (!data || typeof data !== "object") return data;
	if (Array.isArray(data)) return data.map(clean);
	if (object(data).type === "image") return { type: "text", text: "[Image not shown]" };
	return Object.fromEntries(Object.entries(data).map(([key, value]) => [transcriptText(key), clean(value)]));
}

function contents(data: unknown): string {
	return typeof data === "string" ? data : array(data).map(block => string(block.text)).join("\n");
}

export function stepLines(label: string, width: number, accent: (text: string) => string): string[] {
	const text = transcriptText(label, true);
	const pad = width >= 6 ? 4 : 0;
	const lines = wrap(text, Math.max(1, width - pad)).map(line => {
		const start = pad ? `── ${line} ` : line;
		return accent(start + "─".repeat(Math.max(0, width - visibleWidth(start))));
	});
	return ["", ...lines, ""];
}

const factories = new Map(Object.entries({ read: createReadToolDefinition, write: createWriteToolDefinition,
	edit: createEditToolDefinition, bash: createBashToolDefinition, find: createFindToolDefinition,
	grep: createGrepToolDefinition, ls: createLsToolDefinition }));

interface Draw {
	width: number;
	thinking: boolean;
	expanded: boolean;
	version: number;
}

export class TranscriptRow {
	prev?: TranscriptRow;
	next?: TranscriptRow;
	tool = false;
	expanded?: boolean;
	private cache?: { width: number; version: number; lines: string[] };
	private draw: (style: Draw) => readonly string[];
	constructor(draw: (style: Draw) => readonly string[]) { this.draw = draw; }
	refresh(): void { this.cache = undefined; }
	lines(style: Draw): string[] {
		if (this.cache?.width === style.width && this.cache.version === style.version) return this.cache.lines;
		let lines: string[];
		try {
			lines = this.draw({ ...style, expanded: this.expanded ?? style.expanded })
				.map(line => line.replace(/^(?:\x1b\]133;[^\x07\x1b]*(?:\x07|\x1b\\))+/u, ""));
		} catch { lines = wrap("[This transcript part could not be drawn]", style.width); }
		this.cache = { width: style.width, version: style.version, lines };
		return lines;
	}
}

interface ToolPart {
	name: string;
	input: unknown;
	result?: TranscriptEntry;
	own: boolean;
	row: TranscriptRow;
}

export class TranscriptRows {
	first?: TranscriptRow;
	last?: TranscriptRow;
	model = "";
	effort = "";
	taskSeen = false;
	damaged = false;
	private calls = new Map<string, ToolPart>();
	private sources = new Map<string, string>();
	private ui: TUI;
	private theme: Theme;
	private cwd: string;
	private settings: Pick<SettingsManager, "getCodeBlockIndent" | "getShowLinkUrls" | "getOutputPad">;
	private task?: string;

	constructor(ui: TUI, theme: Theme, cwd: string, settings: TranscriptRows["settings"], task?: string) {
		this.ui = ui;
		this.theme = theme;
		this.cwd = cwd;
		this.settings = settings;
		this.task = task;
	}

	private add(draw: (style: Draw) => readonly string[]): TranscriptRow {
		const row = new TranscriptRow(draw);
		row.prev = this.last;
		if (this.last) this.last.next = row;
		else this.first = row;
		this.last = row;
		return row;
	}

	private markdown() {
		return {
			...getMarkdownTheme(), codeBlockIndent: this.settings.getCodeBlockIndent(),
			showLinkUrls: this.settings.getShowLinkUrls(),
			resolveLink: (href: string) => /^(https?|mailto):/iu.test(href) ? href : undefined,
		};
	}

	taskLines(width: number, task: string): readonly string[] {
		const text = transcriptText(task);
		return text.length > 8_000 ? wrap(`${text}\n[Large part shown as plain text]`, width) :
			new UserMessageComponent(text, this.markdown(), this.settings.getOutputPad()).render(width);
	}

	private plain(text: string): void { this.add(({ width }) => wrap(text, width)); }

	private tool(part: ToolPart, id: string, { width, expanded }: Draw): readonly string[] {
		const { name, input, result, own } = part;
		const reply = contents(result?.content);
		if (name === "slate_step" && own) {
			const label = string(object(input).label) || JSON.stringify(input) || "No report text";
			const fixed = own && result?.isError === false && reply === "Step received." &&
				array(result.content).length === 1 && array(result.content)[0]?.type === "text";
			return [...stepLines(label, width, text => this.theme.fg("accent", text)),
				...(result && !fixed ? wrap(`Reply: ${reply}`, width) : [])];
		}
		const definition = own ? factories.get(name) : undefined;
		const extra = result?.details === undefined ? "" : `\n${JSON.stringify(result.details, null, 2)}`;
		const args = JSON.stringify(input) ?? "";
		const size = args.length + reply.length + extra.length;
		const longLine = (text: string) => text.split("\n").some(line => line.length > 2_000);
		const large = size > (name === "edit" ? 8_000 : 64_000) || [args, reply, extra].some(longLine);
		if (!definition || !result || large || (name === "edit" && (result.isError || !object(result.details).diff))) {
			const note = definition && large ? "\n[Large part shown as plain text]" : "";
			return wrap(`${transcriptText(name, true)} ${args}${result ? `\nResult: ${reply}${extra}` : ""}${note}`, width);
		}
		const component = new ToolExecutionComponent(name, id, input, { showImages: false, outputPad: this.settings.getOutputPad() },
			definition(this.cwd), this.ui, this.cwd);
		component.setExpanded(expanded);
		component.updateResult({ content: array(result.content).map(block => ({ type: "text", text: string(block.text) })),
			details: result.details, isError: result.isError === true }, false);
		const lines = component.render(width);
		if (!expanded && name === "read" && !result.isError && reply) {
			return [...lines, ...wrap(this.theme.fg("muted", "More output. Press o to show it."), width)];
		}
		return lines;
	}

	private message(msg: TranscriptEntry): void {
		const role = msg.role;
		const text = contents(msg.content);
		const content = array(msg.content);
		if (role === "system") return;
		if (role === "toolResult") {
			const id = string(msg.toolCallId);
			const call = this.calls.get(id);
			if (call) { call.result = msg; call.row.refresh(); }
			else this.plain(`Result for ${transcriptText(string(msg.toolName), true)}: ${text}`);
			return;
		}
		if (role === "assistant") {
			if (msg.provider && msg.model) this.model = `${transcriptText(string(msg.provider), true)}/${transcriptText(string(msg.model), true)}`;
			const blocks = content.filter(block => block.type === "text" || block.type === "thinking");
			if (blocks.length || msg.errorMessage || ["length", "error", "aborted"].includes(string(msg.stopReason))) this.add(({ width, thinking }) => {
				const visible = blocks.filter(block => thinking || block.type !== "thinking");
				const raw = visible.map(block => string(block.text ?? block.thinking)).join("\n");
				if (raw.length > 8_000) return wrap(`${raw}\n[Large part shown as plain text]`, width);
				return new AssistantMessageComponent({ ...msg, content: blocks } as unknown as ConstructorParameters<typeof AssistantMessageComponent>[0],
					!thinking, this.markdown(), undefined, this.settings.getOutputPad()).render(width);
			});
			for (const block of content) if (block.type === "toolCall") {
				const id = string(block.id), name = string(block.name);
				if (!id || !name) { this.damaged = true; continue; }
				const draw = (style: Draw) => this.tool(part, id, style);
				const part: ToolPart = { name, input: block.arguments, own: this.sources.get(id) === name, row: this.add(draw) };
				part.row.tool = part.own && factories.has(name);
				this.calls.set(id, part);
			}
			return;
		}
		if (role === "user") {
			let taskText = text;
			const task = this.task === undefined ? undefined : transcriptText(this.task);
			const heading = "\n## Action\n";
			if (!this.taskSeen && task !== undefined && text.startsWith("## Context from prior episodes (loaded by Slate)\n") && text.endsWith(heading + "\n" + task)) {
				this.plain(text.slice(0, -heading.length - task.length - 1).trimEnd());
				taskText = task;
			}
			if (taskText === task) this.taskSeen = true;
			this.add(({ width }) => taskText.length > 8_000 ? wrap(`${taskText}\n[Large part shown as plain text]`, width) :
				new UserMessageComponent(taskText, this.markdown(), this.settings.getOutputPad()).render(width));
			return;
		}
		if (role === "custom") {
			const label = transcriptText(string(msg.customType), true);
			this.add(({ width }) => text.length > 8_000 ? wrap(`${label}\n${text}\n[Large part shown as plain text]`, width) :
				new CustomMessageComponent({ role: "custom", customType: label, content: text, display: true, timestamp: Number(msg.timestamp) || 0 },
					undefined, this.markdown(), this.settings.getOutputPad()).render(width));
			return;
		}
		if (text) this.plain(`${transcriptText(string(role), true) || "Message"}: ${text}`);
		else this.damaged = true;
	}

	append(raw: TranscriptEntry): boolean {
		const previous = this.last;
		try { this.appendClean(clean(raw) as TranscriptEntry); }
		catch { this.damaged = true; }
		return previous !== this.last || object(raw.message).role === "toolResult";
	}

	private appendClean(entry: TranscriptEntry): void {
		switch (entry.type) {
			case "message": this.message(object(entry.message)); break;
			case "custom_message": this.message({ ...entry, role: "custom" }); break;
			case "custom": {
				if (entry.customType !== "slate-transcript-tool") break;
				const { toolCallId, toolName } = object(entry.data);
				if (typeof toolCallId !== "string" || typeof toolName !== "string") break;
				this.sources.set(toolCallId, toolName);
				const part = this.calls.get(toolCallId);
				if (part && part.name === toolName) {
					part.own = true;
					part.row.tool = factories.has(toolName);
					part.row.refresh();
				}
				break;
			}
			case "model_change":
				this.model = [entry.provider, entry.modelId].map(value => transcriptText(string(value), true)).join("/");
				this.plain(`Model: ${this.model}`);
				break;
			case "thinking_level_change":
				this.effort = transcriptText(string(entry.thinkingLevel), true);
				this.plain(`Effort: ${this.effort || "unknown"}`);
				break;
			case "compaction":
			case "branch_summary": {
				const summary = string(entry.summary);
				const label = entry.type === "compaction" ? "Compaction summary" : "Branch summary";
				this.add(({ width, expanded }) => {
					if (summary.length > 8_000) return wrap(`${label}\n${summary}\n[Large part shown as plain text]`, width);
					const timestamp = Date.parse(string(entry.timestamp)) || 0;
					const pad = this.settings.getOutputPad();
					const component = entry.type === "compaction"
						? new CompactionSummaryMessageComponent({ role: "compactionSummary", summary, tokensBefore: Number(entry.tokensBefore) || 0, timestamp }, this.markdown(), pad)
						: new BranchSummaryMessageComponent({ role: "branchSummary", summary, fromId: string(entry.fromId), timestamp }, this.markdown(), pad);
					component.setExpanded(expanded);
					return component.render(width);
				});
				break;
			}
		}
	}
}
