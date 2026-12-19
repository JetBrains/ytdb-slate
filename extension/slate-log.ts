import { createHash } from "node:crypto";
import { join } from "node:path";
import { Type, type Static } from "typebox";
import { RecordWriteError } from "./record-admission.ts";
import { appendRecord, changeRecordFolder, createRecord, distinctRecords, readRecord, recordExists,
	recoverTrackLog, RECORD_LINE_LIMIT as maxLineBytes, verifySource, type RecordCheckpoint } from "./record-files.ts";
import { READ_ONLY_EARLIER_LOG_PREFIX, RESEARCH_LOG_NAME, readOnlyEarlierLogLine, trackLogName } from "./record-names.ts";
import type { SlateStore } from "./state.ts";

const types = ["decision", "evidence", "ruling", "risk", "question", "focus", "verification", "handoff"] as const;
const hashMarker = "Checked SHA-256:";
const bracketedTypes = types.map(type => `[${type}]`);
const reserved = [...bracketedTypes.map(type => `## ${type}`), hashMarker, READ_ONLY_EARLIER_LOG_PREFIX.trimEnd()];
const lineBreak = /\r\n|[\r\n\v\f\x1c-\x1e\u0085\u2028\u2029]/u;
const singleLineControl = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/u;
const maxEntryBytes = 64 * 1024;
// The separator of a later append belongs to that append, not to this mark.
const endMark = "\nEnd of entry.";

const track = Type.Union([Type.String(), Type.Number()]);
const optionalTrack = Type.Optional(track);
const strict = { additionalProperties: false };
const appendFields = { type: Type.Enum(types), title: Type.String(), body: Type.String() };
const hashFields = { file: Type.String(), expected: Type.String(), context: Type.String() };
export const slateLogRequest = Type.Union([
	Type.Object({ action: Type.Literal("append"), track: optionalTrack, ...appendFields }, strict),
	Type.Object({ action: Type.Literal("create"), track }, strict),
	Type.Object({ action: Type.Literal("hash"), track: optionalTrack, ...hashFields }, strict),
], { type: "object" });
// Some providers expose only root object properties and required fields.
export const slateLogParameters = {
	...slateLogRequest,
	...Type.Object({ action: Type.Enum(["append", "create", "hash"]), track: optionalTrack,
		type: Type.Optional(appendFields.type), title: Type.Optional(appendFields.title), body: Type.Optional(appendFields.body),
		file: Type.Optional(hashFields.file), expected: Type.Optional(hashFields.expected),
		context: Type.Optional(hashFields.context) }, strict),
};
type LogRequest = Static<typeof slateLogRequest>;

type LogContext = { cwd: string; sessionManager: { getSessionId(): string } };

function reservedPrefix(text: string, start = 0): string | undefined {
	return reserved.find(prefix => text.startsWith(prefix, start));
}

function requireText(value: unknown, single = false): asserts value is string {
	if (typeof value !== "string" || !value.trim() || /[\0\p{Surrogate}]/u.test(value) || (single && singleLineControl.test(value))) {
		throw new RecordWriteError("invalid log text");
	}
	for (const line of value.split(lineBreak)) {
		const start = line.replace(/^[ \t]+/u, "");
		if (reservedPrefix(start) || (single && bracketedTypes.some(type => start.startsWith(type)))) {
			throw new RecordWriteError("reserved log line");
		}
	}
}

