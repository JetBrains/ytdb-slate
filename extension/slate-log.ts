import { createHash } from "node:crypto";
import { join } from "node:path";
import { RecordWriteError } from "./record-admission.ts";
import { appendRecord, changeRecordFolder, createRecord, distinctRecords, readRecord, recordExists,
	recoverTrackLog, verifySource, type RecordCheckpoint } from "./record-files.ts";
import { READ_ONLY_EARLIER_LOG_PREFIX, RESEARCH_LOG_NAME, readOnlyEarlierLogLine, trackLogName } from "./record-names.ts";
import type { SlateStore } from "./state.ts";

const types = ["decision", "evidence", "ruling", "risk", "question", "focus", "verification", "handoff"] as const;
const hashMarker = "Checked SHA-256:";
const bracketedTypes = types.map(type => `[${type}]`);
const reserved = [...bracketedTypes.map(type => `## ${type}`), hashMarker, READ_ONLY_EARLIER_LOG_PREFIX.trimEnd()];
const lineBreak = /\r\n|[\r\n\v\f\u0085\u2028\u2029]/u;
const singleLineControl = /[\x00-\x1f\x7f\u0085\u2028\u2029]/u;
const maxEntryBytes = 64 * 1024;

type LogRequest =
	| { action: "append"; track?: string | number; type: typeof types[number]; title: string; body: string }
	| { action: "create"; track: string | number }
	| { action: "hash"; track?: string | number; file: string; expected: string; context: string };

type LogContext = { cwd: string; sessionManager: { getSessionId(): string } };

function requireText(value: unknown, single = false): asserts value is string {
	if (typeof value !== "string" || !value.trim() || /[\0\p{Surrogate}]/u.test(value) || (single && singleLineControl.test(value))) {
		throw new RecordWriteError("invalid log text");
	}
	for (const line of value.split(lineBreak)) {
		const start = line.replace(/^[ \t]+/u, "");
		if (reserved.some(prefix => start.startsWith(prefix)) || (single && bracketedTypes.some(type => start.startsWith(type)))) {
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

function encode(type: typeof types[number], title: string, text: string, now: () => Date, fields = ""): Buffer {
	let fenceLength = 3;
	for (const [run] of text.matchAll(/`+/gu)) fenceLength = Math.max(fenceLength, run.length + 1);
	const fence = "`".repeat(fenceLength);
	const separator = /[\r\n]$/u.test(text) ? "" : "\n";
	const bytes = Buffer.from(`## [${type}] ${now().toISOString()} — ${title}\n${fields}${fence}\n${text}${separator}${fence}\n`);
	if (bytes.length > maxEntryBytes) throw new RecordWriteError("log entry exceeds 64 KiB");
	return bytes;
}

/** Execute a log call without registering it with Pi. */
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
			await store.recordAdmission.run(store, () => ctx.sessionManager.getSessionId(), name, signal, async (folder, source, recheck) => {
				if (options.before) await options.before();
				recheck();
				const dir = changeRecordFolder(ctx.cwd, folder);
				const path = join(dir.path, name);
				if (name !== RESEARCH_LOG_NAME) recoverTrackLog(dir, path);
				switch (request.action) {
					case "append": {
						if (!types.includes(request.type)) throw new RecordWriteError("invalid entry type");
						requireText(request.title, true);
						requireText(request.body);
						appendRecord(dir, path, encode(request.type, request.title, request.body, now), cancel, checkpoint);
						break;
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
						break;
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
						const entry = encode("verification", "Checked record identity", request.context, now,
							`\nFile: ${request.file}\n${hashMarker} ${digest}\n\nContext:\n`);
						appendRecord(dir, path, entry, () => { cancel(); verifySource(dir, file, observed); }, checkpoint);
						break;
					}
				}
			});
			return { content: [{ type: "text" as const, text: "Slate verified the stored log bytes." }], details: { name, action: request.action } };
		} catch (error) {
			if (error instanceof RecordWriteError) throw error;
			throw new RecordWriteError("record check failed");
		}
	};
}
