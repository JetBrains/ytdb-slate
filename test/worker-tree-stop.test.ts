import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { createBashTool } from "@earendil-works/pi-coding-agent";
import test from "node:test";
import { createShellStop, listProc, readProcStat, readPsListing, stopShellTrees } from "../extension/worker-tree-stop.ts";

const live = (pid: number, parent: number) => ({ pid, parent, ended: false });
const replay = (rows: ReturnType<typeof live>[]) => () => ({ rows, complete: true });

test("Linux process rows use the last closing parenthesis and safe whole identifiers", () => {
  assert.deepEqual(readProcStat("27", "27 (a b ) ) c) S 25 21"), live(27, 25));
  assert.deepEqual(readProcStat("27", "27 (a) Z 25 21"), { ...live(27, 25), ended: true });
  assert.deepEqual(readProcStat("2", "2 (a) S 1 21"), live(2, 1));
  assert.deepEqual(readProcStat("1", "1 (a) S 0 21"), live(1, 0));
  assert.deepEqual(readProcStat("0", "0 (a) S 0 21"), live(0, 0));
  for (const [pid, stat] of [["2", "2 (a) S 2.5 21"],
    ["2", "2 (a) S 9007199254740993 21"], ["2", "bad"], ["2", "3 (a) S 25 21"]] as const) {
    assert.equal(readProcStat(pid, stat), undefined, stat);
  }
});

test("The process listing keeps state words and rejects damaged rows", () => {
  const listing = "1 0 Ss\n204 33 R+\n206 33 ?\n207 33 ?E\n208 33 SXEs+\n209 33 SX\n213 33 X\n\n205 204 Zs\n";
  const rows = [live(1, 0), live(204, 33), live(206, 33), live(207, 33), live(208, 33),
    live(209, 33), live(213, 33), { ...live(205, 204), ended: true }];
  assert.deepEqual(readPsListing(listing, true), { rows, complete: true });
  for (const damaged of ["210 33", "211 xx S", "212 33 S extra", "9007199254740993 33 S"]) {
    assert.deepEqual(readPsListing(listing + damaged, true), { rows, complete: false }, damaged);
  }
});

test("A shell with a question mark in its state and its child receive signals", () => {
  const listing = () => readPsListing("100 99 ?E\n101 100 S\n102 99 ?\n", true);
  const signals: string[] = [];
  const complete = stopShellTrees(new Set([100]), listing,
    (pid, sig) => { signals.push(`${pid}:${sig}`); return true; }, () => 0, 99);
  assert.deepEqual(signals, ["100:SIGSTOP", "101:SIGSTOP", "101:SIGKILL", "100:SIGKILL"]);
  assert.equal(complete, true);
});

test("one search closes two trees in depth order and leaves unrelated processes alone", () => {
  const own = process.pid;
  const initial = [live(100, own), live(101, own), live(102, 200), live(200, 100), live(300, own), live(301, 300)];
  let scans = 0;
  const signals: string[] = [];
  const complete = stopShellTrees(new Set([100, 101]), () => {
    scans++;
    return { rows: scans === 1 ? initial : [...initial, live(201, 101)], complete: true };
  }, (pid, sig) => { signals.push(`${pid}:${sig}`); return true; });
  assert.equal(complete, true);
  assert.equal(scans, 3);
  assert.deepEqual(signals, [100, 101, 200, 102, 201].map(id => `${id}:SIGSTOP`)
    .concat([102, 200, 201, 100, 101].map(id => `${id}:SIGKILL`)));
});

test("an unrelated or ended shell receives no signal and does not protect other roots", () => {
  const signals: number[] = [];
  const good = live(100, process.pid), gone = { ...live(101, process.pid), ended: true };
  const record = (pid: number) => { signals.push(pid); return true; };
  assert.equal(stopShellTrees(new Set([100, 101, 102]), replay([good, gone, live(102, 77)]), record), false);
  assert.deepEqual(signals, [100, 100]);
  assert.equal(stopShellTrees(new Set([101]), replay([gone]), () => assert.fail("ended shell was signalled")), true);
});

