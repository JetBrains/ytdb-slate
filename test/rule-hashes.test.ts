import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  symlinkSync, truncateSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { checkRuleHashes, updateRuleHashes } from "../verification/rule-hashes.ts";
import { readRuleStore, readWorkflowRules, readWorkflowRuleSources } from "../verification/workflow-rule-reader.ts";

const repo = fileURLToPath(new URL("../", import.meta.url));
const command = join(repo, "verification/update-rule-hashes.ts");
const runUpdate = (cwd: string, ...ids: string[]) => spawnSync(process.execPath, [command, ...ids],
  { cwd, encoding: "utf8", timeout: 5_000 });
function rejectsUpdate(root: string, ids: readonly string[], detail: RegExp): void {
  const result = runUpdate(root, ...ids);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, detail);
  assert.match(result.stderr, /^Actor: orchestrator$/m);
}
const store = (root: string) => join(root, "verification", "rule-hashes");
const entry = (root: string, id: string) => join(store(root), `rule-${id}.sha256`);
const opts = { timeout: 15_000 };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, timeout: 5_000 });
function fixture(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "slate-rule-hashes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, "init", "-q");
  return root;
}
function put(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
function doc(root: string, name: string, content: string | Buffer): void {
  const path = `docs/${name}.md`;
  put(join(root, path), content);
  git(root, "add", "--", path);
}
const begin = (id: string, deps = "") => `<!-- slate-rule: ${id}:begin deps:${deps && " " + deps} -->\n`;
const end = (id: string) => `<!-- slate-rule: ${id}:end -->\n`;
const rule = (id: string, body: string, deps = "") => begin(id, deps) + body + end(id);

// Python's JSON, Base64 and hash libraries produced these expected digests.
const hashes = {
  "r-a": "74ba3be9260611cabb98a63c9d59a63e82a416ea87fafff1fa8823fd4652a707",
  "r-b": "ea57f0b560d1757473f15d28f7e59107eab4890ccde1322a0c12cddc9ce65795",
  "r-c": "d7fa493b1991a81ef795c2fb198c3e74a231590923019317a005cc1a34649b5f",
  "r-d": "1e68a5a8c7643c059a7fdc2997a340da4414e2783f9f85bce3795112ad4c107d",
  "r-e": "9b86247d196afa587dcfb75b6648d30ea7af5a695900b4decb573a677ca70230",
};
const red = rule("r-a", "Use a red label.\n");
const e = rule("r-e", "E\n");
const b = rule("r-b", "B\n", "r-a");
const c = rule("r-c", "C\n", "r-a,r-b");
const d = rule("r-d", "D\n", "r-c");
const save = (root: string, id: keyof typeof hashes, newline = "\n") =>
  put(entry(root, id), hashes[id] + newline);
const actorSeparator = "\n\nActor: orchestrator\n\n";
const dutyId = "dp-rule-hash-review";
const currentDuty = (body: string) => `Current text of ${dutyId}:\n${body}`;
function assertReportEnd(message: string, footer: string): void {
  const start = message.indexOf(actorSeparator);
  assert.notEqual(start, -1, message);
  assert.equal(message.slice(start), actorSeparator + footer);
}
function rejects(root: string, ids: string[], detail?: RegExp,
  footer: string | null = `Missing duty rule: ${dutyId}`): string {
  let message = "";
  assert.throws(() => checkRuleHashes(root), (error: Error) => {
    message = error.message;
    if (footer === null) assert.ok(message.endsWith("\nActor: orchestrator"), message);
    else assertReportEnd(message, footer);
    assert.deepEqual([...message.matchAll(/^docs\/[^\n]+:\d+: (r-[a-z]+): /gm)].map(m => m[1]), ids);
    if (detail) assert.match(message, detail);
    return true;
  });
  return message;
}
function diamond(t: TestContext): string {
  const root = fixture(t);
  doc(root, "a", red + e);
  doc(root, "b", b + c + d);
  for (const id of ["r-a", "r-b", "r-c", "r-d", "r-e"] as const) save(root, id);
  checkRuleHashes(root);
  return root;
}

test("rule hashes: real checkout agrees with the store", opts, () => checkRuleHashes(repo));

test("real rules supply the duty in a comparison failure", opts, t => {
  const { documents } = readWorkflowRules(repo);
  const sources = documents.map(path => [path, readFileSync(join(repo, path))] as const);
  const opening = /<!-- slate-rule: ([a-z][a-z0-9-]*):begin deps:/;
  let hasRule = false;
  let duty: { path: string; line: number; body: string } | undefined;
  for (const [path, bytes] of sources) {
    const lines = bytes.toString("utf8").replaceAll("\r\n", "\n").split("\n");
    for (const [index, line] of lines.entries()) {
      const marker = opening.exec(line);
      if (!marker || !/^(?: *(?:[-+*]|\d+[.)]) )?$/.test(line.slice(0, marker.index))) continue;
      hasRule = true;
      if (marker[1] !== dutyId) continue;
      const indent = " ".repeat(marker.index);
      const closing = lines.indexOf(indent + end(dutyId).trimEnd(), index + 1);
      assert.notEqual(closing, -1, `Missing closing marker at ${path}:${index + 1}`);
      const body = lines.slice(index + 1, closing)
        .map(text => (text.startsWith(indent) ? text.slice(indent.length) : text) + "\n").join("");
      duty = { path, line: index + 1, body };
    }
  }
  if (!hasRule) return;
  assert.ok(duty, "The real workflow rules must include the hash review duty");
  const { path, line, body } = duty;
  assert.ok(body, "The real hash review duty must have a nonempty body");

  const root = fixture(t);
  for (const [sourcePath, bytes] of sources) put(join(root, sourcePath), bytes);
  git(root, "add", "--", ...documents);
  assert.throws(() => checkRuleHashes(root), (error: Error) => {
    assert.ok(error.message.split("\n").includes(
      `${path}:${line}: ${dutyId}: missing stored hash (rule-${dutyId}.sha256)`), error.message);
    assertReportEnd(error.message, currentDuty(body));
    return true;
  });
});

