import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { readWorkflowRules } from "../verification/workflow-rule-reader.ts";

const A = "docs/a.md";
const B = "docs/b.md";
const begin = (id: string, deps = "") => `<!-- slate-rule: ${id}:begin deps:${deps ? ` ${deps}` : ""} -->\n`;
const end = (id: string) => `<!-- slate-rule: ${id}:end -->\n`;
const rule = (id: string, deps = "", body = "") => begin(id, deps) + body + end(id);

function fixture(t: TestContext, input: Record<string, string | Buffer> = {}) {
  const root = mkdtempSync(join(tmpdir(), "slate-workflow-rule-reader-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (args: string[], data?: string) => execFileSync("git", args, { cwd: root, encoding: "utf8", input: data });
  const write = (path: string, bytes: string | Buffer) => {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, bytes);
  };
  git(["init", "-q"]);
  for (const [path, bytes] of Object.entries(input)) write(path, bytes);
  if (Object.keys(input).length) git(["add", "-f", "--", ...Object.keys(input)]);
  return { root, write, git };
}

function expectFault(root: string, path: string, line: number, detail: RegExp) {
  assert.throws(() => readWorkflowRules(root), (error: Error) => {
    const [diagnostic = "", ...rest] = error.message.split("\n");
    assert.ok(diagnostic.startsWith(`${path}:${line}: `), error.message);
    assert.match(diagnostic, detail);
    assert.match(rest.join("\n"), /The orchestrator must ensure the workflow rule structure is valid\./);
    return true;
  });
}

test("selects only indexed workflow documents and reads their working copies", t => {
  const included = {
    [A]: rule("r-a"),
    "docs/nested/context-budget.MD": rule("r-nested"),
    "docs/blast-radius.md": rule("r-focus"),
    ".pi/issue-workflow.md": rule("r-issue"),
    ".pi/sub-issue-split.md": rule("r-split"),
    ".pi/review-perspectives/workflow-structure.md": rule("r-review"),
  };
  const malformed = "<!-- slate-rule: malformed -->\n";
  const { root, write } = fixture(t, {
    ...included,
    "docs/configuration.md": malformed,
    "docs/context-budget.md": malformed,
    "docs/model-routing.md": malformed,
    "docs/roadmap.md": malformed,
    "docs/safety-and-trust.md": malformed,
    "docs/workflow.txt": malformed,
    "docs-other/file.md": malformed,
    "README.md": malformed,
    ".pi/review-perspectives/another.md": malformed,
  });
  write("docs/untracked.md", malformed);
  write(A, rule("r-working", "r-split"));
  const { documents, rules } = readWorkflowRules(root);
  assert.deepEqual([...documents].sort(), Object.keys(included).sort());
  assert.deepEqual([...rules.keys()].sort(), ["r-focus", "r-issue", "r-nested", "r-review", "r-split", "r-working"]);
  assert.deepEqual(rules.get("r-working")?.dependencies, ["r-split"]);
  rmSync(join(root, A));
  expectFault(root, A, 1, /Cannot read workflow document/);
});

test("accepts both an empty selection and selected documents without rules", t => {
  const { root, write, git } = fixture(t);
  assert.deepEqual(readWorkflowRules(root), { documents: [], rules: new Map() });
  write(A, `Mention ${end("r-inline").trimEnd()} in this sentence.\n`);
  git(["add", "--", A]);
  assert.deepEqual(readWorkflowRules(root), { documents: [A], rules: new Map() });
});

test("rejects two index entries for one workflow document path", t => {
  const { root, git } = fixture(t, { [A]: "Text\n" });
  const blob = git(["rev-parse", `:${A}`]).trim();
  git(["update-index", "--index-info"], `0 ${"0".repeat(blob.length)}\t${A}\n100644 ${blob} 1\t${A}\n100644 ${blob} 2\t${A}\n`);
  expectFault(root, A, 1, /Duplicate or unmerged workflow document/);
});

test("reads fenced markers and preserves body bytes and line breaks", t => {
  const body = Buffer.concat([Buffer.from("Use a blue label.\rKeep it. \n"), Buffer.from([0xff, 0xc3, 0x0a])]);
  const lf = Buffer.concat([Buffer.from("```text\n" + begin("r-fenced")), body, Buffer.from(end("r-fenced") + "```\n")]);
  const { root, write } = fixture(t, { [A]: lf, [B]: rule("r-empty") + rule("r-blank", "", "\n") });
  const expected = { id: "r-fenced", body, path: A, line: 2, dependencies: [] };
  const first = readWorkflowRules(root);
  assert.deepEqual(first.rules.get("r-fenced"), expected);
  assert.deepEqual(first.rules.get("r-empty")?.body, Buffer.alloc(0));
  assert.deepEqual(first.rules.get("r-blank")?.body, Buffer.from("\n"));
  write(A, Buffer.from(lf.toString("latin1").replace(/\n/g, "\r\n"), "latin1"));
  assert.deepEqual(readWorkflowRules(root), first);
});

test("removes only the list wrapper spaces for different marker columns", t => {
  const source = `- ${begin("r-bullet")}  First line.\n    Extra indent.  \n \n\n  ${end("r-bullet")}` +
    `- Parent item\n\n  12. ${begin("r-nested")}      Use a green label.\n      ${end("r-nested")}` +
    `123456789) ${begin("r-ordered")}           Text.\n           ${end("r-ordered").trimEnd()}`;
  const { root } = fixture(t, { [A]: source });
  const { rules } = readWorkflowRules(root);
  assert.deepEqual([...rules.values()].map(r => [r.id, r.line, r.body.toString()]), [
    ["r-bullet", 1, "First line.\n  Extra indent.  \n \n\n"],
    ["r-nested", 9, "Use a green label.\n"],
    ["r-ordered", 12, "Text.\n"],
  ]);
});

test("keeps leading blank lines when the first list text line is aligned", t => {
  const { root } = fixture(t, { [A]: "- " + begin("r-a") + "\n  \t \n  Text.\n  " + end("r-a") });
  assert.deepEqual(readWorkflowRules(root).rules.get("r-a")?.body, Buffer.from("\n\t \nText.\n"));
});

test("accepts a list body without a text line", t => {
  const { root } = fixture(t, { [A]: "- " + begin("r-a") + "\n\t\n  " + end("r-a") });
  assert.deepEqual(readWorkflowRules(root).rules.get("r-a")?.body, Buffer.from("\n\t\n"));
});

const boundaries: readonly [string, string, number, RegExp][] = [
  ["wrong spacing", "<!--slate-rule: r-a:begin deps: -->", 2, /Malformed/],
  ["wrong separator", "<!-- slate-rule = r-a:begin deps: -->", 2, /Malformed/],
  ["bad identifier", begin("r--a"), 2, /Malformed/],
  ["bad dependency identifier", begin("r-a", "r-B"), 2, /Malformed/],
  ["space after comma", begin("r-a", "r-b, r-c"), 2, /Malformed/],
  ["trailing space", begin("r-a").trimEnd() + " ", 2, /Malformed/],
  ["lone carriage return on marker", end("r-a").trimEnd() + "\r", 2, /Malformed/],
  ["indent without list marker", "  " + begin("r-bad"), 2, /Malformed/],
  ["tab in list indentation", "\t- " + begin("r-a"), 2, /Malformed/],
  ["extra space after list marker", "*  " + begin("r-a"), 2, /Malformed/],
  ["oversize number marker", "1234567890. " + begin("r-a"), 2, /Malformed/],
  ["closing list marker", "- " + begin("r-a") + "- " + end("r-a"), 3, /Malformed/],
  ["closing column", "  12. " + begin("r-nested") + "      Text.\n       " + end("r-nested"), 4, /opening marker column/],
  ["first text column", "+ " + begin("r-a") + "   Text.\n  " + end("r-a"), 3, /First text line/],
  ["first text column after a blank line", "- " + begin("r-a") + "  \n   Text.\n  " + end("r-a"), 4, /First text line/],
  ["missing opener", end("r-a"), 2, /no opening marker/],
  ["missing closer", begin("r-a") + "Body\n", 2, /no closing marker/],
  ["mismatched closer", begin("r-a") + end("r-b"), 3, /r-b does not match r-a/],
  ["nested rules", begin("r-a") + rule("r-b") + end("r-a"), 3, /Nested or overlapping.*r-a/],
  ["overlapping rules", begin("r-a") + begin("r-b") + end("r-a") + end("r-b"), 3, /Nested or overlapping.*r-a/],
];

for (const [label, source, line, detail] of boundaries) {
  test(`rejects ${label} at its source line`, t => {
    const { root } = fixture(t, { [A]: "Outside\n" + source });
    expectFault(root, A, line, detail);
  });
}

const signedRule = "\ufeff" + rule("r-a");
const signedRule32 = Buffer.alloc(signedRule.length * 4);
for (let i = 0; i < signedRule.length; i++) signedRule32.writeUInt32LE(signedRule.charCodeAt(i), i * 4);
const signedDocuments = {
  "UTF-8": Buffer.from(signedRule, "utf8"),
  "UTF-16LE": Buffer.from(signedRule, "utf16le"),
  "UTF-16BE": Buffer.from(signedRule, "utf16le").swap16(),
  "UTF-32LE": signedRule32,
  "UTF-32BE": Buffer.from(signedRule32).swap32(),
};
for (const [encoding, source] of Object.entries(signedDocuments)) {
  test(`rejects a ${encoding} byte order mark at line one`, t => {
    const { root } = fixture(t, { [A]: source });
    expectFault(root, A, 1, /Byte order mark/);
  });
}

test("reports both locations for a repeated rule identifier", t => {
  const { root } = fixture(t, { [A]: "Outside\n" + rule("r-a"), [B]: rule("r-a") });
  expectFault(root, B, 1, /Duplicate rule identifier r-a.*docs\/a\.md:2/);
});

test("retains dependency order and rejects repeated entries before graph checks", t => {
  const { root, write } = fixture(t, { [A]: rule("r-a", "r-c,r-b"), [B]: rule("r-b") + rule("r-c", "r-b") });
  assert.deepEqual(readWorkflowRules(root).rules.get("r-a")?.dependencies, ["r-c", "r-b"]);
  write(A, "Outside\n" + rule("r-a", "r-missing,r-b,r-missing"));
  expectFault(root, A, 2, /Repeated dependency entry for r-a/);
  write(A, "Outside\n" + rule("r-a", "r-missing"));
  expectFault(root, A, 2, /Missing dependency target r-missing for r-a/);
});

test("reports the closing edge of a cycle across documents and of a self-dependency", t => {
  const { root, write } = fixture(t, { [A]: rule("r-a", "r-b"), [B]: "Outside\n" + rule("r-b", "r-a") });
  expectFault(root, B, 2, /Dependency cycle: r-a -> r-b -> r-a/);
  write(B, "Outside\n" + rule("r-b", "r-b"));
  expectFault(root, B, 2, /Dependency cycle: r-b -> r-b/);
});

test("compact rules keep source bytes and stop at empty lines, siblings and end of file", t => {
  const { root } = fixture(t, { [A]: Buffer.from([
    "Outside ::not-marked", "`::inline`", "::para Text:  ", " ", "\t", "More\rtext", "",
    "Outside", "- ::bullet First", "  + Nested", "  Extra  ", " ", "* ::next Next",
    "+ Unmarked", "  12) ::inner One", "      9. Nested", "  1. ::same Two",
    "1) ::outer Three", "1. Unmarked", "Outside", "123456789. ::last \xff",
  ].join("\r\n"), "latin1") });
  const { rules } = readWorkflowRules(root);
  assert.deepEqual([...rules.values()].map(r => [r.id, r.line, r.body, r.dependencies]), [
    ["para", 3, Buffer.from("Text:  \n \n\t\nMore\rtext\n"), []],
    ["bullet", 9, Buffer.from("First\n+ Nested\nExtra  \n \n"), []],
    ["next", 13, Buffer.from("Next\n"), []],
    ["inner", 15, Buffer.from("One\n9. Nested\n"), []],
    ["same", 17, Buffer.from("Two\n"), []],
    ["outer", 18, Buffer.from("Three\n"), []],
    ["last", 21, Buffer.from([255, 10]), []],
  ]);
});

test("tab columns end compact list rules without changing retained bytes", t => {
  const { root } = fixture(t, {
    [A]: "12345. Parent\n       - ::r-a First.\n\t\t - Child.\n\t   - Sibling.\n" +
      "       - ::r-b Second.\n     \t- Sibling.\n",
  });
  const { rules } = readWorkflowRules(root);
  assert.deepEqual(rules.get("r-a")?.body, Buffer.from("First.\n\t\t - Child.\n"));
  assert.deepEqual(rules.get("r-b")?.body, Buffer.from("Second.\n"));
});

test("accepted compact rules retain their document paths and line numbers", t => {
  const { root } = fixture(t, { [A]: "::r-a First.", [B]: "Outside.\n\n- ::r-b Second." });
  const { rules } = readWorkflowRules(root);
  assert.deepEqual([...rules.values()].map(({ id, path, line }) => [id, path, line]), [
    ["r-a", A, 1], ["r-b", B, 3],
  ]);
});

test("a compact list rule and a paired list rule supply the same body", t => {
  const continuation = "      Keep this.  \n \n";
  const { root, write } = fixture(t, {
    [A]: "  1. " + begin("r-a") + "     Use this.\n" + continuation + "     " + end("r-a"),
  });
  const expected = Buffer.from("Use this.\n Keep this.  \n \n");
  assert.deepEqual(readWorkflowRules(root).rules.get("r-a")?.body, expected);
  write(A, "  1. ::r-a Use this.\n" + continuation);
  assert.deepEqual(readWorkflowRules(root).rules.get("r-a")?.body, expected);
});

const compactFaults = [
  ["::r-a", 1], ["::r-a ", 1], ["::r-a  Text", 1], ["::r-a \tText", 1], ["::r-a \rText", 1],
  ["::r-A Text", 1], ["::r--a Text", 1], ["::r-a! Text", 1],
  [" ::r-a Text", 1], ["\t::r-a Text", 1], ["\t- ::r-a Text", 1],
  ["-::r-a Text", 1], ["+  ::r-a Text", 1], ["*\t::r-a Text", 1],
  ["1234567890. ::r-a Text", 1], ["- ::r-a One\n-::r-b Two", 2],
  ["```text\n  ::r-a Text\n```", 2],
] as const;
for (const [source, line] of compactFaults) {
  test(`rejects malformed compact source ${JSON.stringify(source)}`, t => {
    const { root } = fixture(t, { [A]: source });
    expectFault(root, A, line, /Malformed compact rule mark/);
  });
}

test("detects compact marks in fences and rejects duplicate identifiers across forms", t => {
  const { root, write } = fixture(t, { [A]: "```text\n::r-a Fenced\n\n```", [B]: rule("r-b") });
  assert.deepEqual(readWorkflowRules(root).rules.get("r-a")?.body, Buffer.from("Fenced\n"));
  write(B, rule("r-a"));
  expectFault(root, B, 1, /Duplicate rule identifier r-a.*docs\/a\.md:2/);
  write(A, rule("r-a"));
  write(B, "::r-a Duplicate");
  expectFault(root, B, 1, /Duplicate rule identifier r-a.*docs\/a\.md:1/);
});

test("rejects a second mark inside an open rule in either form", t => {
  const { root, write } = fixture(t, { [A]: "::r-a One\n::r-b Two" });
  for (const source of [
    "::r-a One\n::r-b Two", "- ::r-a One\n  - ::r-b Two",
    "::r-a One\n" + rule("r-b"), begin("r-a") + "::r-b Two\n" + end("r-a"),
    "::r-a One\n" + end("r-a"),
  ]) {
    write(A, source);
    expectFault(root, A, 2, /Nested or overlapping.*r-a/);
  }
});

test("the checkout has the expected compact rules and no paired candidates", () => {
  const root = process.cwd();
  // Document scope: docs/design-principles.md::dp-workflow-scope.
  const excluded = [
    "docs/configuration.md", "docs/context-budget.md", "docs/model-routing.md",
    "docs/roadmap.md", "docs/safety-and-trust.md",
  ];
  const projectFiles = [
    ".pi/issue-workflow.md", ".pi/sub-issue-split.md", ".pi/review-perspectives/workflow-structure.md",
  ];
  const indexed = execFileSync("git", ["ls-files", "--cached", "--full-name", "-z"],
    { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const expected = indexed.split("\0").filter(path => projectFiles.includes(path) ||
    (path.startsWith("docs/") && path.toLowerCase().endsWith(".md") && !excluded.includes(path)));
  const { documents, rules } = readWorkflowRules(root);
  assert.deepEqual([...documents].sort(), expected.sort());
  const roster = [
    ["docs/design-principles.md", [
      "dp-workflow-scope", "dp-rule-owner", "dp-rule-unit", "dp-rule-boundary", "dp-rule-rationale",
      "dp-rule-markers", "dp-rule-dependencies", "dp-rule-references", "dp-rule-concern",
      "dp-sentence-lines", "dp-workflow-tests", "dp-exact-tests", "dp-rule-hash-review",
    ]],
    [".pi/review-perspectives/workflow-structure.md", [
      "ws-review-trigger", "ws-review-evidence", "ws-review-compose", "ws-review-scope",
      "ws-review-reporting", "ws-review-criteria",
    ]],
    ["docs/diagram-rules.md", ["diagram-title", "diagram-arrows", "diagram-types", "diagram-size", "diagram-style"]],
    ["docs/maps.md", ["map-diagram-placement", "map-diagram-rules"]],
    ["docs/design-format.md", ["design-diagram-rules"]],
    ["docs/track-workflow.md", ["tw-diagram-rules"]],
  ] as const;
  const owners = roster.flatMap(([path, ids]) => ids.map(id => `${path}::${id}`)).sort();
  assert.equal(owners.length, 28);
  const compactOwners = expected.flatMap(path => {
    const lines = readFileSync(join(root, path), "latin1").split(/\r?\n/);
    assert.ok(lines.every(line => !/^[ \t]*(?:(?:[-+*]|\d+[.)])[ \t]*)?<!--[ \t]*slate-rule(?![a-zA-Z0-9_-])/.test(line)), path);
    return lines.flatMap(line => {
      const mark = /^::([a-z][a-z0-9-]*) \S/.exec(line);
      return mark ? [`${path}::${mark[1]}`] : [];
    });
  });
  assert.deepEqual(compactOwners.sort(), owners);
  assert.deepEqual([...rules].map(([id, { path }]) => `${path}::${id}`).sort(), owners);
});