for (const reason of ["expired", "unreadable"] as const) {
  test(`${reason} listing still ends every known member and the next stop can run`, () => {
    let now = 0, scans = 0;
    const root = live(100, process.pid), leaf = live(101, 100);
    const signals: string[] = [];
    const send = (pid: number, sig: string) => { signals.push(`${pid}:${sig}`); return true; };
    assert.equal(stopShellTrees(new Set([100]), () => {
      if (++scans === 2) {
        if (reason === "unreadable") throw new Error("listing failed");
        now = 1000;
      }
      return { rows: [root, leaf], complete: true };
    }, send, () => now), false);
    assert.deepEqual(signals, ["100:SIGSTOP", "101:SIGSTOP", "101:SIGKILL", "100:SIGKILL"]);
    signals.length = 0;
    assert.equal(stopShellTrees(new Set([100]), replay([root, leaf]), send), true);
    assert.deepEqual(signals, ["100:SIGSTOP", "101:SIGSTOP", "101:SIGKILL", "100:SIGKILL"]);
  });
}

test("Linux readers preserve partial rows and stop proven descendants when Pi is process 1", () => {
  const entries = () => ["1", "2", "3", "4", "5", "6", "7", "8"];
  const stat = (pid: string) => {
    if (pid === "4") throw Object.assign(Error(), { code: "EACCES" });
    if (pid === "5") throw Object.assign(Error(), { code: "ENOENT" });
    if (pid === "6") return "malformed";
    return `${pid} (test) ${pid === "3" ? "Z" : "S"} ${pid === "1" ? 0 : pid === "3" ? 2 : 1} 21`;
  };
  const rows = [live(1, 0), live(2, 1), { ...live(3, 2), ended: true }];
  assert.deepEqual(listProc(100, () => 0, () => entries().slice(0, 5), stat), { rows, complete: true });
  assert.deepEqual(listProc(100, () => 0, () => entries().slice(0, 7), stat), { rows: [...rows, live(7, 1)], complete: false });
  assert.deepEqual(readPsListing("1 0 S\n2 1 S\n3 2 Z+\nmalformed\n7 1 S\n", true), {
    rows: [...rows, live(7, 1)], complete: false,
  });
  let now = 0;
  const signals: string[] = [];
  assert.equal(stopShellTrees(new Set([2]), deadline => listProc(deadline, () => now, entries, pid => {
    if (pid === "7") now = deadline;
    return stat(pid);
  }), (pid, signal) => { signals.push(`${pid}:${signal}`); return true; }, () => now, 1), false);
  assert.deepEqual(signals, ["2:SIGSTOP", "3:SIGSTOP", "3:SIGKILL", "2:SIGKILL"]);
  assert.equal(stopShellTrees(new Set([0, 1, 2]), replay([...rows, live(7, 1)]),
    (pid) => { assert.ok(pid === 2 || pid === 3); return true; }, () => 0, 1), false);
});

test("tracking stays silent before spawn and warns once when a running shell cannot be identified", { timeout: 5000 }, async () => {
  let warnings = 0;
  const stop = createShellStop(() => warnings++);
  const before = new AbortController();
  await stop.run("before", before.signal, async () => { before.abort(); });
  assert.equal(warnings, 0);
  for (const name of ["one", "two"]) {
    const running = new AbortController();
    await stop.run(name, running.signal, async () => {
      running.signal.addEventListener("abort", () => {});
      running.abort();
    });
  }
  assert.equal(warnings, 1);
});

test("Pi adds its Bash abort listener in the same synchronous step as spawn", {
  timeout: 5000, skip: process.platform !== "linux" && process.platform !== "darwin",
}, async () => {
  const abort = new AbortController();
  const signal = abort.signal;
  const spawned = channel("child_process");
  let sameStep = false, captured = false;
  const onSpawn = () => { sameStep = true; queueMicrotask(() => { sameStep = false; }); };
  const add = signal.addEventListener;
  signal.addEventListener = (...args) => {
    if (args[0] === "abort") captured ||= sameStep;
    return add.apply(signal, args);
  };
  spawned.subscribe(onSpawn);
  try {
    await createBashTool(process.cwd()).execute("shell-probe", { command: "true", timeout: 1 }, signal);
    assert.equal(captured, true);
  } finally { spawned.unsubscribe(onSpawn); abort.abort(); }
});