const dutyBody = "Check both labels.\nKeep the blue label.\n";
const dutyDigest = "3ab842c3baea7cc50c1b87c77f75ec61b5973c931c5161e4124ec77fe30806d1\n";
test("comparison failures print the validated duty and label its own mismatch", opts, t => {
  const root = fixture(t);
  doc(root, "a", red + rule(dutyId, dutyBody));
  put(entry(root, dutyId), dutyDigest);
  put(entry(root, "r-a"), "0".repeat(64) + "\n");
  rejects(root, ["r-a"], /^docs\/a\.md:1: r-a: stored SHA-256 does not match /m, dutyBody);

  save(root, "r-a");
  put(entry(root, dutyId), "0".repeat(64) + "\n");
  rejects(root, [], /^docs\/a\.md:4: dp-rule-hash-review: stored SHA-256 does not match /m,
    currentDuty(dutyBody));
});

test("a comparison failure preserves an actor line inside the confirmed duty", opts, t => {
  const root = fixture(t);
  const body = "Check both labels.\n\nActor: orchestrator\n\nKeep the blue label.\n";
  // Python produced this digest from the same format as the fixture digests above.
  const digest = "a88f4bf1096a8ba3847f608aabb29a96a0dfcff044aa95f9e1ed7995ff974eec";
  doc(root, "a", red + rule(dutyId, body));
  put(entry(root, dutyId), digest + "\n");
  save(root, "r-a");
  checkRuleHashes(root);

  put(entry(root, "r-a"), "0".repeat(64) + "\n");
  rejects(root, ["r-a"], /^docs\/a\.md:1: r-a: stored SHA-256 does not match /m, body);
});

test("a leftover-only failure prints the confirmed duty without a label", opts, t => {
  const root = fixture(t);
  doc(root, "a", rule(dutyId, dutyBody));
  put(entry(root, dutyId), dutyDigest);
  checkRuleHashes(root);
  save(root, "r-e");
  const message = rejects(root, [], undefined, dutyBody);
  assert.equal(message, join("verification", "rule-hashes", "rule-r-e.sha256") +
    ": leftover store entry for r-e" + actorSeparator + dutyBody);
});

