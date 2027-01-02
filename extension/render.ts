/** Terminal rows for orchestration tools. Display protection leaves tool evidence intact. */

import { Text, sliceByColumn, stripTerminalSequences, truncateToWidth, visibleWidth, type TuiMouseEvent, type Component } from "@earendil-works/pi-tui";
import { actionLimitLabel, displayLabel, isThreadType, MAX_LONG_DESCRIPTION_CHARACTERS, MAX_STEP_CHARACTERS, renderThreadId, threadDescription, validActionTimeLimit } from "./state.ts";
import { RECORD_WRITE_REASONS } from "./record-admission.ts";
import { workerFailureRowReason } from "./worker-failure-report.ts";
import { RESEARCH_LOG_NAME, STATUS_NAME, trackIdentifier, trackLogName } from "./record-names.ts";

type ThemeLike = {
	fg: (color: "error" | "toolTitle" | "warning" | "success" | "toolOutput" | "muted" | "mdLink", text: string) => string;
	bold: (text: string) => string;
};
type DisplayContext = {
	expanded?: boolean;
	isPartial?: boolean;
	isError?: boolean;
	argsComplete?: boolean;
	executionStarted?: boolean;
	args?: unknown;
	state?: object;
	keyHint?: (key: "app.tools.expand", description: string) => string;
};
type DisplayOptions = { expanded: boolean; isPartial?: boolean; threadDevMode?: boolean };

export const CANCELLED_REASON = "Stopped by the user or by the end of the session.";
export type RowStatus = "waiting" | "running" | "successful" | "failed" | "cancelled";

// These helpers and presentation fields are internal display metadata, not a supported consumer contract.
export interface DisplayDetails {
	[key: string]: unknown;
	displayStatus?: RowStatus;
	displayStatusReason?: string;
	done?: boolean;
	status?: "ok" | "failed";
	lines?: string[];
	warnings?: readonly string[];
	displayActivity?: string;
	displayStep?: string;
	displayLongStep?: string;
	displayFailure?: string;
	displayFailureReason?: string;
	displayWarning?: boolean;
	displayWarningSummary?: string;
	displayWaitingWarning?: string;
	displayPreview?: string;
	displayAnswer?: string;
	displayReason?: string;
	displayAdditionalError?: string;
	displaySelectedModel?: string;
	displaySelectedEffort?: string;
	displayTotalCost?: string;
	displayContextTokens?: number;
	displayStartedAt?: number;
	displayLastStepAt?: number;
	displayFinalTimeMs?: number;
	displaySummary?: string;
	count?: number;
	failedCount?: number;
}

function validDetails(value: unknown): boolean {
	if (value === undefined || value === null) return true;
	if (typeof value !== "object" || Array.isArray(value)) return false;
	const d = object(value);
	return ["done", "displayWarning"].every((key) => d[key] === undefined || typeof d[key] === "boolean")
		&& ["threadName", "displayActivity", "displayFailure", "displayFailureReason", "displayWarningSummary"].every((key) => d[key] === undefined || typeof d[key] === "string")
		&& (d.status === undefined || d.status === "ok" || d.status === "failed")
		&& (d.lines === undefined || Array.isArray(d.lines))
		&& (d.warnings === undefined || (Array.isArray(d.warnings) && d.warnings.every((item) => typeof item === "string")))
		&& ["count", "failedCount"].every((key) => d[key] === undefined || (typeof d[key] === "number" && Number.isSafeInteger(d[key]) && d[key] >= 0));
}

// Keep the text of a control string if it has no terminator.
export function withoutSequences(text: string): string {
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
		let end = i + 1;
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

/** Remove control characters individually so removal cannot assemble an escape. */
export function protectDisplay(value: string, oneLine = false): string {
	const wellFormed = replaceUnpairedSurrogates(value);
	const input = oneLine ? wellFormed.replace(/[\r\n\t\u2028\u2029]/g, " ") : wellFormed;
	const clean = input.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufff9-\ufffb]/g, "");
	return oneLine ? clean.replace(/[\n\t\u2028\u2029]/g, " ") : clean;
}

function replaceUnpairedSurrogates(value: string): string {
	return value.replace(/[\ud800-\udfff]/gu, "\ufffd");
}

function object(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown> : {};
}
function short(value: unknown, limit = 160): string {
	return typeof value === "string" ? replaceUnpairedSurrogates(protectDisplay(value, true).slice(0, limit)) : "";
}
function strings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((line): line is string => typeof line === "string") : [];
}
function contentText(value: unknown): string {
	const content = object(value).content;
	return Array.isArray(content) ? content.map((part) => {
		const item = object(part);
		return item.type === "text" && typeof item.text === "string" ? item.text : "";
	}).join("\n") : "";
}
const DISPLAY_TAIL_LIMIT = 65_536;
const DISPLAY_LINES = 50;
const MAIN_ARGUMENTS = ["command", "pattern", "query", "path", "file_path", "filePath", "filename", "url", "code", "script"] as const;

