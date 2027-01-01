import { createHash } from "node:crypto";
import { inspect } from "node:util";

export const SCRIPT_HEARTBEAT_TYPE = "slate-worker-script-heartbeat";
export const HEARTBEAT_GUIDANCE = "Choose a heartbeat interval that fits the script and the action limit. If the last line stays the same, check that the event you await can still occur. A heartbeat can show output the script filters.";

export type Schedule = (expire: () => void, delayMs: number) => () => void;
export type HeartbeatClock = { now(): number; schedule: Schedule };
export const scheduleScriptTimer: Schedule = (expire, delayMs) => {
	const timer = setTimeout(expire, delayMs);
	timer.unref();
	return () => clearTimeout(timer);
};
export const heartbeatClock: HeartbeatClock = { now: () => performance.now(), schedule: scheduleScriptTimer };

export function scheduleHeartbeat(minutes: number, clock: HeartbeatClock, wake: () => void) {
	const start = clock.now();
	const interval = minutes * 60_000;
	let due = false;
	let clear: (() => void) | undefined;
	let at = start + interval;
	const arm = () => {
		clear = clock.schedule(() => {
			clear = undefined;
			if (clock.now() < at) { arm(); return; }
			due = true;
			wake();
		}, Math.max(1, Math.ceil(at - clock.now())));
	};
	arm();
	return {
		due: () => due,
		take() {
			if (!due) return;
			due = false;
			const elapsed = clock.now() - start;
			at = start + (Math.floor(elapsed / interval) + 1) * interval;
			arm();
			return seconds(elapsed);
		},
		stop() { clear?.(); clear = undefined; due = false; },
	};
}

const seconds = (ms: number) => `${Math.floor(ms / 1000)} s`;
const visible = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, char =>
	char === "\n" ? char : `\\u{${char.codePointAt(0)!.toString(16)}}`);

function snippet(text: string, start: number, end: number): string {
	const at = text.charCodeAt(start), before = text.charCodeAt(end - 1);
	if (at >= 0xdc00 && at <= 0xdfff) start++;
	if (before >= 0xd800 && before <= 0xdbff) end--;
	return text.slice(start, end);
}

function shortLabel(text: string, max: number): string {
	return visible(text.length <= max ? text : snippet(text, 0, max - 1) + "…");
}

function characters(text: string): number {
	let count = 0;
	for (const _ of text) count++;
	return count;
}

export function heartbeatCall(name: string, args: unknown, clock: HeartbeatClock) {
	let label = "[Call label unavailable]";
	try {
		const argumentText = inspect(args, { depth: 1, maxArrayLength: 5, maxStringLength: 120, getters: false, customInspect: false, breakLength: Infinity });
		label = `${shortLabel(name, 100)} ${shortLabel(argumentText, 300)}`;
	} catch { /* Keep the neutral label. */ }
	let lastOutput: number | undefined;
	let lineSince = 0;
	let line: string | undefined;
	let recent = "";
	return {
		update(result: unknown) {
			try {
				const content = (result as { content?: unknown } | null)?.content;
				if (!Array.isArray(content)) return;
				let tail = "";
				let total = 0;
				let totalThroughLastLine = 0;
				let lastLine: string | undefined;
				for (const part of content) {
					if (part?.type !== "text" || typeof part.text !== "string") continue;
					const text = part.text;
					if (!text) continue;
					total += characters(text) + Number(total > 0);
					const lastNonspace = text.trimEnd().length;
					if (!lastNonspace) continue;
					const start = text.lastIndexOf("\n", lastNonspace - 1) + 1;
					const newline = text.indexOf("\n", lastNonspace);
					const end = newline === -1 ? text.length : newline - Number(text[newline - 1] === "\r");
					totalThroughLastLine = total - characters(text.slice(end));
					lastLine = text.slice(start, end);
					const combined = (tail ? tail + "\n" : "") + snippet(text, Math.max(0, end - 1024), end);
					tail = snippet(combined, Math.max(0, combined.length - 1024), combined.length);
				}
				if (!total) return;
				const now = clock.now();
				lastOutput = now;
				if (lastLine === undefined) return;
				const digest = createHash("sha256").update(lastLine).digest("hex");
				if (digest !== line) { line = digest; lineSince = now; }
				const lines = tail.split("\n").slice(-4).join("\n");
				const omitted = totalThroughLastLine - characters(lines);
				recent = "\n" + visible(lines) + (omitted > 0 ? `\n[${omitted} characters omitted from the latest update]` : "");
			} catch { recent = "\n[Output unavailable]"; }
		},
		describe() {
			const now = clock.now();
			const age = lastOutput === undefined ? "No output yet." :
				`Last output ${seconds(now - lastOutput)} ago.` +
				(line === undefined ? "" : ` Last line unchanged for ${seconds(now - lineSince)}.`);
			return `${label}\n${age}${recent}`;
		},
	};
}

export function limitHeartbeatData(text: string, budget: number): string {
	const bytes = Buffer.byteLength(text);
	if (bytes <= budget) return text;
	let used = 0;
	let cut = 0;
	for (const char of text) {
		const next = used + Buffer.byteLength(char);
		if (next + Buffer.byteLength(`\n[${bytes - next} bytes omitted]`) > budget) break;
		used = next;
		cut += char.length;
	}
	return `${text.slice(0, cut)}\n[${bytes - used} bytes omitted]`;
}