for (const unreadable of [false, true]) {
  test(`a store ${unreadable ? "without read permission" : "that is a file"} labels the edited duty`, opts, t => {
    if (unreadable && process.getuid?.() === 0) {
      t.skip("User identifier 0 can list a directory without read permission");
      return;
    }
    const root = fixture(t);
    doc(root, "a", rule(dutyId, dutyBody));
    put(entry(root, dutyId), dutyDigest);
    checkRuleHashes(root);
    const edited = "Check the edited labels.\n";
    doc(root, "a", rule(dutyId, edited));
    if (unreadable) {
      chmodSync(store(root), 0o300);
      try {
        rejects(root, [], /^Error: EACCES[^\n]*scandir/m, currentDuty(edited));
      } finally {
        chmodSync(store(root), 0o700);
      }
    } else {
      rmSync(store(root), { recursive: true });
      put(store(root), "not a directory");
      rejects(root, [], /^Error: [^\n]+: expected a directory, not a link or other entry$/m, currentDuty(edited));
    }
  });
}

test("a missing entry with no duty rule reports one missing duty line", opts, t => {
  const root = fixture(t);
  doc(root, "a", red);
  const message = rejects(root, ["r-a"], /^docs\/a\.md:1: r-a: missing stored hash /m);
  assertReportEnd(message, "Missing duty rule: dp-rule-hash-review");
});

test("invalid structure reports the fault and repair without the duty", opts, t => {
  const root = fixture(t);
  doc(root, "a", rule("dp-rule-hash-review", "Check both labels.\n"));
  doc(root, "bad", begin("r-unclosed"));
  assert.equal(rejects(root, [], undefined, null), [
    "docs/bad.md:1: Rule r-unclosed has no closing marker",
    "The orchestrator must ensure the workflow rule structure is valid.",
    "Repair the rule structure before updating hashes.",
    "Actor: orchestrator",
  ].join("\n"));
});

test("a change reaches direct and indirect dependents and lists matching members", opts, t => {
  const root = diamond(t);
  doc(root, "b", b + rule("r-c", "Changed C\n", "r-a,r-b") + d);
  const message = rejects(root, ["r-c", "r-d"], /stored SHA-256 does not match/);
  assert.match(message, /docs\/b.md:4: r-c: [^\n]+\n  Current chain:\n    docs\/a.md:1: r-a\n    docs\/b.md:1: r-b\n    docs\/b.md:4: r-c\n/);
  doc(root, "b", b + c + d);
  doc(root, "a", rule("r-a", "Changed\n") + e);
  rejects(root, ["r-a", "r-b", "r-c", "r-d"]);
  updateRuleHashes(root, ["r-a"]);
  assert.equal(readFileSync(entry(root, "r-a"), "utf8"),
    "4a4adba7089516577dfbfb18f3375667cd424c40ff14e5458b46212f03b17733\n");
  assert.equal(readFileSync(entry(root, "r-d"), "utf8"), hashes["r-d"] + "\n");
  rejects(root, ["r-b", "r-c", "r-d"]);
});

test("shared members count once and a redundant edge still affects the hash", opts, t => {
  const root = diamond(t);
  for (const [deps, digest] of [
    ["r-b", "84ae301f6c364dfdfa31a8be51a69b4e0369522fce37581ef29af46cfb2ea71a"],
    ["r-a", "4d2cc2370d75a686cd2237ed0e2689ec77b045a59ed738ac96107718f4046a6f"],
  ]) {
    save(root, "r-c");
    doc(root, "b", b + rule("r-c", "C\n", deps) + d);
    rejects(root, ["r-c", "r-d"]);
    updateRuleHashes(root, ["r-c"]);
    assert.equal(readFileSync(entry(root, "r-c"), "utf8"), digest + "\n");
    rejects(root, ["r-d"]);
  }
});

test("locations, wrappers, dependency order, outside text and line endings do not affect hashes", opts, t => {
  const root = diamond(t);
  doc(root, "a", e);
  const list = "- " + begin("r-a") + "  Use a red label.\n  " + end("r-a");
  const moved = "\n" + b + rule("r-c", "C\n", "r-b,r-a") + d + list + "\nOutside.\n";
  doc(root, "b", moved);
  checkRuleHashes(root);
  doc(root, "b", moved.replaceAll("\n", "\r\n"));
  checkRuleHashes(root);
  save(root, "r-a", "\r\n");
  checkRuleHashes(root);
});

