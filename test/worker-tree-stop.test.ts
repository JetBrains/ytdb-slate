import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { createBashTool } from "@earendil-works/pi-coding-agent";
import test from "node:test";
import { createShellStop, readProcStat, stopShellTrees } from "../extension/worker-tree-stop.ts";

const live = (pid: number, parent: number) => ({ pid, parent, ended: false });
const replay = (rows: ReturnType<typeof live>[]) => () => rows;

test("Linux process rows use the last closing parenthesis and safe whole identifiers", () => {
  assert.deepEqual(readProcStat("27", "27 (a b ) ) c) S 25 21"), live(27, 25));
  assert.deepEqual(readProcStat("27", "27 (a) Z 25 21"), { ...live(27, 25), ended: true });
  for (const [pid, stat] of [["0", "0 (a) S 25 21"], ["1", "1 (a) S 25 21"],
    ["2", "2 (a) S 1 21"], ["2", "2 (a) S 0 21"], ["2", "2 (a) S 2.5 21"],
    ["2", "2 (a) S 9007199254740993 21"], ["2", "bad"], ["2", "3 (a) S 25 21"]] as const) {
    assert.equal(readProcStat(pid, stat), undefined, stat);
  }
});

test("one search closes two trees in depth order and leaves unrelated processes alone", () => {
  const own = process.pid;
  const initial = [live(100, own), live(101, own), live(102, 200), live(200, 100), live(300, own), live(301, 300)];
  let scans = 0;
  const signals: string[] = [];
  const complete = stopShellTrees(new Set([100, 101]), () => {
    scans++;
    return scans === 1 ? initial : [...initial, live(201, 101)];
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
      return [root, leaf];
    }, send, () => now), false);
    assert.deepEqual(signals, ["100:SIGSTOP", "101:SIGSTOP", "101:SIGKILL", "100:SIGKILL"]);
    signals.length = 0;
    assert.equal(stopShellTrees(new Set([100]), replay([root, leaf]), send), true);
    assert.deepEqual(signals, ["100:SIGSTOP", "101:SIGSTOP", "101:SIGKILL", "100:SIGKILL"]);
  });
}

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