function displayTail(value: string, limit = DISPLAY_TAIL_LIMIT): string {
	const start = value.length - limit;
	if (start <= 0) return value;
	return value.slice(/[\udc00-\udfff]/u.test(value[start]!) ? start + 1 : start);
}

type WorkerTextBlock = { type: string; text?: string };

function workerTextTail(content: readonly WorkerTextBlock[] = [], trimEnd = false, limit = DISPLAY_TAIL_LIMIT): string {
	let tail = "";
	let laterBlock = false;
	for (let index = content.length - 1; index >= 0 && tail.length < limit; index--) {
		const part = content[index]!;
		if (part.type !== "text" || typeof part.text !== "string") continue;
		if (laterBlock && (!trimEnd || tail)) tail = "\n" + tail;
		laterBlock = true;
		const value = part.text;
		let end = value.length;
		// Skip trailing space without creating a copy. Keep scanning bounded
		// chunks when cleaning removes characters from the retained end.
		while (trimEnd && !tail && end > 0 && /\s/u.test(value[end - 1]!)) end--;
		while (end > 0 && tail.length < limit) {
			let start = Math.max(0, end - limit);
			if (start > 0 && (/[\udc00-\udfff]/u.test(value[start]!) || (value[start] === "\n" && value[start - 1] === "\r"))) start--;
			const chunk = protectDisplay(value.slice(start, end)
				.replace(/\r\n?|[\v\f\u0085\u2028\u2029]/gu, "\n").replaceAll("\t", "   "));
			tail = displayTail((trimEnd && !tail ? chunk.trimEnd() : chunk) + tail, limit);
			end = start;
		}
	}
	return tail;
}

export function formatThreadTime(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	const minutes = Math.floor(seconds / 60);
	const ss = String(seconds % 60).padStart(2, "0");
	return minutes < 60 ? `${minutes}:${ss}` : `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${ss}`;
}

function fullLine(value: unknown): string {
	return typeof value === "string" ? protectDisplay(value.replace(/[\v\f\u0085]/gu, " "), true).trim() : "";
}

export function formatThreadModel(model: unknown, effort: unknown): string {
	const name = fullLine(model);
	const level = short(effort);
	return name && level ? `${name}/${level}` : name || level;
}

export function formatThreadCost(cost: number | undefined): string {
	return cost === undefined ? "" : `$${cost.toFixed(4)}`;
}

export function formatThreadContext(count: unknown): string {
	if (typeof count !== "number" || !Number.isInteger(count) || count <= 0) return "";
	return `${count < 1000 ? count : `${Math.round(count / 1000)}k`} context`;
}

function inspection(value: unknown): string {
	return protectDisplay(JSON.stringify(value, null, 2) ?? "(none)");
}
const rowSegments = new Intl.Segmenter();

const amVowels = /[\u0e33\u0eb3]/u;