test("body bytes keep whitespace, lone carriage returns and undecodable bytes", opts, t => {
  const root = fixture(t);
  for (const [bytes, digest] of [
    [[], "2aa2ad3fadb8cee6bb18b618fb58f33bdac83362e3f5c57d0553922a19dd824e"],
    [[10], "20b8bb4b0175e8ee0c5a86ac78cb9cfe98ab2576c87f80b07b1a4e229eed8944"],
    [[120, 13, 255, 128, 32, 32, 10], "abe0291ddd3894b8edf03d88e3c88ae7e8028559a96570af1e5e40b43b3cc7c9"],
    [[120, 13, 255, 128, 32, 10], "d3d44084f959693f9a6f49e03386960f9b844af5be78a9b357559d81a878f066"],
  ] as const) {
    doc(root, "a", Buffer.concat([Buffer.from(begin("r-a")), Buffer.from(bytes), Buffer.from(end("r-a"))]));
    if (existsSync(entry(root, "r-a"))) rejects(root, ["r-a"], /does not match/);
    put(entry(root, "r-a"), digest + "\n");
    checkRuleHashes(root);
  }
});

test("store rejects missing, malformed, extra and nonregular entries and links", opts, t => {
  const root = fixture(t);
  checkRuleHashes(root);
  mkdirSync(store(root), { recursive: true });
  checkRuleHashes(root);
  save(root, "r-e");
  rejects(root, [], /rule-r-e\.sha256: leftover store entry for r-e/);
  doc(root, "a", "```text\n" + red + "```\n" + e);
  const wrongCase = join(store(root), "Rule-r-a.sha256");
  put(wrongCase, hashes["r-a"] + "\n");
  rejects(root, ["r-a"], /missing stored hash[\s\S]*Rule-r-a\.sha256: leftover/);
  rmSync(wrongCase);
  for (const text of ["", hashes["r-a"], hashes["r-a"] + "\n\n", hashes["r-a"].toUpperCase() + "\n", "bad\n"]) {
    put(entry(root, "r-a"), text);
    rejects(root, ["r-a"], /malformed stored hash/);
  }
  rmSync(entry(root, "r-a"));
  mkdirSync(entry(root, "r-a"));
  rejects(root, ["r-a"], /expected a regular file/);
  assert.throws(() => updateRuleHashes(root, ["r-a"]), /unsafe hash destination/);
  rmSync(entry(root, "r-a"), { recursive: true });
  symlinkSync(entry(root, "r-e"), entry(root, "r-a"), "file");
  rejects(root, ["r-a"], /expected a regular file/);
  put(entry(root, "r-e"), "unchanged\n");
  assert.throws(() => updateRuleHashes(root, ["r-e", "r-a"]), /unsafe hash destination/);
  assert.equal(readFileSync(entry(root, "r-e"), "utf8"), "unchanged\n");
});

test("store directory errors do not act like an empty store", opts, t => {
  const root = fixture(t);
  put(store(root), "not a directory");
  rejects(root, [], /expected a directory/);
  rmSync(store(root));
  mkdirSync(join(root, "elsewhere"));
  symlinkSync(join(root, "elsewhere"), store(root), "junction");
  doc(root, "a", red);
  rejects(root, [], /expected a directory/);
  assert.throws(() => updateRuleHashes(root, ["r-a"]), /expected a directory/);
  assert.deepEqual(readdirSync(join(root, "elsewhere")), []);
});

for (const hasRule of [true, false]) {
  test(`unreadable store refuses check and update with ${hasRule ? "one rule" : "zero rules"}`, opts, t => {
    if (process.getuid?.() === 0) {
      t.skip("User identifier 0 can list a directory without read permission");
      return;
    }
    const root = fixture(t);
    doc(root, "a", hasRule ? red : "No rules\n");
    mkdirSync(store(root), { recursive: true });
    const stale = hashes["r-e"] + "\n";
    if (hasRule) put(entry(root, "r-a"), stale);
    chmodSync(store(root), 0o300);
    try {
      rejects(root, [], /EACCES[^\n]*scandir/);
      rejectsUpdate(root, ["r-a"], /EACCES[^\n]*scandir/);
    } finally {
      chmodSync(store(root), 0o700);
    }
    assert.deepEqual(readdirSync(store(root)), hasRule ? ["rule-r-a.sha256"] : []);
    if (hasRule) assert.equal(readFileSync(entry(root, "r-a"), "utf8"), stale);
  });
}

