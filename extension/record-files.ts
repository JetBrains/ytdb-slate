import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readFileSync, realpathSync,
	unlinkSync, writeSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import { isChangeFolder } from "./artifact-names.ts";
import { RecordWriteError } from "./record-admission.ts";

const flags = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const stat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const same = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const unchanged = (a: BigIntStats, b: BigIntStats) => same(a, b) && a.size === b.size &&
	a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const refuse = (reason: string): never => { throw new RecordWriteError(reason); };

export function changeRecordFolder(cwd: string, folder: string) {
	if (!isChangeFolder(folder)) refuse("invalid change folder");
	const root = realpathSync(cwd);
	const parent = join(root, "slate-changes");
	const path = join(parent, folder);
	const chain = [root, parent, path].map(name => {
		const before = stat(name);
		if (!before?.isDirectory() || realpathSync(name) !== name) throw new RecordWriteError("unsafe record folder");
		return { name, before };
	});
	return { path, check() {
		for (const { name, before } of chain) {
			const now = stat(name);
			if (!now?.isDirectory() || !same(now, before) || realpathSync(name) !== name) refuse("record folder changed");
		}
	} };
}

type Folder = ReturnType<typeof changeRecordFolder>;
export type RecordCheckpoint = (point: "append-ready" | "append-separator" | "append-written" | "create-ready" | "create-visible") => void;

function regular(found: BigIntStats | undefined): BigIntStats {
	if (!found?.isFile()) throw new RecordWriteError("missing or unsafe record file");
	if (found.nlink !== 1n) refuse("record has multiple names, possibly due to interrupted creation");
	return found;
}

function current(folder: Folder, path: string): BigIntStats {
	folder.check();
	return regular(stat(path));
}

export function recordExists(folder: Folder, path: string): boolean {
	folder.check();
	const found = stat(path);
	if (found) regular(found);
	folder.check();
	return found !== undefined;
}

function inspect(folder: Folder, path: string, fd: number, before: BigIntStats): BigIntStats {
	const held = regular(fstatSync(fd, { bigint: true }));
	if (!same(before, held) || !unchanged(held, current(folder, path))) refuse("record file changed");
	return held;
}

export function readRecord(folder: Folder, path: string) {
	const identity = current(folder, path);
	const fd = openSync(path, constants.O_RDONLY | flags);
	let bytes: Buffer;
	try {
		if (!unchanged(identity, inspect(folder, path, fd, identity))) refuse("record file changed");
		bytes = readFileSync(fd);
		if (!unchanged(identity, inspect(folder, path, fd, identity)) || BigInt(bytes.length) !== identity.size) refuse("record file changed");
	} finally { closeSync(fd); }
	if (!unchanged(identity, current(folder, path))) refuse("record file changed");
	return { bytes, identity };
}

export function verifySource(folder: Folder, path: string, before: ReturnType<typeof readRecord>): void {
	const after = readRecord(folder, path);
	if (!unchanged(before.identity, after.identity) || !before.bytes.equals(after.bytes)) refuse("hash source changed");
}

export function distinctRecords(a: BigIntStats, b: BigIntStats): void {
	if (same(a, b)) refuse("hash source is the destination log");
}

function writeAll(fd: number, bytes: Buffer): void {
	let offset = 0;
	while (offset < bytes.length) {
		const count = writeSync(fd, bytes, offset, bytes.length - offset);
		if (count <= 0) refuse("write made no progress");
		offset += count;
	}
}

export function appendRecord(folder: Folder, path: string, entry: Buffer, prepare: () => void,
	checkpoint: RecordCheckpoint): void {
	const before = readRecord(folder, path);
	const last = before.bytes.at(-1);
	const separator = Buffer.from(last === undefined || last === 10 || last === 13 ? "" : "\n");
	const expected = Buffer.concat([before.bytes, separator, entry]);
	let writing = false;
	try {
		const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | flags);
		try {
			checkpoint("append-ready");
			prepare();
			if (!unchanged(before.identity, inspect(folder, path, fd, before.identity))) refuse("record file changed");
			writing = true;
			writeAll(fd, separator);
			checkpoint("append-separator");
			writeAll(fd, entry);
			checkpoint("append-written");
			prepare();
			inspect(folder, path, fd, before.identity);
		} finally { closeSync(fd); }
		const after = readRecord(folder, path);
		if (!same(before.identity, after.identity) || !after.bytes.equals(expected)) refuse("append comparison failed");
	} catch (error) {
		if (!writing) throw error;
		throw new RecordWriteError("append could not be verified", "unknown",
			` Earlier bytes: ${before.bytes.length}. Separator bytes: ${separator.length}. Entry bytes: ${entry.length}.`);
	}
}

export function createRecord(folder: Folder, path: string, bytes: Buffer, prepare: () => void,
	checkpoint: RecordCheckpoint): void {
	if (recordExists(folder, path)) refuse("record already exists");
	const stage = join(folder.path, `.slate-log-${randomUUID()}.tmp`);
	let identity: BigIntStats | undefined;
	let publishing = false;
	try {
		folder.check();
		const fd = openSync(stage, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | flags, 0o600);
		try {
			identity = regular(fstatSync(fd, { bigint: true }));
			inspect(folder, stage, fd, identity);
			writeAll(fd, bytes);
		} finally { closeSync(fd); }
		checkpoint("create-ready");
		prepare();
		const ready = readRecord(folder, stage);
		if (!same(identity, ready.identity) || !bytes.equals(ready.bytes)) refuse("creation staging check failed");
		publishing = true;
		try { linkSync(stage, path); } catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			publishing = false;
			refuse("record already exists");
		}
		checkpoint("create-visible");
		folder.check();
		const staged = stat(stage), visible = stat(path);
		if (!staged?.isFile() || !visible?.isFile() || !same(identity, staged) || !same(identity, visible) ||
			staged.nlink !== 2n || visible.nlink !== 2n) refuse("record file changed");
		unlinkSync(stage);
		const after = readRecord(folder, path);
		if (!same(identity, after.identity) || !after.bytes.equals(bytes)) refuse("creation comparison failed");
	} catch (error) {
		if (publishing) throw new RecordWriteError("creation could not be verified", "unknown");
		if (identity) {
			folder.check();
			const staged = stat(stage);
			if (staged?.isFile() && staged.nlink === 1n && same(identity, staged)) unlinkSync(stage);
		}
		throw error;
	}
}
