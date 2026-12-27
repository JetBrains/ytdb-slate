import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { isRuntimeStorageFolder } from "./artifact-names.ts";

export function isTranscriptReference(value: unknown): value is string {
	if (typeof value !== "string") return false;
	const [config, slate, runtime, kind, leaf, extra] = value.split("/");
	return config === CONFIG_DIR_NAME && slate === "slate" && isRuntimeStorageFolder(runtime) &&
		kind === "threads" && extra === undefined && leaf !== undefined &&
		/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z_[\w-]+\.jsonl$/u.test(leaf);
}

export function transcriptReference(cwd: string, file: string | undefined): string | undefined {
	if (!file) return undefined;
	const ref = relative(realpathSync(cwd), file).split(sep).join("/");
	return isTranscriptReference(ref) ? ref : undefined;
}

export function openTranscript(cwd: string, ref: string): number {
	if (!isTranscriptReference(ref)) throw new Error("Invalid transcript link.");
	const root = realpathSync(cwd);
	const parts = ref.split("/");
	const path = join(root, ...parts);
	function checkedPath() {
		let dir = root;
		for (const part of parts.slice(0, -1)) {
			dir = join(dir, part);
			if (!lstatSync(dir).isDirectory()) throw new Error("Unsafe transcript directory.");
		}
		const leaf = lstatSync(path, { bigint: true });
		if (!leaf.isFile() || realpathSync(path) !== path) throw new Error("Unsafe transcript file.");
		return leaf;
	}
	const before = checkedPath();
	const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		const opened = fstatSync(fd, { bigint: true });
		const after = checkedPath();
		if (!opened.isFile() || [before, after].some(stat => stat.dev !== opened.dev || stat.ino !== opened.ino)) {
			throw new Error("Transcript file changed while opening.");
		}
		return fd;
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

export function isMissingTranscript(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

export type TranscriptEntry = Record<string, unknown>;
const entryTypes = new Set(["session", "message", "model_change", "thinking_level_change", "compaction",
	"branch_summary", "custom_message", "custom", "context_edit", "label", "session_info", "usage"]);

export class TranscriptReader {
	private offset = 0;
	private identity?: string;
	damaged = false;
	pendingFinalRead = true;

	read(cwd: string, ref: string, add: (entry: TranscriptEntry) => void, final: boolean): void {
		const fd = openTranscript(cwd, ref);
		try {
			const stat = fstatSync(fd, { bigint: true });
			const identity = `${stat.dev}:${stat.ino}`;
			if ((this.identity && this.identity !== identity) || stat.size < this.offset) {
				throw new Error("Transcript file was replaced or shortened.");
			}
			this.identity = identity;
			this.pendingFinalRead = !final;
			const remaining = Number(stat.size) - this.offset;
			if (remaining === 0) return;
			const bytes = Buffer.allocUnsafe(remaining);
			let length = 0;
			while (length < remaining) {
				const count = readSync(fd, bytes, length, remaining - length, this.offset + length);
				if (!count) break;
				length += count;
			}
			const last = bytes.lastIndexOf(10, length - 1);
			if (length === 0 || last < 0) {
				if (final && length) this.damaged = true;
				return;
			}
			this.offset += last + 1;
			if (final && last + 1 !== length) this.damaged = true;
			for (const line of bytes.toString("utf8", 0, last).split("\n")) {
				let entry: TranscriptEntry;
				try {
					entry = JSON.parse(line) as TranscriptEntry;
					if (!entry || typeof entry.type !== "string" || !entryTypes.has(entry.type)) throw new Error();
				} catch {
					this.damaged = true;
					continue;
				}
				add(entry);
			}
		} finally {
			closeSync(fd);
		}
	}
}