test("interrupted update reports the empty and stale entries before recovery", opts, t => {
  const root = fixture(t);
  doc(root, "a", red + b + c);
  for (const id of ["r-a", "r-b", "r-c"] as const) save(root, id);
  checkRuleHashes(root);
  doc(root, "a", rule("r-a", "Changed\n") + b + c);
  rejects(root, ["r-a", "r-b", "r-c"], /stored SHA-256 does not match/);
  updateRuleHashes(root, ["r-a"]);
  truncateSync(entry(root, "r-b"), 0);
  const message = rejects(root, ["r-b", "r-c"]);
  assert.match(message, /^docs\/a\.md:4: r-b: malformed stored hash \(rule-r-b\.sha256\)$/m);
  assert.match(message, /^docs\/a\.md:7: r-c: stored SHA-256 does not match \(rule-r-c\.sha256\)$/m);
  updateRuleHashes(root, ["r-b", "r-c"]);
  checkRuleHashes(root);
});

test("update refuses a hard link before writing any named entry", opts, t => {
  const root = fixture(t);
  doc(root, "a", red + b + e);
  save(root, "r-b");
  linkSync(entry(root, "r-b"), entry(root, "r-a"));
  put(entry(root, "r-e"), "unchanged\n");
  rejectsUpdate(root, ["r-e", "r-a"], /rule-r-a\.sha256: unsafe hash destination/);
  for (const id of ["r-a", "r-b"]) {
    assert.deepEqual(readFileSync(entry(root, id)), Buffer.from(hashes["r-b"] + "\n"));
  }
  assert.equal(readFileSync(entry(root, "r-e"), "utf8"), "unchanged\n");
});

test("merged documents use the union of parent entries and still require new entries", opts, t => {
  const left = fixture(t);
  doc(left, "a", red);
  save(left, "r-a");
  checkRuleHashes(left);
  const right = fixture(t);
  doc(right, "e", e);
  save(right, "r-e");
  checkRuleHashes(right);
  const merged = fixture(t);
  for (const [parent, name, id] of [[left, "a", "r-a"], [right, "e", "r-e"]] as const) {
    doc(merged, name, readFileSync(join(parent, "docs", name + ".md")));
    put(entry(merged, id), readFileSync(entry(parent, id)));
  }
  checkRuleHashes(merged);
  doc(merged, "b", b);
  rejects(merged, ["r-b"], /missing stored hash/);
});

test("command validates the whole request and writes only named entries", opts, t => {
  const root = fixture(t);
  doc(root, "a", red + b + e);
  put(entry(root, "r-e"), "keep this entry\n");
  for (const [ids, detail] of [
    [[], /at least one/], [["r-a", "--all"], /Invalid/], [["r-a", "../bad"], /Invalid/],
    [["r-a", "r-a\n"], /Invalid/], [["r-a", "r-a"], /Duplicate/], [["r-a", "r-no"], /Unknown/],
  ] as const) {
    rejectsUpdate(root, ids, detail);
    assert.deepEqual(readdirSync(store(root)), ["rule-r-e.sha256"]);
  }
  doc(root, "bad", begin("r-unclosed"));
  rejectsUpdate(root, ["r-a"], /Rule r-unclosed has no closing marker/);
  rejects(root, [], /docs\/bad.md:1: Rule r-unclosed has no closing marker[\s\S]*Repair the rule structure/, null);
  assert.deepEqual(readdirSync(store(root)), ["rule-r-e.sha256"]);
  doc(root, "bad", "No rules\n");
  const created = runUpdate(root, "r-a", "r-b");
  assert.equal(created.status, 0, created.stderr);
  for (const id of ["r-a", "r-b"] as const) {
    assert.deepEqual(readFileSync(entry(root, id)), Buffer.from(hashes[id] + "\n"));
  }
  put(entry(root, "r-a"), "malformed content to replace\n");
  const replaced = runUpdate(root, "r-a");
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.equal(readFileSync(entry(root, "r-a"), "utf8"), hashes["r-a"] + "\n");
  assert.equal(readFileSync(entry(root, "r-e"), "utf8"), "keep this entry\n");
  assert.deepEqual(readdirSync(store(root)).sort(), ["rule-r-a.sha256", "rule-r-b.sha256", "rule-r-e.sha256"]);
});

const depsEntry = (root: string, id: string) => join(store(root), `rule-${id}.deps`);
function stageList(root: string, name: string, text: string): void {
  const path = "verification/rule-hashes/" + name;
  put(join(root, path), text);
  git(root, "add", "--", path);
}

