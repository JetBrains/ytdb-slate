import { join } from "node:path";
import { RecordWriteError } from "./record-admission.ts";
import { changeRecordFolder, RECORD_LINE_LIMIT, writeStatusRecord, type RecordCheckpoint } from "./record-files.ts";
import { STATUS_NAME } from "./record-names.ts";
import type { SlateStore } from "./state.ts";

const maxStatusBytes = 256 * 1024;
type StatusContext = { cwd: string; sessionManager: { getSessionId(): string } };

function statusBytes(content: unknown): Buffer {
	if (typeof content !== "string" || /\p{Surrogate}/u.test(content)) throw new RecordWriteError("invalid status text");
	if (Buffer.byteLength(content) > maxStatusBytes) throw new RecordWriteError("status exceeds 256 KiB");
	const bytes = Buffer.from(content);
	let start = 0;
	for (let end = 0; end <= bytes.length; end++) {
		if (end - start > RECORD_LINE_LIMIT) throw new RecordWriteError("status line exceeds 4 KiB");
		if (bytes[end] === 10) start = end + 1;
	}
	return bytes;
}

/** Execute a status file operation for the current change. */
export function createSlateStatus(store: SlateStore, options: { before?: () => void | Promise<void>; checkpoint?: RecordCheckpoint } = {}) {
	return async (_id: string, request: { content: string }, signal: AbortSignal | undefined, _update: unknown, ctx: StatusContext) => {
		try {
			await store.recordAdmission.run(store, () => ctx.sessionManager.getSessionId(), STATUS_NAME, signal,
				async (folder, _source, recheck) => {
					if (options.before) await options.before();
					recheck();
					const bytes = statusBytes(request?.content);
					const dir = changeRecordFolder(ctx.cwd, folder);
					writeStatusRecord(dir, join(dir.path, STATUS_NAME), bytes, recheck, point => {
						options.checkpoint?.(point);
						recheck();
					});
				});
			return { content: [{ type: "text" as const, text: "Slate verified the stored status bytes." }], details: { name: STATUS_NAME } };
		} catch (error) {
			if (error instanceof RecordWriteError) throw error;
			throw new RecordWriteError("record check failed");
		}
	};
}
