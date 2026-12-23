/**
 * Compact displays for orchestration tools. Expanded views show protected plain
 * text and full arguments. Display protection does not alter tool evidence.
 */

import { Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { threadDescription } from "./state.ts";
import { RECORD_WRITE_REASONS } from "./record-admission.ts";
import { RESEARCH_LOG_NAME, STATUS_NAME, trackIdentifier, trackLogName } from "./record-names.ts";

type ThemeLike = {
	fg: (color: "error" | "toolTitle" | "warning" | "success" | "toolOutput" | "muted", text: string) => string;
	bold: (text: string) => string;
};
type DisplayContext = {
	expanded?: boolean;
	isPartial?: boolean;
	isError?: boolean;
	argsComplete?: boolean;
	executionStarted?: boolean;
	args?: unknown;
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
	displayFailure?: string;
	displayFailureReason?: string;
	displayWarning?: boolean;
	displayWarningSummary?: string;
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
function inspection(value: unknown): string {
	return protectDisplay(JSON.stringify(value, null, 2) ?? "(none)");
}
// Pi can wrap a joined character onto a line that is still wider than the screen.
class RowText extends Text {
	private fitted?: { source: readonly string[]; width: number; lines: string[] };
	constructor(text: string) { super(text, 0, 0); }
	override render(width: number): string[] {
		if (width < 1) return [];
		const source = super.render(width);
		if (this.fitted?.source === source && this.fitted.width === width) return this.fitted.lines;
		const lines = source.map(line => {
			if (visibleWidth(line) <= width) return line;
			const clipped = truncateToWidth(line, width, "…");
			return visibleWidth(clipped) <= width ? clipped : ".";
		});
		this.fitted = { source, width, lines };
		return lines;
	}
}

function failedDisplay(tool: string, theme: ThemeLike): Text {
	return new RowText(theme.fg("error", `✗ ${tool}: invalid display data`));
}

function callText(tool: string, label: string, args: unknown, theme: ThemeLike, context?: DisplayContext) {
	const title = theme.fg("toolTitle", theme.bold(tool)) + (label ? ` ${label}` : "");
	return new RowText(context?.expanded ? `${title}\n${inspection(args)}` : title);
}

function readLabelField(data: Record<string, unknown>, key: "description" | "name"): unknown {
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

export function renderCompactResult(
	tool: string, result: unknown, options: DisplayOptions, theme: ThemeLike, context?: DisplayContext,
) {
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
		const name = tool === "thread" ? short(details.threadName, 60) || short(readLabelField(object(context?.args), "name"), 60) || tool : tool;
		const status = cancelled ? "cancelled" : failed ? "failed" : tool !== "thread" ? (partial ? "running" : "done") :
			details.displayStatus === "waiting" ? "waiting" : details.displayStatus === "running" || (partial && details.done === false) ? "running" :
				details.displayStatus === "successful" || (details.done === true && details.status === "ok") ? "successful" : "";
		const reason = cancelled ? CANCELLED_REASON : short(details.displayStatusReason) || short(details.displayFailureReason);
		const errorReason = tool === "thread" && details.displayStatus === undefined
			? errorText?.split("\n\nReceived arguments:\n", 1)[0] : undefined;
		let text = status ? theme.fg(failed ? "error" : partial ? "warning" : "success", `${failed ? "✗" : partial ? "⏳" : "✓"} ${name} ${status}`) : name;
		if (tool === "episode" && !failed && !partial) text = theme.fg("success", "✓ Episode loaded");
		if (expanded) {
			// Text does not interpret Markdown or create terminal hyperlinks.
			const lines = details.lines;
			const streaming = (context?.isPartial ?? options.isPartial) === true && details.done !== true;
			const tail = streaming && Array.isArray(lines) ? lines.slice(-50) : undefined;
			if (tail?.some((line) => typeof line !== "string")) return failedDisplay(tool, theme);
			const inspected = tail
				? { ...details, lines: tail, earlierLines: Math.max(0, (lines as unknown[]).length - 50) } : data.details;
			const progressHeader = `[${details.threadName}] ${status}\n`;
			let body = errorReason ?? errorText ?? contentText(result);
			let expandedDetails = inspected;
			if (tool === "thread" && streaming && (status === "waiting" || status === "running") &&
				details.displayStatus === status && body.startsWith(progressHeader)) {
				body = body.slice(progressHeader.length);
				const progressDetails = { ...object(inspected) };
				delete progressDetails.displayStatus;
				expandedDetails = progressDetails;
			}
			if (tool === "thread" && reason) text += `\n  ${reason}`;
			text += `\n${protectDisplay(body)}\nDetails:\n${inspection(expandedDetails)}`;
		} else {
			if (partial && typeof details.displayActivity === "string") text += `\n  ${short(details.displayActivity)}`;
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
		return new RowText(text);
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
		renderShell: "self" as const,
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
		renderShell: "self" as const,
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

export function renderThreadCall(args: unknown, theme: ThemeLike, context?: DisplayContext) {
	return renderCompactCall("thread", args, theme, context);
}
export function renderThreadResult(result: unknown, options: DisplayOptions, theme: ThemeLike, context?: DisplayContext) {
	return renderCompactResult("thread", result, options, theme, context);
}

/** Constant-size display state, independent of the retained evidence list. */
export class ActionDisplayProgress {
	status?: RowStatus;
	statusReason?: string;
	activity = "";
	failure = "";
	warning = false;
	failureReason = "";
	warningSummary = "";
	private warningPriority = 0;
	toolStarted(name: unknown): void { this.activity = `Tool: ${short(name, 80)}`; }
	toolFailed(name: unknown): void { this.failure = `Tool failed: ${short(name, 80)}`; }
	response(): void { this.activity = "Worker response received"; }
	failed(reason?: string, episodeText?: string): void {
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
	details(): DisplayDetails {
		return { ...(this.status === undefined ? {} : { displayStatus: this.status }),
			...(this.statusReason === undefined ? {} : { displayStatusReason: this.statusReason }),
			displayActivity: this.activity, displayFailure: this.failure,
			displayFailureReason: this.failureReason, displayWarning: this.warning,
			displayWarningSummary: this.warningSummary };
	}
}