function rejectsWithoutNamedWrites(root: string, staleId: string, detail: RegExp): void {
  const stale = Buffer.from(hashes["r-e"] + "\n");
  put(entry(root, staleId), stale);
  rmSync(entry(root, "r-e"), { force: true });
  rejectsUpdate(root, ["r-e", staleId], detail);
  assert.equal(existsSync(entry(root, "r-e")), false);
  assert.deepEqual(readFileSync(entry(root, staleId)), stale);
}

function compactDiamond(t: TestContext): string {
  const root = fixture(t);
  doc(root, "a", "::r-a Use a red label.\n\n::r-e E");
  doc(root, "b", "- ::r-b B\n- ::r-c C\n- ::r-d D");
  stageList(root, "rule-r-b.deps", "r-a\n");
  stageList(root, "rule-r-c.deps", "r-b\r\nr-a\r\n");
  stageList(root, "rule-r-d.deps", "r-c\n");
  for (const id of Object.keys(hashes) as (keyof typeof hashes)[]) save(root, id);
  return root;
}

test("compact lists supply the same chains and only named hashes change on update", opts, t => {
  const root = compactDiamond(t);
  checkRuleHashes(root);
  const { rules } = readWorkflowRules(root);
  assert.deepEqual(rules.get("r-a")?.dependencies, []);
  assert.deepEqual(rules.get("r-c")?.dependencies, ["r-b", "r-a"]);

  put(depsEntry(root, "r-c"), "r-b\n");
  const indexed = git(root, "show", ":verification/rule-hashes/rule-r-c.deps");
  assert.equal(indexed.toString().replaceAll("\r\n", "\n"), "r-b\nr-a\n");
  assert.deepEqual(readWorkflowRules(root).rules.get("r-c")?.dependencies, ["r-b"]);
  rejects(root, ["r-c", "r-d"], /stored SHA-256 does not match/);
  const untouched = readdirSync(store(root)).filter(name => name !== "rule-r-c.sha256")
    .map(name => [name, readFileSync(join(store(root), name))] as const);
  const result = runUpdate(root, "r-c");
  assert.equal(result.status, 0, result.stderr);
  assert.notDeepEqual(readFileSync(entry(root, "r-c")), Buffer.from(hashes["r-c"] + "\n"));
  rejects(root, ["r-d"]);
  assert.deepEqual(readdirSync(store(root)).sort(), [...untouched.map(([name]) => name), "rule-r-c.sha256"].sort());
  for (const [name, bytes] of untouched) assert.deepEqual(readFileSync(join(store(root), name)), bytes);
});

test("paired and compact rules can depend on each other through their own sources", opts, t => {
  const root = fixture(t);
  doc(root, "a", red + "::r-b B\n\n" + c);
  stageList(root, "rule-r-b.deps", "r-a\n");
  for (const id of ["r-a", "r-b", "r-c"] as const) save(root, id);
  checkRuleHashes(root);
});

test("deleting a dependency list changes its owner and dependent chains", opts, t => {
  const root = compactDiamond(t);
  checkRuleHashes(root);
  rmSync(depsEntry(root, "r-c"));
  assert.deepEqual(readWorkflowRules(root).rules.get("r-c")?.dependencies, []);
  rejects(root, ["r-c", "r-d"], /stored SHA-256 does not match/);
});

test("rejects an untracked dependency list before any named hash write", opts, t => {
  const root = fixture(t);
  doc(root, "a", "::r-a Use a red label.\n\n::r-b B\n\n::r-e E");
  put(depsEntry(root, "r-b"), "r-a\n");
  save(root, "r-a");
  save(root, "r-b");
  save(root, "r-e");
  const detail = /verification\/rule-hashes\/rule-r-b\.deps:1: Dependency list is not in the Git index/;
  rejects(root, [], detail, null);
  rejectsWithoutNamedWrites(root, "r-b", detail);
});

for (const name of ["rule-R-b.deps", "rule-r-b.DEPS", "notes.deps"]) {
  test("rejects unused list name " + name + " before any named hash write", opts, t => {
    const root = compactDiamond(t);
    git(root, "rm", "-f", "--", "verification/rule-hashes/rule-r-b.deps");
    stageList(root, name, "r-a\n");
    const report = rejects(root, ["r-b", "r-c", "r-d"]);
    assert.ok(report.includes(name + ": leftover store entry"), report);
    rejectsWithoutNamedWrites(root, "r-b", /leftover store entry/);
  });
}