function requireBasename(file: string): void {
	requireText(file, true);
	if (file === "." || file === ".." || /[\\/:]/u.test(file) ||
		(process.platform === "win32" && (/[<>"|?*\x00-\x1f]/u.test(file) ||
			/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/iu.test(file)))) {
		throw new RecordWriteError("invalid hash file name");
	}
}

function wrapText(text: string) {
	let addedLineBreaks = 0;
	let splitWord = false;
	const stored = text.split("\n").map(line => {
		let remaining = Buffer.byteLength(line);
		if (remaining <= maxLineBytes) return line;

		// A nonzero value gives the end of the reserved start at this offset.
		const unsafe = new Uint32Array(line.length + 1);
		for (let i = line.length - 1; i >= 0; i--) {
			if (line[i] === " " || line[i] === "\t") unsafe[i] = unsafe[i + 1]!;
			else {
				const prefix = reservedPrefix(line, i);
				if (prefix) unsafe[i] = i + prefix.length;
			}
		}

		const parts: string[] = [];
		let start = 0;
		while (remaining > maxLineBytes || unsafe[start]) {
			type Break = { end: number; next: number; bytes: number; space: boolean };
			const choices: (Break | undefined)[] = [];
			const reservedEnd = unsafe[start]!;
			let index = start;
			let bytes = 0;
			const consider = (end: number, next: number, consumed: number, rank: number, space: boolean) => {
				if (reservedEnd && end >= reservedEnd) return;
				choices[rank + (unsafe[next] ? 3 : 0)] = { end, next, bytes: consumed, space };
			};
			for (const char of line.slice(start)) {
				if (char === " ") consider(index, index + 1, bytes + 1, /[.!?]/u.test(line.charAt(index - 1)) ? 0 : 1, true);
				bytes += Buffer.byteLength(char);
				index += char.length;
				if (bytes > maxLineBytes || index >= line.length) break;
				consider(index, index, bytes, 2, false);
			}
			// If all next starts are unsafe, the next iteration breaks before
			// the end of that reserved start. Every choice consumes a character.
			const choice = choices.find(Boolean)!;
			parts.push(line.slice(start, choice.end));
			addedLineBreaks++;
			if (!choice.space && /\S/u.test(line.charAt(choice.end - 1)) && /\S/u.test(line.charAt(choice.next))
				&& !lineBreak.test(line.charAt(choice.end - 1)) && !lineBreak.test(line.charAt(choice.next))) splitWord = true;
			remaining -= choice.bytes;
			start = choice.next;
		}
		parts.push(line.slice(start));
		return parts.join("\n");
	}).join("\n");
	return { stored, addedLineBreaks, splitWord };
}

function encode(type: typeof types[number], title: string, text: string, now: () => Date, fields?: string) {
	if (Buffer.byteLength(text) > maxEntryBytes) throw new RecordWriteError("log entry exceeds 64 KiB");
	const { stored, addedLineBreaks, splitWord } = wrapText(text);
	const label = fields === undefined ? "Body" : "Note";
	const bytes = Buffer.from(`## [${type}] ${now().toISOString()} — ${title}\n${fields ?? ""}${label} bytes: ${Buffer.byteLength(stored)}\n${stored}${endMark}`);
	if (bytes.length > maxEntryBytes) throw new RecordWriteError("log entry exceeds 64 KiB");
	return { bytes, addedLineBreaks, splitWord };
}

/** Execute a research log operation for the current change. */
export function createSlateLog(store: SlateStore, options: { now?: () => Date; before?: () => void | Promise<void>; checkpoint?: RecordCheckpoint } = {}) {
	const now = options.now ?? (() => new Date());
	return async (_id: string, request: LogRequest, signal: AbortSignal | undefined, _update: unknown, ctx: LogContext) => {
		try {
			if (!["append", "create", "hash"].includes(request.action)) throw new RecordWriteError("invalid log action");
			let name: string;
			try {
				name = request.action !== "create" && request.track === undefined ? RESEARCH_LOG_NAME : trackLogName(request.track);
			} catch { throw new RecordWriteError("invalid track identifier"); }
			const cancel = () => { if (signal?.aborted) throw new RecordWriteError("cancelled"); };
			const checkpoint: RecordCheckpoint = point => { options.checkpoint?.(point); cancel(); };
			const layout = await store.recordAdmission.run(store, () => ctx.sessionManager.getSessionId(), name, signal, async (folder, source, recheck) => {
				if (options.before) await options.before();
				recheck();
				const dir = changeRecordFolder(ctx.cwd, folder);
				const path = join(dir.path, name);
				if (name !== RESEARCH_LOG_NAME) recoverTrackLog(dir, path);
				switch (request.action) {
					case "append": {
						if (!types.includes(request.type)) throw new RecordWriteError("invalid entry type");
						requireText(request.title, true);
						if (Buffer.byteLength(request.title) > 300) throw new RecordWriteError("log title exceeds 300 bytes");
						requireText(request.body);
						const { bytes, ...layout } = encode(request.type, request.title, request.body, now);
						appendRecord(dir, path, bytes, cancel, checkpoint);
						return layout;
					}
					case "create": {
						const earlier = source === undefined ? undefined : changeRecordFolder(ctx.cwd, source);
						const earlierPath = earlier && join(earlier.path, name);
						const hasEarlier = earlier && earlierPath ? recordExists(earlier, earlierPath) : false;
						const text = hasEarlier ? `${readOnlyEarlierLogLine(source!, request.track)}\n` : "# Research log\n";
						createRecord(dir, path, Buffer.from(text), () => {
							if (earlier && earlierPath && recordExists(earlier, earlierPath) !== hasEarlier) {
								throw new RecordWriteError("earlier log changed");
							}
						}, checkpoint);
						return { addedLineBreaks: 0, splitWord: false };
					}
					case "hash": {
						requireBasename(request.file);
						requireText(request.context);
						if (typeof request.expected !== "string" || request.expected.length !== 64 || !/^[a-fA-F0-9]+$/u.test(request.expected)) {
							throw new RecordWriteError("invalid expected SHA-256");
						}
						const file = join(dir.path, request.file);
						const observed = readRecord(dir, file);
						distinctRecords(observed.identity, readRecord(dir, path).identity);
						const digest = createHash("sha256").update(observed.bytes).digest("hex");
						if (digest !== request.expected.toLowerCase()) throw new RecordWriteError("SHA-256 mismatch", "no-write", ` Observed SHA-256: ${digest}.`);
						const { bytes, ...layout } = encode("verification", "Checked record identity", request.context, now,
							`\nFile: ${request.file}\n${hashMarker} ${digest}\n\nContext:\n`);
						appendRecord(dir, path, bytes, () => { cancel(); verifySource(dir, file, observed); }, checkpoint);
						return layout;
					}
				}
			});
			const text = `Record: ${name}. Action: ${request.action}. Added line breaks: ${layout.addedLineBreaks}. Split word: ${layout.splitWord}.`;
			return { content: [{ type: "text" as const, text }], details: { name, action: request.action, ...layout } };
		} catch (error) {
			if (error instanceof RecordWriteError) throw error;
			throw new RecordWriteError("record check failed");
		}
	};
}
