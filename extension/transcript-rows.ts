import {
	AssistantMessageComponent, UserMessageComponent, CustomMessageComponent,
	CompactionSummaryMessageComponent, BranchSummaryMessageComponent, ToolExecutionComponent,
	createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition,
	createBashToolDefinition, createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition,
	createPowerShellToolDefinition, createCodemodeExtension,
	getMarkdownTheme, type ExtensionAPI, type SettingsManager, type Theme, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth, wrapTextWithAnsi, type TUI } from "@earendil-works/pi-tui";
import { protectDisplay } from "./render.ts";
import type { TranscriptEntry } from "./transcript-file.ts";

// Keep the text of a control string if it has no terminator.
function withoutSequences(text: string): string {
	const pieces: string[] = [];
	let start = 0;
	for (let i = 0; i < text.length;) {
		const code = text.charCodeAt(i);
		const esc = code === 0x1b;
		if (!esc && (code < 0x90 || code > 0x9f)) { i++; continue; }
		const next = text.charAt(i + 1);
		const osc = code === 0x9d || (esc && next === "]");
		const controlString = osc || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f ||
			(esc && (next === "P" || next === "X" || next === "^" || next === "_"));
		const csi = code === 0x9b || (esc && next === "[");
		if (!esc && !controlString && !csi) { i++; continue; }
		pieces.push(text.slice(start, i));
		const begin = i + (esc && (controlString || csi) ? 2 : 1);
		let j = begin;
		let end = begin;
		if (controlString) {
			for (; j < text.length; j++) {
				const ch = text.charCodeAt(j);
				if (ch === 0x9c || (osc && ch === 7)) { end = j + 1; break; }
				if (ch === 0x1b) {
					if (text.charAt(j + 1) === "\\") end = j + 2;
					break;
				}
				if (ch === 0x90 || ch === 0x98 || ch === 0x9b || ch === 0x9d || ch === 0x9e || ch === 0x9f) break;
			}
		} else {
			if (csi) while (text.charCodeAt(j) >= 0x30 && text.charCodeAt(j) <= 0x3f) j++;
			while (text.charCodeAt(j) >= 0x20 && text.charCodeAt(j) <= 0x2f) j++;
			const ch = text.charCodeAt(j);
			if (ch >= (csi ? 0x40 : 0x30) && ch <= 0x7e) end = j + 1;
		}
		start = end;
		i = Math.max(j, end);
	}
	return pieces.length ? pieces.join("") + text.slice(start) : text;
}

export const transcriptText = (text: string, oneLine = false): string => protectDisplay(withoutSequences(text), oneLine);
export const wrapTranscript = (text: string, width: number) => text.split("\n").flatMap(line => wrapTextWithAnsi(line.replaceAll("\t", "   "), width));
const wrap = wrapTranscript;
const object = (data: unknown): TranscriptEntry => data && typeof data === "object" && !Array.isArray(data) ? data as TranscriptEntry : {};
const string = (data: unknown) => typeof data === "string" ? data : "";
const array = (data: unknown): TranscriptEntry[] => Array.isArray(data) ? data.map(object) : [];
const messageBlocks = (data: unknown): TranscriptEntry[] => array(data).map(block => block.type === "image" ? imageNote : block);

const imageNote = { type: "text", text: "[Image not shown]" };