test("resolves dependencies twice without changing the entry set", opts, t => {
  const root = compactDiamond(t);
  const { names } = readRuleStore(root);
  const original = new Set(names);
  const { resolveDependencies } = readWorkflowRuleSources(root);
  const first = resolveDependencies(names);
  assert.deepEqual(resolveDependencies(names), first);
  assert.deepEqual(names, original);
  assert.deepEqual(first.rules.get("r-b")?.dependencies, ["r-a"]);
});

test("classifies orphan lists and unknown store names as leftovers", opts, t => {
  const root = compactDiamond(t);
  stageList(root, "rule-r-orphan.deps", "r-a\n");
  stageList(root, "rule-R-x.deps", "r-a\n");
  put(join(store(root), "notes"), "Keep this.\n");
  const report = rejects(root, []);
  for (const name of ["rule-r-orphan.deps", "rule-R-x.deps", "notes"]) {
    assert.ok(report.includes(name + ": leftover store entry"), report);
  }
  rejectsWithoutNamedWrites(root, "r-a", /rule-r-orphan\.deps: leftover store entry/);
});

test("a list for a paired rule cannot replace or repeat its inline dependencies", opts, t => {
  const root = diamond(t);
  for (const text of ["r-a\n", "r-e\n"]) {
    stageList(root, "rule-r-b.deps", text);
    rejects(root, [], /rule-r-b\.deps:1: Dependency list for paired rule r-b/, null);
    rejectsWithoutNamedWrites(root, "r-b", /Dependency list for paired rule r-b/);
  }
});

test("invalid dependency input prevents creation and replacement of named hashes", opts, t => {
  const root = compactDiamond(t);
  const existing = entry(root, "r-a");
  const absent = entry(root, "r-e");
  put(existing, "unchanged\n");
  rmSync(absent);
  for (const [text, detail] of [
    ["", /rule-r-b\.deps:1: Empty dependency list for r-b/],
    ["r-a", /rule-r-b\.deps:1: Missing final line break/],
    ["r-a\n\n", /rule-r-b\.deps:2: Invalid dependency identifier/],
    [" r-a\n", /rule-r-b\.deps:1: Invalid dependency identifier/],
    ["r-a \n", /rule-r-b\.deps:1: Invalid dependency identifier/],
    ["R-a\n", /rule-r-b\.deps:1: Invalid dependency identifier/],
    ["r-a\r\r\n", /rule-r-b\.deps:1: Invalid dependency identifier/],
    ["r-a\nr-a\n", /rule-r-b\.deps:2: Repeated dependency entry r-a for r-b/],
    ["r-missing\n", /Missing dependency target r-missing for r-b/],
    ["r-c\n", /Dependency cycle: r-b -> r-c -> r-b/],
  ] as const) {
    put(depsEntry(root, "r-b"), text);
    rejects(root, [], detail, null);
    rejectsUpdate(root, ["r-e", "r-a"], detail);
    assert.equal(readFileSync(existing, "utf8"), "unchanged\n");
    assert.equal(existsSync(absent), false);
  }
});

test("a dependency list cannot be a link or a directory", opts, t => {
  const root = compactDiamond(t);
  const list = depsEntry(root, "r-b");
  rmSync(list);
  symlinkSync(depsEntry(root, "r-d"), list, "file");
  rejects(root, [], /rule-r-b\.deps:1: Expected a regular dependency file/, null);
  rejectsWithoutNamedWrites(root, "r-b", /Expected a regular dependency file/);
  rmSync(list);
  mkdirSync(list);
  rejects(root, [], /rule-r-b\.deps:1: Expected a regular dependency file/, null);
  rejectsWithoutNamedWrites(root, "r-b", /Expected a regular dependency file/);
});

test("a single command argument leaves absent and stale dependent entries alone", opts, t => {
  const root = fixture(t);
  doc(root, "a", red + b + c);
  const stale = Buffer.from(hashes["r-e"] + "\n");
  put(entry(root, "r-c"), stale);

  const result = runUpdate(root, "r-a");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(entry(root, "r-a")), Buffer.from(hashes["r-a"] + "\n"));
  assert.deepEqual(readdirSync(store(root)).sort(), ["rule-r-a.sha256", "rule-r-c.sha256"]);
  assert.deepEqual(readFileSync(entry(root, "r-c")), stale);
});
