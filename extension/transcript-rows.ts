import { isAbsolute } from "node:path";
import {
	AssistantMessageComponent, UserMessageComponent, CustomMessageComponent,
	CompactionSummaryMessageComponent, BranchSummaryMessageComponent, ToolExecutionComponent,
	createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition,
	createBashToolDefinition, createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition,
	createPowerShellToolDefinition, createCodemodeExtension,
	getLanguageFromPath, getMarkdownTheme, type ExtensionAPI, type SettingsManager, type Theme, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { visibleWidth, wrapTextWithAnsi, type TUI } from "@earendil-works/pi-tui";
import { descriptionParagraph, longDescriptionText, withoutSequences, protectDisplay } from "./render.ts";
import type { TranscriptEntry } from "./transcript-file.ts";
import { SCRIPT_TRANSCRIPT_TYPE } from "./worker-scripts.ts";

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
// This limit bounds the estimated work of drawing one part.
const workLimit = 250_000_000;

function highlightWork(code: string): number {
	let work = code.length * 1_200;
	for (const match of code.matchAll(/"[^"\n]*"|'[^'\n]*'|`[^`\n]*`|(?<run>[\w \t\\.]+)/gu)) {
		work += 2 * (match.groups?.run?.length ?? 0) ** 2;
		if (work > workLimit) break;
	}
	return work;
}

// Pi can scan the rest of a paragraph for each unpaired emphasis mark.
function paragraphWork(text: string): number {
	const open = { "*": 0, _: 0, escape: 0, word: 0 };
	let work = 0, from = 0;
	const pending = (index: number) => 2.7 * (index - from) * (open["*"] + open._ + open.escape + open.word);
	for (const { 0: mark, index } of text.matchAll(/`[^`]*`|\\.|\s+|\*+|_+/gu)) {
		work += pending(index);
		from = index;
		const kind = mark[0]!;
		if (kind === "\\") open.escape++;
		else if (/\s/u.test(kind)) open.word = 0;
		else if (kind === "*" || kind === "_") {
			work += 120 * (open["*"] + open._);
			const before = text[index - 1] ?? " ", after = text[index + mark.length] ?? " ";
			const inWord = kind === "_" && /[\p{L}\p{N}]/u.test(before) && /[\p{L}\p{N}]/u.test(after);
			const size = Math.min(mark.length, 3);
			if (inWord) open.word++;
			else if (/\S/u.test(before) && open[kind]) open[kind] = Math.max(0, open[kind] - size);
			else if (/\S/u.test(after)) open[kind] += size;
		}
	}
	return work + pending(text.length);
}

function markdownWork(text: string): number {
	let work = text.length * 600;
	if (work > workLimit) return work;
	const prose: string[] = [];
	let fence = "", highlight = false;
	let code: string[] = [];
	for (const line of text.split("\n")) {
		const marker = /^[ \t>]*(`{3,}|~{3,})(.*)$/u.exec(line);
		if (fence) {
			if (marker && marker[1]!.startsWith(fence) && !marker[2]!.trim()) {
				if (highlight) work += highlightWork(code.join("\n"));
				fence = "";
				code = [];
			} else if (highlight) code.push(line);
		} else if (marker && !/[`~]/u.test(marker[2]!)) {
			fence = marker[1]!;
			highlight = !!marker[2]!.trim();
			prose.push("");
		} else {
			const nested = /^(?: {0,3}>){11}|^ {0,3}(?:[-+*][ \t]+){11}/u.test(line);
			const rule = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,})$/u.test(line);
			if (nested && !rule) return Infinity;
			prose.push(line);
		}
	}
	if (fence && highlight) work += highlightWork(code.join("\n"));
	for (const paragraph of prose.join("\n").split(/\n[ \t>]*(?:\n|(?=[-+*][ \t]|\d+[.)][ \t]|[|#]))/u)) {
		work += paragraphWork(paragraph);
		if (work > workLimit) break;
	}
	return work;
}

const words = (line: string): string[] => line.match(/[\w\u00ad\u00c0-\u02ff\u1e00-\u1eff]+|[^\s\w\u00ad\u00c0-\u02ff\u1e00-\u1eff]/gu) ?? [];

// Count steps of the word comparison without storing its edit history.
function comparisonWork(before: string[], after: string[], limit: number): number {
	const reach = new Int32Array(before.length + after.length + 3);
	const zero = after.length + 1;
	let work = 0, low = -Infinity, high = Infinity;
	for (let edits = 0; work <= limit; edits++) {
		let diagonal = Math.max(low, -edits);
		if ((diagonal + edits) % 2) diagonal++;
		for (; diagonal <= Math.min(high, edits) && work <= limit; diagonal += 2) {
			const added = reach[zero + diagonal + 1]!, removed = reach[zero + diagonal - 1]! + 1;
			let position = diagonal === -edits || (diagonal !== edits && removed <= added) ? added : removed;
			work += 50;
			while (work <= limit && position < before.length && position - diagonal < after.length && before[position] === after[position - diagonal]) {
				position++;
				work += 40;
			}
			reach[zero + diagonal] = position;
			const oldEnd = position >= before.length, newEnd = position - diagonal >= after.length;
			if (oldEnd && newEnd) return work;
			if (oldEnd) high = Math.min(high, diagonal - 1);
			if (newEnd) low = Math.max(low, diagonal + 1);
		}
	}
	return work;
}

// Pi compares words only if one removed line is next to one added line.
function editWork(diff: string): number {
	const lines = diff.split("\n");
	let work = 0;
	for (let i = 0; i < lines.length && work <= workLimit; i++) {
		if (lines[i]![0] !== "-" || lines[i - 1]?.[0] === "-" || lines[i + 1]?.[0] !== "+" || lines[i + 2]?.[0] === "+") continue;
		work += comparisonWork(words(lines[i]!), words(lines[i + 1]!), workLimit - work);
	}
	return work;
}

function toolWork(name: string, input: TranscriptEntry, reply: string, diff: string, expanded: boolean): number {
	if (name === "edit") return editWork(diff);
	if (name === "codemode") return highlightWork(string(input.code));
	if (!getLanguageFromPath(string(input.path ?? input.file_path))) return 0;
	return highlightWork(name === "write" ? string(input.content) : name === "read" && expanded ? reply : "");
}

type DisplayTool = ToolDefinition<any, any, any>;

function displayInput(tool: DisplayTool, input: unknown): TranscriptEntry | undefined {
	if (object(input) !== input) return;
	const args = { ...object(input) };
	const required = object(tool.parameters).required as string[] | undefined;
	for (const key of Object.keys(args)) {
		if (args[key] === null && !required?.includes(key)) delete args[key];
	}
	if (args.file_path !== undefined && args.file_path !== args.path) return;
	if (["read", "ls", "find", "grep"].includes(tool.name)) {
		for (const key of ["offset", "limit"]) {
			const value = args[key];
			if (value !== undefined && (!Number.isSafeInteger(value) || Number(value) < 1)) return;
		}
	}
	try {
		const prepared = tool.prepareArguments ? tool.prepareArguments(structuredClone(args)) : args;
		return Check(tool.parameters, prepared) ? args : undefined;
	} catch {
		return undefined;
	}
}

const fileLink = /\x1b\]8;;[^\x07\x1b]*(?:\x07|\x1b\\)/gu;

function contents(data: unknown): string {
	return typeof data === "string" ? data : array(data).map(block => string(block.text)).join("\n");
}

const noDetails = (data: unknown) => data === undefined || (object(data) === data && Object.keys(object(data)).length === 0);

const resultLabel = (result: TranscriptEntry) => result.isError === true ? "Error" : "Result";

function resultText(result: TranscriptEntry, reply: string): string {
	const details = noDetails(result.details) ? "" : `\n${recordedValue(result.details)}`;
	const time = typeof result.durationMs === "number" ? `\nTook ${(result.durationMs / 1000).toFixed(1)}s` : "";
	return reply + details + time;
}

export function stepLines(label: string, width: number, accent: (text: string) => string): string[] {
	const text = transcriptText(label, true);
	const pad = width >= 6 ? 4 : 0;
	const lines = wrap(text, Math.max(1, width - pad)).map(line => {
		const start = pad ? `── ${line} ` : line;
		return accent(start + "─".repeat(Math.max(0, width - visibleWidth(start))));
	});
	return lines;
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
	trailing?: number;
}

const blankLine = /^(?:\x1b\[[0-9;:]*m| )*$/u;
// Pi emits a background code even for the terminal default (49).
const backgroundStart = /^\x1b\[(?:4[0-9]|10[0-7]|48[;:][0-9;:]*)m/u;
const outerBlank = (line: string) => !backgroundStart.test(line) && blankLine.test(line);

export class TranscriptRow {
	prev?: TranscriptRow;
	next?: TranscriptRow;
	tool = false;
	expanded?: boolean;
	private cache?: { width: number; version: number; lines: string[]; separated: string[]; textEnd: number };
	private draw: (style: Draw) => readonly string[];
	constructor(draw: (style: Draw) => readonly string[]) { this.draw = draw; }
	refresh(): void { this.cache = undefined; }
	hide(): void {
		this.draw = () => [];
		this.refresh();
	}
	lines(style: Draw): string[] {
		const { lines, separated } = this.content(style);
		if (!lines.length) return lines;
		// The separator follows the row so its content keeps the same line indexes.
		let next = this.next;
		while (next && !next.content(style).lines.length) next = next.next;
		return next ? separated : lines;
	}
	content(style: Draw): NonNullable<TranscriptRow["cache"]> {
		if (this.cache?.width === style.width && this.cache.version === style.version) return this.cache;
		let lines: string[];
		const draw: Draw = { ...style, expanded: this.expanded ?? style.expanded };
		try {
			lines = this.draw(draw)
				.map(line => line.replace(/^(?:\x1b\]133;[^\x07\x1b]*(?:\x07|\x1b\\))+/u, ""));
		} catch { lines = wrap("[This transcript part could not be drawn]", style.width); }
		let start = 0, end = lines.length;
		while (start < end && outerBlank(lines[start]!)) start++;
		while (end > start && outerBlank(lines[end - 1]!)) end--;
		let textEnd = Math.min(end, lines.length - (draw.trailing ?? 0));
		while (textEnd > start && blankLine.test(lines[textEnd - 1]!)) textEnd--;
		lines = lines.slice(start, end);
		return this.cache = { width: style.width, version: style.version, lines, separated: [...lines, ""], textEnd: Math.max(0, textEnd - start) };
	}
}

function cleanResult(msg: TranscriptEntry, unsafe: { key: boolean }): TranscriptEntry {
	const content = typeof msg.content === "string" ? [{ type: "text", text: transcriptText(msg.content) }] :
		messageBlocks(msg.content).map(block => object(clean(block, unsafe)));
	return { content, isError: msg.isError, durationMs: msg.durationMs, details: clean(msg.details, unsafe, true) };
}

interface ToolPart {
	name: string;
	input: unknown;
	recordedInput: unknown;
	result?: TranscriptEntry;
	unsafeInput: boolean;
	unsafeDetails?: boolean;
	fixedStepReply?: boolean;
	background?: true;
	repeatedId: boolean;
	own: boolean;
	row: TranscriptRow;
}

export class TranscriptRows {
	first?: TranscriptRow;
	last?: TranscriptRow;
	model = "";
	effort = "";
	taskRow?: TranscriptRow;
	damaged = false;
	private hasMessage = false;
	private choices: Partial<Record<"model_change" | "thinking_level_change", TranscriptRow>> = {};
	private calls = new Map<string, ToolPart>();
	private unanswered = new Set<ToolPart>();
	private background = new Map<number, { id: string; part: ToolPart }>();
	get backgroundCount(): number { return this.background.size; }
	private settled = false;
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

	private add(draw: (style: Draw) => readonly string[]): TranscriptRow {
		const row = new TranscriptRow(draw);
		row.prev = this.last;
		if (this.last) this.last.next = row;
		else this.first = row;
		this.last = row;
		return row;
	}

	setSettled(settled: boolean): void {
		if (this.settled === settled) return;
		this.settled = settled;
		for (const part of this.unanswered) if (!this.isStep(part)) part.row.refresh();
	}

	private markdown() {
		return {
			...getMarkdownTheme(), codeBlockIndent: this.settings.getCodeBlockIndent(),
			showLinkUrls: this.settings.getShowLinkUrls(),
			resolveLink: (href: string) => /^(https?|mailto):/iu.test(href) ? href : undefined,
		};
	}

	taskLines(width: number, task: string): readonly string[] {
		return this.userLines(width, transcriptText(task));
	}

	private userLines(width: number, text: string): readonly string[] {
		return markdownWork(text) > workLimit ? wrap(`${text}\n${largeNote}`, width) :
			new UserMessageComponent(text, this.markdown(), this.settings.getOutputPad()).render(width);
	}

	private plain(text: string): void { this.add(({ width }) => wrap(text, width)); }

	private hint(width: number): string[] {
		return wrap(this.theme.fg("muted", "More output. Press o to show it."), width);
	}

	private outputPad(width: number): number {
		return Math.min(this.settings.getOutputPad(), Math.floor((width - 1) / 2));
	}

	private paint(lines: string[], width: number, result?: TranscriptEntry): string[] {
		const color = result ? result.isError === true ? "toolErrorBg" : "toolSuccessBg" :
			this.settled ? "toolErrorBg" : "toolPendingBg";
		return lines.map(line => {
			// Pi resets text styles around truncation marks. Keep the row background.
			const text = line.replace(backgroundStart, "").replace(/\x1b\[49m$/u, "")
				.replace(/(?:\x1b\[|\x9b)0*(?:;0*)*m/gu, "\x1b[22;23;24;25;27;28;29;39;54;55;59m");
			return this.theme.bg(color, text + " ".repeat(Math.max(0, width - visibleWidth(text))));
		});
	}

	private plainTool(heading: string, reply: string, style: Draw, result?: TranscriptEntry, large = false): string[] {
		const { width, expanded } = style;
		const pad = this.outputPad(width);
		const input = heading ? wrap(heading, width - pad * 2) : [];
		const output = reply ? wrap(reply, width - pad * 2) : [];
		const cut = !expanded && (input.length > 5 || output.length > 5);
		const lines = ["", ...(expanded ? input : input.slice(0, 5)), ...(expanded ? output : output.slice(0, 5))];
		const notes = [...(large ? wrap(largeNote, width - pad * 2) : []), ...(cut ? this.hint(width - pad * 2) : [])];
		style.trailing = notes.length + 1;
		lines.push(...notes, "");
		return this.paint(lines.map(line => " ".repeat(pad) + line), width, result);
	}

	private tool(part: ToolPart, id: string, style: Draw): string[] {
		const { width, expanded } = style;
		const { name, input, result, own } = part;
		const reply = contents(result?.content);
		if (this.isStep(part)) {
			const label = string(object(input).label) || recordedValue(input) || "No report text";
			return [...stepLines(label, width, text => this.theme.fg("accent", text)),
				...descriptionParagraph(expanded ? this.stepDescription(part) : "", width),
				...(result && !part.fixedStepReply ? this.plainTool("", `${result.isError === true ? "Error" : "Reply"}: ${resultText(result, reply)}`, style, result) : [])];
		}
		const missing = !result && this.settled ? "No result recorded" : "";
		const definition = own ? factories.get(name) : undefined;
		const details = object(result?.details);
		const tool = definition && !part.unsafeInput && !part.unsafeDetails &&
			!(name === "edit" && result && result.isError !== true && !string(details.diff)) ? definition(this.cwd) : undefined;
		const display = tool && displayInput(tool, part.recordedInput);
		const args = display && object(clean(display, { key: false }));
		const large = args && toolWork(name, args, reply, string(details.diff), expanded) > workLimit;
		if (!args || large) {
			const heading = this.theme.bold(transcriptText(name, true)) + " " + recordedValue(input);
			return this.plainTool(heading, result ? `${resultLabel(result)}: ${resultText(result, reply)}` : missing, style, result, !!large);
		}
		// Keep arguments incomplete so Pi never starts a live edit preview.
		const pad = this.outputPad(width);
		const component = new ToolExecutionComponent(name, id, args, { showImages: false, outputPad: pad },
			tool, this.ui, this.cwd);
		component.setExpanded(expanded);
		if (result) component.updateResult({ content: array(result.content).map(block => ({ type: "text", text: string(block.text) })),
			details: result.details, isError: result.isError === true,
			durationMs: typeof result.durationMs === "number" ? result.durationMs : undefined }, false);
		const rendered = component.render(width).slice(1); // Pi puts a separator before its tool.
		const lines = isAbsolute(string(args.path)) ? rendered : rendered.map(line => line.replace(fileLink, ""));
		const innerWidth = width - pad * 2;
		const added = missing ? wrap(missing, innerWidth) :
			!expanded && name === "read" && result && !result.isError && reply ? this.hint(innerWidth) : [];
		// Move Pi's final padding below the added text, or supply it if absent.
		if (blankLine.test(lines.at(-1) ?? "")) lines.pop();
		for (const line of added) lines.push(" ".repeat(pad) + line);
		lines.push("");
		return this.paint(lines, width, result);
	}

	private isStep(part: ToolPart): boolean {
		return part.name === "slate_step" && part.own && !part.unsafeInput && !part.unsafeDetails;
	}

	private stepDescription(part: ToolPart): string {
		return longDescriptionText(object(part.input).longDescription);
	}

	private setToolRow(part: ToolPart): void {
		part.row.tool = !this.isStep(part) || !!this.stepDescription(part) || !!part.result && !part.fixedStepReply;
	}

	private message(msg: TranscriptEntry): void {
		const role = msg.role;
		if (role === "system") return;
		const unsafe = { key: false };
		if (role === "toolResult") {
			const call = this.calls.get(string(msg.toolCallId));
			if (call?.background) return;
			const result = cleanResult(msg, unsafe);
			if (call) {
				this.unanswered.delete(call);
				call.result = result;
				call.unsafeDetails = unsafe.key;
				const recorded = array(msg.content);
				call.fixedStepReply = msg.isError === false && noDetails(msg.details) && recorded.length === 1 &&
					recorded[0]?.type === "text" && recorded[0].text === "Step received.";
				this.setToolRow(call);
				call.row.refresh();
			} else {
				const name = transcriptText(string(msg.toolName), true) || "Tool";
				this.add(style => this.plainTool(this.theme.bold(name), `${resultLabel(result)}: ${resultText(result, contents(result.content))}`, style, result)).tool = true;
			}
			return;
		}
		const content = messageBlocks(msg.content).map(block => role === "assistant" && block.type === "toolCall" ? block : object(clean(block, unsafe)));
		const text = typeof msg.content === "string" ? transcriptText(msg.content) : contents(content);
		if (role === "assistant") {
			if (msg.provider && msg.model) this.model = `${transcriptText(string(msg.provider), true)}/${transcriptText(string(msg.model), true)}`;
			const blocks = content.filter(block => block.type === "text" || block.type === "thinking");
			if (blocks.length || msg.errorMessage || ["length", "error", "aborted"].includes(string(msg.stopReason))) this.add(({ width, thinking }) => {
				const draw = (content: TranscriptEntry[]) => new AssistantMessageComponent({ ...msg, errorMessage: typeof msg.errorMessage === "string" ? transcriptText(msg.errorMessage) : undefined, content } as unknown as ConstructorParameters<typeof AssistantMessageComponent>[0],
					!thinking, this.markdown(), undefined, this.settings.getOutputPad()).render(width);
				const visible = blocks.flatMap(block => block.type !== "thinking" ? [string(block.text)] :
					thinking ? [string(block.thinking)] : string(block.thinking).trim() ? ["Thinking..."] : []);
				if (visible.reduce((work, part) => work + markdownWork(part), 0) <= workLimit) return draw(blocks);
				// Without content, Pi draws only the reason why the message ended.
				return [...wrap(`${visible.join("\n")}\n${largeNote}`, width), ...draw([])];
			});
			const seenIds = new Set<string>(), repeatedIds = new Set<string>();
			for (const block of content) if (block.type === "toolCall") {
				const id = string(block.id);
				if (seenIds.has(id)) repeatedIds.add(id);
				seenIds.add(id);
			}
			for (const block of content) if (block.type === "toolCall") {
				const id = string(block.id), name = string(block.name);
				if (!id || !name) { this.damaged = true; continue; }
				const draw = (style: Draw) => this.tool(part, id, style);
				const inputState = { key: false };
				const input = clean(block.arguments, inputState);
				const part: ToolPart = { name, input, recordedInput: block.arguments, unsafeInput: inputState.key,
					repeatedId: repeatedIds.has(id), own: this.sources.get(id) === name, row: this.add(draw) };
				this.setToolRow(part);
				this.calls.set(id, part);
				this.unanswered.add(part);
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
			const hasPrefix = !this.taskRow && prefix && prefix < raw.length &&
				(task === undefined || transcriptText(raw.slice(prefix)) === task);
			if (hasPrefix) {
				const end = raw.slice(0, prefix).endsWith(heading) ? prefix - heading.length : prefix;
				this.plain(transcriptText(raw.slice(0, end)).trimEnd());
				taskText = transcriptText(raw.slice(prefix));
			} else if (!this.taskRow && task !== undefined && wrapped && text.endsWith(heading + task)) {
				this.plain(text.slice(0, -heading.length - task.length).trimEnd());
				taskText = task;
			}
			const row = this.add(({ width }) => this.userLines(width, taskText));
			if (hasPrefix || taskText === task) this.taskRow ??= row;
			return;
		}
		if (role === "custom") {
			if (msg.display === false) return;
			const label = transcriptText(string(msg.customType), true);
			this.add(({ width }) => markdownWork(text) > workLimit ? wrap(`${label}\n${text}\n${largeNote}`, width) :
				new CustomMessageComponent({ role: "custom", customType: label, content: text, display: true, timestamp: Number(msg.timestamp) || 0 },
					undefined, this.markdown(), this.settings.getOutputPad()).render(width));
			return;
		}
		if (text) this.plain(`${transcriptText(string(role), true) || "Message"}: ${text}`);
		else this.damaged = true;
	}

	append(raw: TranscriptEntry): boolean {
		const previous = this.last;
		const role = object(raw.message).role;
		const conversation = raw.type === "message" && (role === "user" || role === "assistant" || role === "toolResult");
		if (conversation) this.hasMessage = true;
		let updated = false;
		try { updated = this.appendEntry(raw) === true; }
		catch { this.damaged = true; }
		const added = previous !== this.last;
		if (conversation || (added && raw.type !== "model_change" && raw.type !== "thinking_level_change")) this.choices = {};
		return added || updated || role === "toolResult";
	}

	private scriptRecord(data: TranscriptEntry): boolean {
		const { phase, number, toolCallId } = data;
		if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1 || typeof toolCallId !== "string") return false;
		if (phase === "start") {
			const part = this.calls.get(toolCallId);
			if (part?.name !== "codemode" || part.repeatedId || part.background || this.background.has(number)) return false;
			part.background = true;
			part.result = undefined;
			part.unsafeDetails = undefined;
			this.unanswered.add(part);
			this.background.set(number, { id: toolCallId, part });
			part.row.refresh();
			return true;
		}
		const pending = this.background.get(number);
		const result = object(data.result);
		if (phase !== "end" || pending?.id !== toolCallId || typeof result.isError !== "boolean" || !Array.isArray(result.content)) return false;
		const unsafe = { key: false };
		const { part } = pending;
		part.result = cleanResult({ ...result, durationMs: data.durationMs }, unsafe);
		part.unsafeDetails = unsafe.key;
		this.background.delete(number);
		this.unanswered.delete(part);
		part.row.refresh();
		return true;
	}

	private appendEntry(entry: TranscriptEntry): boolean | void {
		switch (entry.type) {
			case "message":
				this.message(object(entry.message));
				break;
			case "custom_message":
				this.message({ ...entry, role: "custom" });
				break;
			case "custom": {
				if (entry.customType === SCRIPT_TRANSCRIPT_TYPE) return this.scriptRecord(object(entry.data));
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
			case "thinking_level_change": {
				let text: string;
				if (entry.type === "model_change") {
					this.model = [entry.provider, entry.modelId].map(value => transcriptText(string(value), true)).join("/");
					text = `Model: ${this.model}`;
				} else {
					this.effort = transcriptText(string(entry.thinkingLevel), true);
					text = `Effort: ${this.effort || "unknown"}`;
				}
				if (this.hasMessage) {
					// Keep a row in place if the dialog still points to it.
					this.choices[entry.type]?.hide();
					this.choices[entry.type] = this.add(({ width }) => wrap(text, width));
				}
				break;
			}
			case "compaction":
			case "branch_summary": {
				const summary = transcriptText(string(entry.summary));
				const label = entry.type === "compaction" ? "Compaction summary" : "Branch summary";
				this.add(({ width, expanded }) => {
					const tokensBefore = Number(entry.tokensBefore) || 0;
					if (expanded && markdownWork(summary) > workLimit) {
						const size = entry.type === "compaction" ? ` (compacted from ${tokensBefore.toLocaleString()} tokens)` : "";
						return wrap(`${label}${size}\n${summary}\n${largeNote}`, width);
					}
					const timestamp = Date.parse(string(entry.timestamp)) || 0;
					const pad = this.settings.getOutputPad();
					const component = entry.type === "compaction"
						? new CompactionSummaryMessageComponent({ role: "compactionSummary", summary, tokensBefore, timestamp }, this.markdown(), pad)
						: new BranchSummaryMessageComponent({ role: "branchSummary", summary, fromId: string(entry.fromId), timestamp }, this.markdown(), pad);
					component.setExpanded(expanded);
					return component.render(width);
				});
				break;
			}
		}
	}
}