export function prepareRowLine(line: string, prefix: string): string {
	// Keep theme color sequences. Remove a joining start while each vowel is still one code point.
	const color = /^(?:\x1b\[[0-9;:]*m)+/u.exec(line)?.[0] ?? "";
	const text = line.slice(color.length);
	if (text.charCodeAt(0) > 127) {
		const adjacent = prefix || " ";
		const joined = rowSegments.segment(adjacent + text).containing(0)?.segment.length ?? 1;
		if (joined > 1) line = color + text.slice(joined - 1);
	}
	return line.replaceAll("\u0e33", "\u0e4d\u0e32").replaceAll("\u0eb3", "\u0ecd\u0eb2");
}

function fitRowLine(line: string, width: number, prefix = "", nextPrefix: string | null = prefix): string[] {
	const fits = (body: string) => {
		const boxed = " " + prefix + body;
		const right = Math.max(0, width + 2 - visibleWidth(boxed));
		return visibleWidth(prefix + body) <= width && visibleWidth(boxed + " ".repeat(right)) <= width + 2;
	};
	const prepared = prepareRowLine(line, prefix);
	if (fits(prepared)) return [prefix + prepared];
	const room = width - prefix.length;
	const hasAm = amVowels.test(line);
	if (hasAm) {
		// Pi pads wrapped lines. Try removing the padding before wrapping again.
		line = line.trimEnd();
		const unpadded = prepareRowLine(line, prefix);
		if (fits(unpadded)) return [prefix + unpadded];
		if (nextPrefix !== null && room > 1) {
			const excess = Math.max(1, visibleWidth(prefix + unpadded) - width);
			const wrapWidth = Math.max(1, Math.min(room - excess, width - nextPrefix.length));
			const lines = new Text(line, 0, 0).render(wrapWidth).filter(part => part.trimEnd() !== "");
			if (lines.length > 1) return lines.flatMap((part, index) => fitRowLine(part, width, index === 0 ? prefix : nextPrefix, null));
		}
	}
	// Clip before expanding either vowel. Check the clipped line in its output form too.
	const clipped = prepareRowLine(truncateToWidth(hasAm ? line : prepared, room, "…"), prefix);
	if (fits(clipped)) return [prefix + clipped];
	return [hasAm ? prefix + "…" : prefix || "."];
}

const THREAD_QUOTE_MARK = "│";

class RowText extends Text {
	private fitted?: { width: number; lines: string[] };
	private readonly sourceText: string;
	private readonly indent: boolean;
	private readonly quote: boolean;
	constructor(text: string, indent = false, quote = false) {
		super(text, 0, 0);
		this.sourceText = text;
		this.indent = indent;
		this.quote = quote;
	}
	override invalidate(): void {
		super.invalidate();
		this.fitted = undefined;
	}
	override render(width: number): string[] {
		if (width < 1) return [];
		if (this.fitted?.width === width) return this.fitted.lines;
		const lines = this.quote
			? super.render(Math.max(1, width - 1)).slice(-DISPLAY_LINES)
				.flatMap(line => width === 1 ? [THREAD_QUOTE_MARK] : fitRowLine(line, width, THREAD_QUOTE_MARK))
				.slice(-DISPLAY_LINES)
			: this.indent
				? this.sourceText.split("\n").flatMap(text => {
					const wraps = visibleWidth(text.replaceAll("\t", "   ")) > width;
					const wrapWidth = wraps ? Math.max(1, width - 1) : width;
					return new Text(text, 0, 0).render(wrapWidth).flatMap((line, index) =>
						index === 0 ? fitRowLine(line, width, "", " ") : width === 1 ? [" "] : fitRowLine(line, width, " "));
				})
				: super.render(width).flatMap(line => fitRowLine(line, width));
		this.fitted = { width, lines };
		return lines;
	}
}

export function longDescriptionText(value: unknown): string {
	return typeof value === "string"
		? displayLabel(protectDisplay(withoutSequences(value).replace(/\r\n|[\v\f\u0085]/gu, " "), true), MAX_LONG_DESCRIPTION_CHARACTERS)
		: "";
}

export function descriptionParagraph(text: string, width: number): string[] {
	if (!text || width < 1) return [];
	if (width <= 2) return [" ".repeat(width)];
	return new Text(text, 0, 0).render(width - 2).flatMap(line => fitRowLine(line, width, "  "));
}

function failedDisplay(tool: string, theme: ThemeLike): Text {
	return new RowText(theme.fg("error", `✗ ${tool}: invalid display data`));
}

function callText(tool: string, label: string, args: unknown, theme: ThemeLike, context?: DisplayContext) {
	const title = theme.fg("toolTitle", theme.bold(tool)) + (label ? ` ${label}` : "");
	return new RowText(context?.expanded && tool !== "thread" ? `${title}\n${inspection(args)}` : title, tool === "thread");
}

class ThreadRow extends RowText {
	private readonly marked: RowText;
	private readonly reason: RowText;
	private readonly warnings: RowText[];
	private readonly summary: Text;
	private cache?: { width: number; lines: string[] };

	constructor(status: string, reason: string, marked: string, summary: string, warnings: string[]) {
		super(status, true);
		this.reason = new RowText(reason, true);
		this.marked = new RowText(marked, false, true);
		this.summary = new Text(summary, 0, 0);
		this.warnings = warnings.map(line => new RowText(line, true));
	}

	override render(width: number): string[] {
		if (width < 1) return [];
		if (this.cache?.width === width) return this.cache.lines;
		const prefix = width > 2 ? "│ " : "│";
		const summary = this.summary.render(Math.max(1, width - prefix.length))
			.flatMap(line => width === 1 ? [prefix] : fitRowLine(line, width, prefix));
		if (summary.length > DISPLAY_LINES) {
			const omitted = summary.length - DISPLAY_LINES + 1;
			summary.splice(DISPLAY_LINES - 1, omitted, ...fitRowLine(`… (${omitted} lines not shown)`, width));
		}
		const lines = [...super.render(width), ...this.reason.render(width), ...this.marked.render(width), ...summary,
			...this.warnings.flatMap(row => row.render(width))];
		this.cache = { width, lines };
		return lines;
	}
}

function longThreadRow(details: DisplayDetails, status: string, title: string, errorText: string | undefined) {
	const live = status === "waiting" || status === "running";
	const finished = status === "successful" || status === "failed" || status === "cancelled" || details.done === true;
	const statusReason = fullLine(details.displayStatusReason);
	const fullReason = fullLine(details.displayReason);
	const reason = status === "cancelled" ? CANCELLED_REASON :
		statusReason || fullReason || fullLine(details.displayFailureReason) || fullLine(errorText) ||
		(status === "failed" ? fullLine(details.displayFailure) || "Action failed." : "");
	const summary = finished && typeof details.displaySummary === "string"
		? protectDisplay(details.displaySummary).replace(/[\u2028\u2029]/gu, "\n").trimEnd() : "";
	const body = live ? details.displayPreview : finished ? details.displayAnswer : undefined;
	const marked = !summary && typeof body === "string" ? workerTextTail([{ type: "text", text: body }], !live) : "";
	const messages = strings(details.warnings);
	const waitingWarning = fullLine(details.displayWaitingWarning);
	if (waitingWarning && !messages.some(message => fullLine(message) === waitingWarning)) messages.unshift(waitingWarning);
	const warnings = messages.map(warning => `⚠ ${fullLine(warning)}`);
	if (warnings.length === 0 && details.displayWarning === true) {
		warnings.push(`⚠ ${fullLine(details.displayWarningSummary) || "Action warning."}`);
	}
	const reported = status === "cancelled"
		? [reason, statusReason, statusReason ? fullReason : "", fullLine(details.displayAdditionalError)]
		: [reason, statusReason, fullReason];
	const reasons = [...new Set(reported)].filter(Boolean).map(line => `  ${line}`);
	if (!live && marked) reasons.push("Last complete report or last worker text:");
	if (!summary && !marked && typeof body === "string" && status === "successful") reasons.push("The worker gave no final answer.");
	return new ThreadRow(title, reasons.join("\n"), marked, summary, warnings);
}

function readLabelField(data: Record<string, unknown>, key: "description" | "longDescription" | "name"): unknown {
	try { return data[key]; } catch { return undefined; }
}

export function renderCompactCall(tool: string, args: unknown, theme: ThemeLike, context?: DisplayContext) {
	try {
		const data = object(args);
		if (args === null || typeof args !== "object" || Array.isArray(args)) return failedDisplay(tool, theme);
		const threadLabel = tool === "thread" ? threadDescription(readLabelField(data, "description")) || short(readLabelField(data, "name"), 60) : "";
		if (threadLabel) {
			try { return callText(tool, threadLabel, args, theme, context); }
			catch { return callText(tool, threadLabel, args, theme); }
		}
		if (
			["name", "task", "action"].some((key) => data[key] !== undefined && typeof data[key] !== "string") ||
			(data.context !== undefined && (!Array.isArray(data.context) || data.context.some((item) => typeof item !== "string")))) {
			return failedDisplay(tool, theme);
		}
		const label = tool === "slate_change" ? short(data.action, 20) : "";
		return callText(tool, label, args, theme, context);
	} catch {
		return failedDisplay(tool, theme);
	}
}

type ThreadRowState = { title?: string };

function threadTitle(id: string, details: Record<string, unknown>, args: unknown, theme: ThemeLike): string {
	const data = object(args);
	const label = threadDescription(readLabelField(data, "description")) ||
		short(readLabelField(data, "name"), 60) || short(details.threadName, 60);
	return [theme.fg("toolTitle", theme.bold(id)), label].filter(Boolean).join(" ");
}

const twoDigits = (value: number) => String(value).padStart(2, "0");

function localDate(date: Date): string {
	return `${String(date.getFullYear()).padStart(4, "0")}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())}`;
}

function savedClockTime(value: unknown): Date | undefined {
	if (typeof value !== "number" || value < 0) return undefined;
	const date = new Date(value);
	return Number.isFinite(date.getTime()) ? date : undefined;
}

function clockTime(label: string, time: Date | undefined, today: string): string {
	if (!time) return "";
	const date = localDate(time);
	return `${label}: ${date === today ? "" : date + " "}${twoDigits(time.getHours())}:${twoDigits(time.getMinutes())}`;
}

function datedRow(build: (today: string) => Text): Component {
	let today = localDate(new Date());
	let row = build(today);
	return {
		invalidate() { row.invalidate(); },
		render(width: number) {
			// Refresh the row and its wrapped lines when the local date changes.
			const date = localDate(new Date());
			if (date !== today) {
				row = build(date);
				today = date;
			}
			return row.render(width);
		},
	};
}

function threadFacts(details: Record<string, unknown>, waiting: boolean, showType: boolean): string[] {
	const model = formatThreadModel(details.displaySelectedModel, details.displaySelectedEffort);
	const saved = short(details.displayTotalCost);
	const amount = waiting || saved === "≥$0.0000" ? "" : saved.replace(/^≥/u, "");
	const context = waiting ? "" : formatThreadContext(details.displayContextTokens ?? object(details.usage).contextTokens);
	const type = showType && isThreadType(details.type) ? details.type : "";
	return [type, model, amount, context];
}

export function renderCompactResult(
	tool: string, result: unknown, options: DisplayOptions, theme: ThemeLike, context?: DisplayContext,
	transcript?: TranscriptRowInput,
): Text | Component {
	const rowState = tool === "thread" ? context?.state as ThreadRowState | undefined : undefined;
	if (rowState) rowState.title = undefined;
	try {
		const data = object(result);
		if (!validDetails(data.details)) return failedDisplay(tool, theme);
		const details = object(data.details);
		const error = context?.isError === true || data.isError === true;
		const errorText = error ? contentText(result) : undefined;
		const abortedBeforeSlate = details.displayStatus === undefined && details.status === undefined && details.done !== true &&
			(errorText === "Operation aborted" || errorText === "Aborted after 1 retry attempt" ||
				(errorText !== undefined && /^Aborted after (?:[2-9]|[1-9][0-9]+) retry attempts$(?![\s\S])/u.test(errorText)));
		const cancelled = tool === "thread" && (details.displayStatus === "cancelled" || abortedBeforeSlate);
		const failed = cancelled || error || (tool !== "episode" && details.status === "failed") ||
			(tool === "thread" && details.displayStatus === "failed");
		const partial = !failed && details.done !== true && (context?.isPartial ?? options.isPartial) === true;
		const expanded = context?.expanded ?? options.expanded;
		const status = cancelled ? "cancelled" : failed ? "failed" : tool !== "thread" ? (partial ? "running" : "done") :
			details.displayStatus === "waiting" ? "waiting" : details.displayStatus === "running" || (partial && details.done === false) ? "running" :
				details.displayStatus === "successful" || (details.done === true && details.status === "ok") ? "successful" : "";
		const providerReason = tool === "thread" && failed && !expanded && !cancelled
			? workerFailureRowReason(details.displayStatusReason ?? details.displayReason ?? details.displayFailureReason) : undefined;
		const reason = cancelled ? CANCELLED_REASON : short(providerReason) || short(details.displayStatusReason) || short(details.displayFailureReason);
		const errorReason = tool === "thread" && details.displayStatus === undefined
			? errorText?.split("\n\nReceived arguments:\n", 1)[0] : undefined;
		const indicator = failed ? "✗" : partial || status === "waiting" || status === "running" ? "⏳" : "✓";
		let text = status ? theme.fg(failed ? "error" : partial ? "warning" : "success",
			tool === "thread" ? `${indicator} ${status}` : `${indicator} ${tool} ${status}`) : tool === "thread" ? "" : tool;
		if (tool === "episode" && !failed && !partial) text = theme.fg("success", "✓ Episode loaded");
		const step = tool === "thread" && partial && status === "running" ? displayLabel(details.displayStep, MAX_STEP_CHARACTERS) : "";
		const threadRow = (build: (body: string) => Text) => {
			const id = details.threadId;
			const titleId = renderThreadId(id);
			if (rowState && titleId) rowState.title = threadTitle(titleId, details, context?.args, theme);
			const waiting = status === "waiting";
			const items = threadFacts(details, waiting, options.threadDevMode === true);
			const start = waiting ? undefined : savedClockTime(details.displayStartedAt);
			const minutes = object(context?.args).timeLimitMinutes;
			const limit = start && validActionTimeLimit(minutes) ? savedClockTime(start.getTime() + minutes * 60_000) : undefined;
			const lastStep = step ? savedClockTime(details.displayLastStepAt) : undefined;
			const elapsed = details.displayFinalTimeMs;
			const finished = !waiting && (failed || status === "successful" || details.done === true);
			const total = titleId && finished && typeof elapsed === "number" && Number.isFinite(elapsed) && elapsed >= 0
				? `total time: ${formatThreadTime(elapsed)}` : "";
			const threadText = expanded ? longDescriptionText(readLabelField(object(context?.args), "longDescription")) : "";
			const stepText = expanded && step ? longDescriptionText(details.displayLongStep) : "";
			const stepRow = step ? new RowText(`Step: ${step}`, true) : undefined;
			const buildRow = (today: string) => {
				const facts = [...items, clockTime("started at", start, today),
					limit && validActionTimeLimit(minutes) ? `${clockTime("time limit at", limit, today)} (${actionLimitLabel(minutes)})` : "",
					clockTime("last step at", lastStep, today) || total].filter(Boolean).join(", ");
				return build([facts && theme.fg("muted", facts), text].filter(Boolean).join("\n"));
			};
			const row = start || lastStep ? datedRow(buildRow) : buildRow("");
			return transcriptRow(row, threadText, stepRow, stepText,
				typeof id === "string" && titleId ? { id, owner: context?.state } : undefined, transcript, theme);
		};
		if (expanded && tool === "thread") {
			return threadRow(body => longThreadRow(details as DisplayDetails, status, body, errorText?.split("\n\nReceived arguments:\n", 1)[0]));
		}
		if (expanded) {
			// Text does not interpret Markdown or create terminal hyperlinks.
			const lines = details.lines;
			const streaming = (context?.isPartial ?? options.isPartial) === true && details.done !== true;
			const tail = streaming && Array.isArray(lines) ? lines.slice(-50) : undefined;
			if (tail?.some((line) => typeof line !== "string")) return failedDisplay(tool, theme);
			const inspected = tail
				? { ...details, lines: tail, earlierLines: Math.max(0, (lines as unknown[]).length - 50) } : data.details;
			text += `\n${protectDisplay(errorText ?? contentText(result))}\nDetails:\n${inspection(inspected)}`;
		} else {
			const activity = short(details.displayActivity);
			if (!step && partial && activity) text += `\n  ${activity}`;
			const showDiagnostics = tool !== "thread" || options.threadDevMode === true || failed;
			const failure = showDiagnostics ? short(details.displayFailure) : "";
			if (failure) text += `\n  ${failure}`;
			if (failed && reason) text += `\n  ${reason}`;
			if (failed && !failure && !reason) {
				const summary = details.status === "failed" ? "" : short(errorReason ?? errorText ?? contentText(result));
				text += `\n  ${summary || "Action failed. Expand for details."}`;
			}
			if (tool === "episode" && !failed && details.status === "failed") text += "\n  Stored action failed. Expand for details.";
			if (tool === "threads" && typeof details.count === "number") {
				text += `\n  ${details.count} ${details.count === 1 ? "thread" : "threads"}`;
				if (typeof details.failedCount === "number" && details.failedCount > 0) text += `, ${details.failedCount} failed`;
			}
			const warning = details.displayWarning === true || strings(details.warnings).length > 0;
			if (showDiagnostics && warning) {
				text += `\n  ⚠ ${short(details.displayWarningSummary) || "Action warning. Expand for details."}`;
			}
		}
		return tool === "thread" ? threadRow(body => new RowText(body, true)) : new RowText(text);
	} catch {
		return failedDisplay(tool, theme);
	}
}

const recordFailureLines = RECORD_WRITE_REASONS.flatMap(reason =>
	["no-write", "unknown"].map(state => `slate record: ${reason}. Write state: ${state}.`));
const unavailableRecordResult = "Record result unavailable.";

function recordCallFallback(tool: string, theme: ThemeLike, context?: DisplayContext) {
	if (context?.argsComplete === false && context.executionStarted !== true && context.isPartial !== false) {
		return callText(tool, "", undefined, theme);
	}
	return failedDisplay(tool, theme);
}

export function recordDisplay(tool: "slate_log" | "slate_status", valid: (args: unknown) => boolean) {
	return {
		renderCall(args: unknown, theme: ThemeLike, context?: DisplayContext) {
			try {
				if (!valid(args)) return recordCallFallback(tool, theme, context);
				const data = object(args);
				let label = "status.md";
				if (tool === "slate_log") {
					const record = data.track === undefined ? "root log" : `track ${trackIdentifier(data.track)}`;
					label = `${data.action} ${record}`;
					if (data.action === "append") label += ` ${data.type} ${short(data.title, 60)}`;
				}
				return callText(tool, label, args, theme, context);
			} catch {
				return recordCallFallback(tool, theme, context);
			}
		},
		renderResult(result: unknown, _options: DisplayOptions, theme: ThemeLike, context?: DisplayContext) {
			try {
				const data = object(result);
				if (context?.isError === true || data.isError === true) {
					const content = data.content;
					const part = Array.isArray(content) && content.length === 1 ? object(content[0]) : {};
					const text = part.type === "text" ? part.text : undefined;
					const line = typeof text === "string" ? recordFailureLines.find(line => text.startsWith(line)) : undefined;
					return new RowText(theme.fg("error", line ?? unavailableRecordResult));
				}
				const name = object(data.details).name;
				if (tool === "slate_status" ? name === STATUS_NAME : name === RESEARCH_LOG_NAME ||
					(typeof name === "string" && name.startsWith("track-") && name.endsWith(`-${RESEARCH_LOG_NAME}`) &&
						name === trackLogName(name.slice(6, -1 - RESEARCH_LOG_NAME.length)))) {
					return new RowText(theme.fg("success", `✓ ${name}`));
				}
			} catch {
				// Invalid result data has no safe display fields.
			}
			return new RowText(theme.fg("error", unavailableRecordResult));
		},
	};
}

export function defaultRow(tool: string) {
	return {
		renderCall(args: unknown, theme: ThemeLike, context?: DisplayContext) {
			try {
				const entries = Object.entries(object(args));
				const expanded = context?.expanded === true;
				const formatted = entries.map(([key, value]) => expanded
					? `  ${short(key)}: ${protectDisplay(typeof value === "string" ? value : inspection(value)).replaceAll("\n", "\n    ")}`
					: `${short(key)}=${JSON.stringify(value)}`).join(expanded ? "\n" : " ");
				const title = theme.fg("toolTitle", theme.bold(tool));
				const preview = formatted.length > 100 ? formatted.slice(0, 97) + "..." : formatted;
				return new RowText(formatted ? title + (expanded ? "\n" : " ") + theme.fg("muted", protectDisplay(expanded ? formatted : preview)) : title);
			} catch { return failedDisplay(tool, theme); }
		},
		renderResult(result: unknown, options: DisplayOptions, theme: ThemeLike, context?: DisplayContext) {
			try {
				const lines = protectDisplay(contentText(result)).split("\n");
				const expanded = context?.expanded ?? options.expanded;
				const output = (expanded ? lines : lines.slice(0, 10)).join("\n");
				const remaining = lines.length - 10;
				const hint = !expanded && remaining > 0 ? context?.keyHint?.("app.tools.expand", "to expand") ?? "expand for details" : "";
				return new RowText(theme.fg("toolOutput", output) + (!expanded && remaining > 0
					? theme.fg("muted", `\n... (${remaining} more lines, ${hint})`) : ""));
			} catch { return failedDisplay(tool, theme); }
		},
	};
}

export function renderThreadCall(args: unknown, theme: ThemeLike, context?: DisplayContext): Component {
	const fallback = renderCompactCall("thread", args, theme, context);
	const state = context?.state as ThreadRowState | undefined;
	let title: string | undefined;
	let row: RowText | undefined;
	return {
		invalidate() { fallback.invalidate(); row?.invalidate(); },
		render(width: number) {
			// Pi draws interactive rows after both renderers run. Export draws the call first.
			if (title !== state?.title) {
				title = state?.title;
				row = title ? new RowText(title, true) : undefined;
			}
			return (row ?? fallback).render(width);
		},
	};
}
export function createTranscriptClick(open?: (id: string) => void) {
	let press: { owner: object; id: string; x: number; y: number } | undefined;
	const handle = (event: TuiMouseEvent, owner: object, id: string | undefined) => {
		const plain = event.button === "left" && !event.ctrl && !event.alt && !event.shift;
		if (event.type === "press") {
			press = plain && id ? { owner, id, x: event.screenX, y: event.screenY } : undefined;
		} else if (event.type === "drag") {
			press = undefined;
		} else if (event.type === "click") {
			const start = press;
			press = undefined;
			if (plain && start && start.owner === owner && start.id === id &&
				start.x === event.screenX && start.y === event.screenY && open) {
				open(start.id);
				return { handled: true };
			}
		}
		return undefined;
	};
	return Object.assign(handle, { clear() { press = undefined; } });
}

const TRANSCRIPT_LABEL = "[transcript]";

export interface TranscriptRowInput {
	visible(): boolean;
	click: ReturnType<typeof createTranscriptClick>;
	paintedLine(row: number): string | undefined;
}

export function renderThreadResult(result: unknown, options: DisplayOptions, theme: ThemeLike, context?: DisplayContext,
	visible?: TranscriptRowInput["visible"], click?: TranscriptRowInput["click"], paintedLine?: TranscriptRowInput["paintedLine"]) {
	return renderCompactResult("thread", result, options, theme, context,
		visible && click && paintedLine ? { visible, click, paintedLine } : undefined);
}

function transcriptRow(row: Component, threadText: string, stepRow: RowText | undefined, stepText: string,
	link: { id: string; owner?: object } | undefined, transcript: TranscriptRowInput | undefined, theme: ThemeLike): Component {
	let cached: { width: number; source: readonly string[]; linked: boolean; lines: string[] } | undefined;
	const fits = (width: number) => !!link?.owner && !!transcript?.visible() && width >= TRANSCRIPT_LABEL.length;
	return {
		invalidate() { row.invalidate(); stepRow?.invalidate(); cached = undefined; },
		render(width: number) {
			const source = row.render(width);
			const linked = fits(width);
			if (!cached || cached.width !== width || cached.source !== source || cached.linked !== linked) {
				const label = linked ? [theme.fg("mdLink", `\x1b[4m${TRANSCRIPT_LABEL}\x1b[24m`)] : [];
				cached = { width, source, linked, lines: [...descriptionParagraph(threadText, width),
					...(stepRow?.render(width) ?? []), ...descriptionParagraph(stepText, width), ...label, ...source] };
			}
			return cached.lines;
		},
		handleMouse(event: TuiMouseEvent) {
			if (!transcript || !link?.owner) return;
			let hit = false;
			if ((event.type === "press" || event.type === "click") && fits(event.width) &&
				event.x >= 0 && event.x < TRANSCRIPT_LABEL.length) {
				const line = transcript.paintedLine(event.screenY);
				if (line !== undefined) {
					const start = event.screenX - event.x;
					hit = stripTerminalSequences(sliceByColumn(line, start, TRANSCRIPT_LABEL.length, true)) === TRANSCRIPT_LABEL;
				}
			}
			return transcript.click(event, link.owner, hit ? link.id : undefined);
		},
	};
}

/** Display state that does not depend on the retained evidence list. */
export class ActionDisplayProgress {
	status?: RowStatus;
	statusReason?: string;
	step?: string;
	longStep?: string;
	activity = "";
	failure = "";
	warning = false;
	failureReason = "";
	warningSummary = "";
	waitingWarning?: string;
	private warningPriority = 0;
	private preview = "";
	private answer?: string;
	private reason?: string;
	private model?: string;
	private effort?: string;
	started?: number;
	startedAt?: number;
	lastStepAt?: number;
	finalTimeMs?: number;
	costUsd?: number;
	contextTokens?: number;
	summary?: string;
	constructor(model?: string, effort?: string) {
		this.selectVariant(model, effort);
	}
	selectVariant(model?: string, effort?: string): void {
		this.model = model;
		this.effort = effort;
	}
	stopTime(): void {
		if (this.started !== undefined) this.finalTimeMs ??= performance.now() - this.started;
	}
	previewText(): string { return this.preview; }
	private appendPreview(text: string): void {
		if (text) this.preview = displayTail(this.preview ? `${this.preview}\n${text}` : text);
	}
	previewMessage(content: readonly { type: string; text?: string }[] | undefined): void {
		this.appendPreview(workerTextTail(content));
	}
	previewTool(name: unknown, args: unknown): void {
		const data = object(args);
		const arg = MAIN_ARGUMENTS.map(key => Object.hasOwn(data, key) ? data[key] : undefined)
			.find((value): value is string => typeof value === "string" && value.length > 0);
		const label = short(typeof name === "string" ? name.slice(0, 160) : name, 80) || "(unknown tool)";
		this.appendPreview(arg === undefined ? label :
			`${label}: ${workerTextTail([{ type: "text", text: arg }], false, DISPLAY_TAIL_LIMIT - label.length - 2)}`);
	}
	finalAnswer(message?: { stopReason?: string; content?: readonly { type: string; text?: string }[] }, lastWorkerText = false): void {
		const eligible = message && (lastWorkerText || (message.stopReason !== "error" && message.stopReason !== "aborted" &&
			!message.content?.some(part => part.type === "toolCall")));
		this.answer = eligible ? workerTextTail(message.content, true) : "";
	}
	toolStarted(name: unknown): void { this.activity = `Tool: ${short(name, 80)}`; }
	toolFailed(name: unknown): void { this.failure = `Tool failed: ${short(name, 80)}`; }
	response(): void { this.activity = "Worker response received"; }
	failed(reason?: string, episodeText?: string): void {
		this.reason = reason;
		this.failureReason = short(reason).trim();
		if (this.failureReason || this.failure) return;
		const issues = episodeText?.match(/^## Open Issues[^\n]*\n([\s\S]*?)(?=^## |$(?![\s\S]))/m)?.[1];
		const first = issues?.split("\n").map((line) => protectDisplay(line, true).trim())
			.find((line) => line && !/^(?:none\.?|n\/a|-)$/i.test(line));
		this.failureReason = short(first);
	}
	warn(summary = "", priority = 1): void {
		this.warning = true;
		if (summary && priority >= this.warningPriority) {
			this.warningSummary = short(summary);
			this.warningPriority = priority;
		}
	}
	details(live = false): DisplayDetails {
		return { ...(live && this.step ? { displayStep: this.step, displayLongStep: this.longStep, displayLastStepAt: this.lastStepAt } : {}),
			...(this.status === undefined ? {} : { displayStatus: this.status }),
			...(this.statusReason === undefined ? {} : { displayStatusReason: this.statusReason }),
			...(this.reason === undefined ? {} : { displayReason: this.reason }),
			...(this.answer === undefined ? {} : { displayAnswer: this.answer }),
			...(this.model === undefined ? {} : { displaySelectedModel: this.model }),
			...(this.effort === undefined ? {} : { displaySelectedEffort: this.effort }),
			...(this.startedAt === undefined ? {} : { displayStartedAt: this.startedAt }),
			...(this.finalTimeMs === undefined ? {} : { displayFinalTimeMs: this.finalTimeMs }),
			...(this.costUsd === undefined ? {} : { displayTotalCost: formatThreadCost(this.costUsd) }),
			...(this.contextTokens === undefined ? {} : { displayContextTokens: this.contextTokens }),
			...(this.summary === undefined ? {} : { displaySummary: this.summary }),
			displayActivity: this.activity, displayFailure: this.failure,
			displayFailureReason: this.failureReason, displayWarning: this.warning,
			displayWarningSummary: this.warningSummary,
			...(this.waitingWarning === undefined ? {} : { displayWaitingWarning: this.waitingWarning }) };
	}
}