function clean(data: unknown, unsafe: { key: boolean }, details = false): unknown {
	if (typeof data === "string") return transcriptText(data);
	if (!data || typeof data !== "object") return data;
	if (Array.isArray(data)) return data.map(value => clean(value, unsafe, details));
	const item = object(data);
	if (details && item.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string") return imageNote;
	return Object.fromEntries(Object.entries(item).map(([key, value]) => {
		if (transcriptText(key) !== key) unsafe.key = true;
		return [key, clean(value, unsafe, details)];
	}));
}

function recordedValue(data: unknown): string {
	if (typeof data === "string") {
		return JSON.stringify(data).replace(/\\(?:[\\"nt]|u[0-9a-f]{4})/gu, token =>
			token === "\\n" ? "\n" : token === "\\t" ? "\t" : token);
	}
	if (Array.isArray(data)) return `[${data.map(recordedValue).join(",")}]`;
	if (data && typeof data === "object") return `{${Object.entries(data).map(([key, value], index) => {
		const visible = transcriptText(key);
		const name = JSON.stringify(visible);
		return `${visible !== key ? `Property ${index + 1} ` : ""}${name}:${recordedValue(value)}`;
	}).join(",")}}`;
	return JSON.stringify(data) ?? "";
}

const largeNote = "[Large part shown as plain text]";
function expensiveMarkdown(text: string): boolean {
	if (text.length > 8_000) return true;
	let marks = 0;
	for (const char of text) if (char === "*" || char === "_") marks++;
	return marks * text.length > 4_000_000;
}

function toolSize(data: unknown, lineLimit: number): number {
	if (typeof data === "string") {
		let start = 0;
		for (let i = 0; i < data.length; i++) {
			if (data[i] === "\n") start = i + 1;
			else if (i - start >= lineLimit) return Infinity;
		}
		return data.length;
	}
	if (Array.isArray(data)) return data.reduce<number>((sum, item) => sum + 1 + toolSize(item, lineLimit), 0);
	if (data && typeof data === "object") return Object.values(data).reduce<number>((sum, item) => sum + 1 + toolSize(item, lineLimit), 0);
	return 1;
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

function codemodeDefinition(): ToolDefinition {
	let tool: ToolDefinition | undefined;
	createCodemodeExtension({ mode: "on", models: false })({
		registerTool(definition: ToolDefinition) { tool = definition; },
		on() {},
	} as unknown as ExtensionAPI);
	if (!tool) throw new Error("Pi did not register the codemode tool");
	return tool;
}

type DisplayTool = NonNullable<ConstructorParameters<typeof ToolExecutionComponent>[4]>;
const factories = new Map<string, (cwd: string) => DisplayTool>(Object.entries({
	read: createReadToolDefinition, write: createWriteToolDefinition, edit: createEditToolDefinition,
	bash: createBashToolDefinition, powershell: createPowerShellToolDefinition,
	find: createFindToolDefinition, grep: createGrepToolDefinition, ls: createLsToolDefinition,
	codemode: codemodeDefinition,
}));

export function isTranscriptPiTool(name: string, source: string | undefined, codemodePath: string | undefined): boolean {
	return factories.has(name) && (name === "codemode" ? codemodePath !== undefined && source === codemodePath : source === `builtin:${name}`);
}

interface Draw {
	width: number;
	thinking: boolean;
	expanded: boolean;
	version: number;
}

type RowLines = readonly string[] | { lines: readonly string[] };
const piLines = (lines: readonly string[]): RowLines => ({ lines });
const blankPiLine = /^(?:\x1b\[[0-9;:]*m| )*$/u;

export class TranscriptRow {
	prev?: TranscriptRow;
	next?: TranscriptRow;
	tool = false;
	separator = false;
	expanded?: boolean;
	private cache?: { width: number; version: number; lines: string[]; leading: number; trailing: number };
	private draw: (style: Draw) => RowLines;
	constructor(draw: (style: Draw) => RowLines) { this.draw = draw; }
	refresh(): void { this.cache = undefined; }
	lines(style: Draw): string[] {
		const { lines, leading, trailing } = this.cachedLines(style);
		const afterSeparator = this.prev?.separator && this.prev.cachedLines(style).lines.at(-1) === "";
		const start = afterSeparator ? this.separator ? 1 : leading : 0;
		const end = this.next?.separator ? trailing : 0;
		return start || end ? lines.slice(start, lines.length - end) : lines;
	}
	private cachedLines(style: Draw): NonNullable<TranscriptRow["cache"]> {
		if (this.cache?.width === style.width && this.cache.version === style.version) return this.cache;
		let lines: string[], leading = 0, trailing = 0;
		try {
			const draw = this.draw({ ...style, expanded: this.expanded ?? style.expanded });
			const pi = "lines" in draw;
			lines = (pi ? draw.lines : draw).map(line => line.replace(/^(?:\x1b\]133;[^\x07\x1b]*(?:\x07|\x1b\\))+/u, ""));
			if (pi) {
				while (leading < lines.length && blankPiLine.test(lines[leading]!)) leading++;
				while (trailing < lines.length - leading && blankPiLine.test(lines[lines.length - trailing - 1]!)) trailing++;
			}
		} catch { lines = wrap("[This transcript part could not be drawn]", style.width); }
		return this.cache = { width: style.width, version: style.version, lines, leading, trailing };
	}
}

interface ToolPart {
	name: string;
	input: unknown;
	result?: TranscriptEntry;
	unsafeInput: boolean;
	unsafeDetails?: boolean;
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
	private taskPrefixLength?: number;

	constructor(ui: TUI, theme: Theme, cwd: string, settings: TranscriptRows["settings"], task?: string, taskPrefixLength?: number) {
		this.ui = ui;
		this.theme = theme;
		this.cwd = cwd;
		this.settings = settings;
		this.task = task;
		this.taskPrefixLength = taskPrefixLength;
	}

	private add(draw: (style: Draw) => RowLines): TranscriptRow {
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

	taskLines(width: number, task: string): RowLines {
		const text = transcriptText(task);
		return expensiveMarkdown(text) ? wrap(`${text}\n${largeNote}`, width) :
			piLines(new UserMessageComponent(text, this.markdown(), this.settings.getOutputPad()).render(width));
	}

	private plain(text: string): void { this.add(({ width }) => wrap(text, width)); }

	private tool(part: ToolPart, id: string, { width, expanded }: Draw): RowLines {
		const { name, input, result, own } = part;
		const reply = contents(result?.content);
		if (name === "slate_step" && own && !part.unsafeInput && !part.unsafeDetails) {
			const label = string(object(input).label) || recordedValue(input) || "No report text";
			const fixed = own && result?.isError === false && reply === "Step received." &&
				array(result.content).length === 1 && array(result.content)[0]?.type === "text";
			return [...stepLines(label, width, text => this.theme.fg("accent", text)),
				...(result && !fixed ? wrap(`Reply: ${reply}`, width) : [])];
		}
		const definition = own ? factories.get(name) : undefined;
		const details = object(result?.details);
		const { content: _duplicate, ...truncation } = object(details.truncation);
		const sizedDetails = details.truncation ? { ...details, truncation } : result?.details;
		const large = definition && toolSize([input, reply, sizedDetails], 8_000) > 128_000;
		if (!definition || !result || large || part.unsafeInput || part.unsafeDetails ||
			(name === "edit" && (result.isError || typeof details.diff !== "string" || !details.diff))) {
			const extra = result?.details === undefined ? "" : `\n${recordedValue(result.details)}`;
			const text = `${transcriptText(name, true)} ${recordedValue(input)}${result ? `\nResult: ${reply}${extra}` : ""}`;
			const note = large ? wrap(largeNote, width) : [];
			const lines = wrap(text, width);
			return !expanded && lines.length > 5 ? [...lines.slice(0, 5), ...note, ...wrap("More output. Press o to show it.", width)] : [...lines, ...note];
		}
		const tool = definition(this.cwd);
		// Keep arguments incomplete so Pi never starts a live edit preview.
		const component = new ToolExecutionComponent(name, id, input, { showImages: false, outputPad: this.settings.getOutputPad() },
			tool, this.ui, this.cwd);
		component.setExpanded(expanded);
		component.updateResult({ content: array(result.content).map(block => ({ type: "text", text: string(block.text) })),
			details: result.details, isError: result.isError === true,
			durationMs: typeof result.durationMs === "number" ? result.durationMs : undefined }, false);
		const lines = component.render(width);
		if (!expanded && name === "read" && !result.isError && reply) {
			return piLines([...lines, ...wrap(this.theme.fg("muted", "More output. Press o to show it."), width)]);
		}
		return piLines(lines);
	}

	private setToolRow(part: ToolPart): void {
		part.row.separator = part.name === "slate_step" && part.own && !part.unsafeInput && !part.unsafeDetails;
		part.row.tool = !part.row.separator;
	}

	private message(msg: TranscriptEntry): void {
		const role = msg.role;
		if (role === "system") return;
		const unsafe = { key: false };
		const content = messageBlocks(msg.content).map(block => role === "assistant" && block.type === "toolCall" ? block : object(clean(block, unsafe)));
		const text = typeof msg.content === "string" ? transcriptText(msg.content) : contents(content);
		if (role === "toolResult") {
			const id = string(msg.toolCallId);
			const call = this.calls.get(id);
			if (call) {
				call.result = { content, isError: msg.isError, durationMs: msg.durationMs, details: clean(msg.details, unsafe, true) };
				call.unsafeDetails = unsafe.key;
				this.setToolRow(call);
				call.row.refresh();
			} else this.plain(`Result for ${transcriptText(string(msg.toolName), true)}: ${text}`);
			return;
		}
		if (role === "assistant") {
			if (msg.provider && msg.model) this.model = `${transcriptText(string(msg.provider), true)}/${transcriptText(string(msg.model), true)}`;
			const blocks = content.filter(block => block.type === "text" || block.type === "thinking");
			if (blocks.length || msg.errorMessage || ["length", "error", "aborted"].includes(string(msg.stopReason))) this.add(({ width, thinking }) => {
				const visible = blocks.filter(block => thinking || block.type !== "thinking");
				const raw = visible.map(block => string(block.text ?? block.thinking)).join("\n");
				if (expensiveMarkdown(raw)) return wrap(`${raw}\n${largeNote}`, width);
				return piLines(new AssistantMessageComponent({ ...msg, errorMessage: typeof msg.errorMessage === "string" ? transcriptText(msg.errorMessage) : undefined, content: blocks } as unknown as ConstructorParameters<typeof AssistantMessageComponent>[0],
					!thinking, this.markdown(), undefined, this.settings.getOutputPad()).render(width));
			});
			for (const block of content) if (block.type === "toolCall") {
				const id = string(block.id), name = string(block.name);
				if (!id || !name) { this.damaged = true; continue; }
				const draw = (style: Draw) => this.tool(part, id, style);
				const inputState = { key: false };
				const input = clean(block.arguments, inputState);
				const part: ToolPart = { name, input, unsafeInput: inputState.key, own: this.sources.get(id) === name, row: this.add(draw) };
				this.setToolRow(part);
				this.calls.set(id, part);
			}
			return;
		}
		if (role === "user") {
			let taskText = text;
			const task = this.task === undefined ? undefined : transcriptText(this.task);
			const heading = "\n## Action\n\n";
			const wrapped = text.startsWith("## Context from prior episodes (loaded by Slate)\n");
			const raw = typeof msg.content === "string" ? msg.content :
				messageBlocks(msg.content).map(block => string(block.text)).join("\n");
			const prefix = this.taskPrefixLength;
			if (!this.taskSeen && wrapped && prefix && prefix < raw.length && raw.slice(prefix - heading.length, prefix) === heading) {
				this.plain(transcriptText(raw.slice(0, prefix - heading.length)).trimEnd());
				taskText = transcriptText(raw.slice(prefix));
				this.taskSeen = true;
			} else if (!this.taskSeen && task !== undefined && wrapped && text.endsWith(heading + task)) {
				this.plain(text.slice(0, -heading.length - task.length).trimEnd());
				taskText = task;
			}
			if (taskText === task) this.taskSeen = true;
			this.add(({ width }) => expensiveMarkdown(taskText) ? wrap(`${taskText}\n${largeNote}`, width) :
				piLines(new UserMessageComponent(taskText, this.markdown(), this.settings.getOutputPad()).render(width)));
			return;
		}
		if (role === "custom") {
			const label = transcriptText(string(msg.customType), true);
			this.add(({ width }) => expensiveMarkdown(text) ? wrap(`${label}\n${text}\n${largeNote}`, width) :
				piLines(new CustomMessageComponent({ role: "custom", customType: label, content: text, display: true, timestamp: Number(msg.timestamp) || 0 },
					undefined, this.markdown(), this.settings.getOutputPad()).render(width)));
			return;
		}
		if (text) this.plain(`${transcriptText(string(role), true) || "Message"}: ${text}`);
		else this.damaged = true;
	}

	append(raw: TranscriptEntry): boolean {
		const previous = this.last;
		try { this.appendEntry(raw); }
		catch { this.damaged = true; }
		return previous !== this.last || object(raw.message).role === "toolResult";
	}

	private appendEntry(entry: TranscriptEntry): void {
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
					this.setToolRow(part);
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
				const summary = transcriptText(string(entry.summary));
				const label = entry.type === "compaction" ? "Compaction summary" : "Branch summary";
				this.add(({ width, expanded }) => {
					if (expensiveMarkdown(summary)) return wrap(`${label}\n${summary}\n${largeNote}`, width);
					const timestamp = Date.parse(string(entry.timestamp)) || 0;
					const pad = this.settings.getOutputPad();
					const component = entry.type === "compaction"
						? new CompactionSummaryMessageComponent({ role: "compactionSummary", summary, tokensBefore: Number(entry.tokensBefore) || 0, timestamp }, this.markdown(), pad)
						: new BranchSummaryMessageComponent({ role: "branchSummary", summary, fromId: string(entry.fromId), timestamp }, this.markdown(), pad);
					component.setExpanded(expanded);
					return piLines(component.render(width));
				});
				break;
			}
		}
	}
}
