import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readdirSync, readFileSync,
	realpathSync, renameSync, unlinkSync, writeSync, type BigIntStats } from "node:fs";
import { basename, join } from "node:path";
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
export const RECORD_LINE_LIMIT = 4096;
export type RecordCheckpoint = (point: "append-ready" | "append-separator" | "append-written" |
	"status-stage-ready" | "create-ready" | "create-visible" | "replace-ready" | "replace-visible") => void;

const multipleNames = "record has multiple names, possibly due to interrupted creation";
const stagePrefix = (path: string) => `.slate-log-${basename(path)}-`;
const stageSuffix = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/u;

function regular(found: BigIntStats | undefined, links = 1n): BigIntStats {
	if (!found?.isFile()) throw new RecordWriteError("missing or unsafe record file");
	if (found.nlink !== links) refuse(multipleNames);
	return found;
}

function current(folder: Folder, path: string, links = 1n): BigIntStats {
	folder.check();
	return regular(stat(path), links);
}

export function recordExists(folder: Folder, path: string): boolean {
	folder.check();
	const found = stat(path);
	if (found) regular(found);
	folder.check();
	return found !== undefined;
}

function inspect(folder: Folder, path: string, fd: number, before: BigIntStats, links = 1n): BigIntStats {
	const held = regular(fstatSync(fd, { bigint: true }), links);
	if (!same(before, held) || !unchanged(held, current(folder, path, links))) refuse("record file changed");
	return held;
}

function readCheckedRecord(folder: Folder, path: string, links: bigint) {
	const identity = current(folder, path, links);
	const fd = openSync(path, constants.O_RDONLY | flags);
	let bytes: Buffer;
	try {
		if (!unchanged(identity, inspect(folder, path, fd, identity, links))) refuse("record file changed");
		bytes = readFileSync(fd);
		if (!unchanged(identity, inspect(folder, path, fd, identity, links)) || BigInt(bytes.length) !== identity.size) refuse("record file changed");
	} finally { closeSync(fd); }
	if (!unchanged(identity, current(folder, path, links))) refuse("record file changed");
	return { bytes, identity };
}

export function readRecord(folder: Folder, path: string) {
	return readCheckedRecord(folder, path, 1n);
}

export function recoverTrackLog(folder: Folder, path: string): void {
	recoverRecord(folder, path, "track log recovery could not be verified");
}

function recoverRecord(folder: Folder, path: string, failure: string): void {
	folder.check();
	const found = stat(path);
	if (!found?.isFile() || found.nlink === 1n) return;
	if (found.nlink !== 2n) refuse(multipleNames);
	const prefix = stagePrefix(path);
	const stages = readdirSync(folder.path)
		.filter(name => name.startsWith(prefix) && stageSuffix.test(name.slice(prefix.length)))
		.map(name => join(folder.path, name))
		.filter(stage => {
			const candidate = stat(stage);
			return candidate?.isFile() && candidate.nlink === 2n && same(found, candidate);
		});
	const stage = stages[0];
	if (stage === undefined || stages.length !== 1) throw new RecordWriteError(multipleNames);
	const before = readCheckedRecord(folder, path, 2n);
	if (!unchanged(found, before.identity)) refuse("record file changed");
	const staged = regular(stat(stage), 2n);
	if (!unchanged(before.identity, staged) || !unchanged(staged, current(folder, path, 2n))) refuse("record file changed");
	try {
		unlinkSync(stage);
		const after = readRecord(folder, path);
		if (!same(before.identity, after.identity) || !before.bytes.equals(after.bytes)) refuse("recovery comparison failed");
	} catch {
		throw new RecordWriteError(failure, "unknown");
	}
}

export function verifySource(folder: Folder, path: string, before: ReturnType<typeof readRecord>): void {
	const after = readRecord(folder, path);
	if (!unchanged(before.identity, after.identity) || !before.bytes.equals(after.bytes)) refuse("hash source changed");
}

export function distinctRecords(a: BigIntStats, b: BigIntStats): void {
	if (same(a, b)) refuse("hash source is the destination log");
}

function writeAll(fd: number, bytes: Buffer,
	write: (fd: number, bytes: Buffer, offset: number, length: number) => number = writeSync): void {
	let offset = 0;
	while (offset < bytes.length) {
		const count = write(fd, bytes, offset, bytes.length - offset);
		if (count <= 0) refuse("write made no progress");
		offset += count;
	}
}

