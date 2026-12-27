import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync, type ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { readdirSync, readFileSync } from "node:fs";

export const SHELL_STOP_WARNING = "slate: worker shell tree stop is incomplete. Processes of a cancelled command can still run.";
const STOP_MS = 1000;
type Row = { pid: number; parent: number; ended: boolean };
type Listing = { rows: Row[]; complete: boolean };

function row(pidText: string, parentText: string, state: string): Row | undefined {
	if (!/^\d+$/u.test(pidText) || !/^\d+$/u.test(parentText)) return;
	const pid = Number(pidText), parent = Number(parentText);
	if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(parent)) return;
	return { pid, parent, ended: state === "Z" || state === "X" };
}

export function readProcStat(pid: string, stat: string): Row | undefined {
	const end = stat.lastIndexOf(")");
	if (!stat.startsWith(`${pid} (`) || end < 0) return;
	const tail = /^ ([A-Za-z]) (\d+) /u.exec(stat.slice(end + 1));
	return tail ? row(pid, tail[2]!, tail[1]!) : undefined;
}

export function listProc(deadline: number, now = () => performance.now(),
	entries = () => readdirSync("/proc"), stat = (pid: string) => readFileSync(`/proc/${pid}/stat`, "utf8")): Listing {
	const rows: Row[] = [];
	let complete = true;
	for (const pid of entries()) {
		if (now() >= deadline) return { rows, complete: false };
		if (!/^\d+$/u.test(pid)) continue;
		try {
			const entry = readProcStat(pid, stat(pid));
			if (entry) rows.push(entry);
			else complete = false;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ESRCH" && code !== "EACCES" && code !== "EPERM") complete = false;
		}
	}
	return { rows, complete };
}

export function readPsListing(text: string, complete: boolean): Listing {
	const rows: Row[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		const fields = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/u.exec(line);
		const entry = fields && row(fields[1]!, fields[2]!, fields[3]!.startsWith("Z") ? "Z" : "");
		if (entry) rows.push(entry);
		else complete = false;
	}
	return { rows, complete };
}

function listProcesses(deadline: number): Listing {
	if (process.platform === "linux") return listProc(deadline);
	const timeout = Math.floor(deadline - performance.now());
	if (timeout < 1) return { rows: [], complete: false };
	// The state column distinguishes zombies that Node has not reaped yet.
	const scan = spawnSync("/bin/ps", ["-A", "-o", "pid=,ppid=,state="], { encoding: "utf8", timeout, killSignal: "SIGKILL" });
	const output = scan.stdout ?? "";
	const complete = !scan.error && scan.status === 0;
	return readPsListing(complete ? output : output.slice(0, output.lastIndexOf("\n") + 1), complete);
}

function send(pid: number, signal: NodeJS.Signals): boolean {
	try { process.kill(pid, signal); return true; }
	catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

export function stopShellTrees(roots: ReadonlySet<number>, list = listProcesses, signal = send,
	now = () => performance.now(), ownPid = process.pid): boolean {
	const deadline = now() + STOP_MS;
	const paused = new Map<number, number>();
	let complete = true, stable = false;
	try {
		for (let first = true; now() < deadline; first = false) {
			const listing = list(deadline);
			const rows = listing.rows;
			complete &&= listing.complete;
			if (first) {
				const byPid = new Map(rows.map(entry => [entry.pid, entry]));
				for (const pid of roots) {
					const entry = byPid.get(pid);
					if (entry?.ended) continue;
					if (pid <= 1 || pid === ownPid || entry?.parent !== ownPid) { complete = false; continue; }
					paused.set(pid, 0);
					if (!signal(pid, "SIGSTOP")) complete = false;
				}
			}
			const children = new Map<number, Row[]>();
			for (const entry of rows) {
				const siblings = children.get(entry.parent);
				if (siblings) siblings.push(entry);
				else children.set(entry.parent, [entry]);
			}
			const previous = paused.size;
			const queue = [...paused.keys()];
			for (const pid of queue) {
				for (const child of children.get(pid) ?? []) {
					if (child.pid <= 1 || child.pid === ownPid || roots.has(child.pid) || paused.has(child.pid)) continue;
					paused.set(child.pid, paused.get(pid)! + 1);
					queue.push(child.pid);
					if (!signal(child.pid, "SIGSTOP")) complete = false;
				}
			}
			if (!paused.size || (!first && previous === paused.size)) {
				stable = now() < deadline;
				break;
			}
		}
	} catch { complete = false; }
	finally {
		for (const [pid] of [...paused].sort((a, b) => b[1] - a[1])) {
			if (!signal(pid, "SIGKILL")) complete = false;
		}
	}
	return complete && stable;
}

type Shell = { owner: string; signal: AbortSignal; scriptEnd?: () => boolean; child?: ChildProcess };
const scope = new AsyncLocalStorage<Set<ChildProcess>>();
const spawned = channel("child_process");
const observe = (message: unknown) => {
	const current = scope.getStore();
	if (!current) return;
	const child = (message as { process: ChildProcess }).process;
	current.add(child);
	queueMicrotask(() => { current.delete(child); });
};
let observers = 0;

export function createShellStop(warn: () => void) {
	const shells = new Set<Shell>();
	let warned = false;
	const stop = (select: (shell: Shell) => boolean) => {
		const roots = new Set<number>();
		let missing = false;
		for (const shell of shells) {
			if (!select(shell)) continue;
			shells.delete(shell);
			const child = shell.child;
			if (!child) missing = true;
			else if (child.pid && child.exitCode === null && child.signalCode === null) roots.add(child.pid);
		}
		let complete = false;
		try { complete = roots.size === 0 || stopShellTrees(roots); }
		catch { /* A failed stop still hands cancellation to Pi. */ }
		finally {
			if (!warned && (missing || !complete)) { warned = true; warn(); }
		}
	};
	return {
		stopOwners: (owners: ReadonlySet<string>) => stop(shell => owners.has(shell.owner)),
		stopScriptEnd: (owner: string) => stop(shell => shell.owner === owner && shell.scriptEnd?.() === true),
		async run<T>(owner: string, signal: AbortSignal, run: () => Promise<T>, scriptEnd?: () => boolean): Promise<T> {
			const shell: Shell = { owner, signal, scriptEnd };
			const current = new Set<ChildProcess>();
			const add = signal.addEventListener, remove = signal.removeEventListener;
			const onAbort = () => stop(active => active.signal.aborted);
			add.call(signal, "abort", onAbort, { once: true });
			// Pi adds its abort listener in the same synchronous step that starts its shell.
			signal.addEventListener = (...args) => {
				if (args[0] === "abort") {
					shell.child = current.size === 1 ? current.values().next().value : undefined;
					shells.add(shell);
				}
				return add.apply(signal, args);
			};
			signal.removeEventListener = (...args) => {
				if (args[0] === "abort") shells.delete(shell);
				return remove.apply(signal, args);
			};
			if (++observers === 1) spawned.subscribe(observe);
			try { return await scope.run(current, run); }
			finally {
				if (--observers === 0) spawned.unsubscribe(observe);
				shells.delete(shell);
				remove.call(signal, "abort", onAbort);
				signal.addEventListener = add;
				signal.removeEventListener = remove;
			}
		},
	};
}