export function appendRecord(folder: Folder, path: string, entry: Buffer, prepare: () => void,
	checkpoint: RecordCheckpoint): void {
	const before = readRecord(folder, path);
	const last = before.bytes.at(-1);
	const separator = Buffer.from(last === undefined || last === 10 ? "" : "\n");
	const expected = Buffer.concat([before.bytes, separator, entry]);
	let writing = false;
	const append = (fd: number, bytes: Buffer, offset: number, length: number) => {
		const earlierWrite = writing;
		writing = true;
		const count = writeSync(fd, bytes, offset, length);
		if (count === 0) writing = earlierWrite;
		return count;
	};
	try {
		const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | flags);
		try {
			checkpoint("append-ready");
			prepare();
			if (!unchanged(before.identity, inspect(folder, path, fd, before.identity))) refuse("record file changed");
			writeAll(fd, separator, append);
			checkpoint("append-separator");
			writeAll(fd, entry, append);
			checkpoint("append-written");
			inspect(folder, path, fd, before.identity);
		} finally { closeSync(fd); }
		const after = readRecord(folder, path);
		if (!same(before.identity, after.identity) || !after.bytes.equals(expected)) refuse("append comparison failed");
		prepare();
	} catch (error) {
		if (!writing) throw error;
		throw new RecordWriteError("append could not be verified", "unknown",
			` Earlier bytes: ${before.bytes.length}. Separator bytes: ${separator.length}. Entry bytes: ${entry.length}.`);
	}
}

export function createRecord(folder: Folder, path: string, bytes: Buffer, prepare: () => void,
	checkpoint: RecordCheckpoint): void {
	publishRecord(folder, path, bytes, prepare, checkpoint);
}

export function writeStatusRecord(folder: Folder, path: string, bytes: Buffer, prepare: () => void,
	checkpoint: RecordCheckpoint): void {
	recoverRecord(folder, path, "status recovery could not be verified");
	folder.check();
	const found = stat(path);
	const previous = found && regular(found);
	publishRecord(folder, path, bytes, prepare, checkpoint, { previous });
}

function publishRecord(folder: Folder, path: string, bytes: Buffer, prepare: () => void,
	checkpoint: RecordCheckpoint, status?: { previous: BigIntStats | undefined }): void {
	const previous = status?.previous;
	if (!previous && recordExists(folder, path)) refuse("record already exists");
	const stage = join(folder.path, `${stagePrefix(path)}${randomUUID()}.tmp`);
	let identity: BigIntStats | undefined;
	let publishing = false;
	let stageWriting = false;
	try {
		folder.check();
		const fd = openSync(stage, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | flags, 0o600);
		try {
			identity = regular(fstatSync(fd, { bigint: true }));
			if (status) checkpoint("status-stage-ready");
			inspect(folder, stage, fd, identity);
			writeAll(fd, bytes, status ? (target, data, offset, length) => {
				const earlierWrite = stageWriting;
				stageWriting = true;
				const count = writeSync(target, data, offset, length);
				if (count === 0) stageWriting = earlierWrite;
				return count;
			} : undefined);
		} finally { closeSync(fd); }
		stageWriting = false;
		checkpoint(previous ? "replace-ready" : "create-ready");
		prepare();
		const ready = readRecord(folder, stage);
		if (!same(identity, ready.identity) || !bytes.equals(ready.bytes)) refuse(previous ? "replacement staging check failed" : "creation staging check failed");
		if (previous) {
			if (!unchanged(previous, current(folder, path))) refuse("record file changed");
			publishing = true;
			renameSync(stage, path);
			checkpoint("replace-visible");
		} else {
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
		}
		const after = readRecord(folder, path);
		if (!same(identity, after.identity) || !after.bytes.equals(bytes)) refuse("publication comparison failed");
	} catch (error) {
		if (publishing) throw new RecordWriteError(previous ? "replacement could not be verified" : "creation could not be verified", "unknown");
		const primary = stageWriting ? new RecordWriteError("status staging could not be verified", "unknown") : error;
		if (identity) {
			try {
				folder.check();
				const staged = stat(stage);
				if (staged?.isFile() && staged.nlink === 1n && same(identity, staged)) unlinkSync(stage);
			} catch {
				const refusal = primary instanceof RecordWriteError ? primary : new RecordWriteError("record check failed");
				throw refusal.withFact(" A temporary file remains.");
			}
		}
		throw primary;
	}
}
