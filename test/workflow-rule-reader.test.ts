import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { readWorkflowRules } from "../verification/workflow-rule-reader.ts";

const A = "docs/a.md";
const B = "docs/b.md";
const rule = (id: string) => `::${id} Text.\n\n`;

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
  const malformed = "::missing-text\n";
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
  write(A, rule("r-working"));
  const { documents, rules } = readWorkflowRules(root);
  assert.deepEqual([...documents].sort(), Object.keys(included).sort());
  assert.deepEqual([...rules.keys()].sort(), ["r-focus", "r-issue", "r-nested", "r-review", "r-split", "r-working"]);
  rmSync(join(root, A));
  expectFault(root, A, 1, /Cannot read workflow document/);
});

test("accepts both an empty selection and selected documents without rules", t => {
  const { root, write, git } = fixture(t);
  assert.deepEqual(readWorkflowRules(root), { documents: [], rules: new Map() });
  write(A, "Unmarked text.\n");
  git(["add", "--", A]);
  assert.deepEqual(readWorkflowRules(root), { documents: [A], rules: new Map() });
});

test("requires the checkout root", t => {
  const { root } = fixture(t, { [A]: rule("r-a") });
  expectFault(join(root, "docs"), ".", 1, /^\.:1: Error: Run the workflow rule reader from the checkout root$/);
});

test("reports the exact structure fault in the second document", t => {
  const { root } = fixture(t, { [A]: rule("r-a"), [B]: "::r-no-text\n" });
  assert.throws(() => readWorkflowRules(root), {
    message: `${B}:1: Malformed compact rule mark\nThe orchestrator must ensure the workflow rule structure is valid.`,
  });
});

test("rejects two index entries for one workflow document path", t => {
  const { root, git } = fixture(t, { [A]: "Text\n" });
  const blob = git(["rev-parse", `:${A}`]).trim();
  git(["update-index", "--index-info"], `0 ${"0".repeat(blob.length)}\t${A}\n100644 ${blob} 1\t${A}\n100644 ${blob} 2\t${A}\n`);
  expectFault(root, A, 1, /Duplicate or unmerged workflow document/);
});

test("reads fenced marks and preserves body bytes and line breaks", t => {
  const body = Buffer.from("Use a blue label.\rKeep it. \n\xff\xc3\x80\n", "latin1");
  const lf = Buffer.concat([Buffer.from("```text\n::r-fenced "), body, Buffer.from("\n```\n")]);
  const { root, write } = fixture(t, { [A]: lf });
  const expected = { id: "r-fenced", body, path: A, line: 2 };
  assert.deepEqual(readWorkflowRules(root).rules.get("r-fenced"), expected);
  write(A, Buffer.from(lf.toString("latin1").replace(/\n/g, "\r\n"), "latin1"));
  assert.deepEqual(readWorkflowRules(root).rules.get("r-fenced"), expected);
});

const oldComments = [
  ["opening", "<!-- slate-rule: r-old:begin deps: -->", 1],
  ["closing", "<!-- slate-rule: r-old:end -->", 1],
  ["malformed", "\t<!--slate-rule = invalid -->", 1],
  ["malformed with list wrapper", "1234567890.<!-- slate-rule: malformed -->", 1],
  ["before a compact rule", "<!-- slate-rule: r-old:end -->\n::r-a Text.", 1],
  ["after a compact list rule", "- ::r-a Text.\n- <!-- slate-rule: r-old:begin deps: -->", 2],
  ["inside a compact rule", "::r-a Text.\n<!-- slate-rule: r-old:end -->\nMore.", 2],
  ["inside a compact list rule", "- ::r-a Text.\n  + <!-- slate-rule: r-old:begin deps: -->", 2],
] as const;
for (const [label, source, line] of oldComments) {
  test(`rejects old rule comment: ${label}`, t => {
    const { root } = fixture(t, { [A]: source });
    expectFault(root, A, line, /The old rule comment form is no longer accepted/);
  });
}

test("keeps inline mentions and unrelated comments as ordinary text", t => {
  const { root } = fixture(t, {
    [A]: "::r-a Text.\nMention <!-- slate-rule: r-old:end --> here.\n<!-- other comment -->\n<!-- slate-rule-note -->\n",
  });
  assert.deepEqual(readWorkflowRules(root).rules.get("r-a")?.body,
    Buffer.from("Text.\nMention <!-- slate-rule: r-old:end --> here.\n<!-- other comment -->\n<!-- slate-rule-note -->\n"));
});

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

test("compact rules keep source bytes and stop at empty lines, siblings and end of file", t => {
  const { root } = fixture(t, { [A]: Buffer.from([
    "Outside ::not-marked", "`::inline`", "::para Text:  ", " ", "\t", "More\rtext", "",
    "Outside", "- ::bullet First", "  + Nested", "    Extra  ", "  \t ", " ", "* ::next Next",
    "+ Unmarked", "  12) ::inner One", "      9. Nested", "  1. ::same Two",
    "1) ::outer Three", "1. Unmarked", "Outside", "123456789. ::last \xff",
  ].join("\r\n"), "latin1") });
  const { rules } = readWorkflowRules(root);
  assert.deepEqual([...rules.values()].map(r => [r.id, r.line, r.body]), [
    ["para", 3, Buffer.from("Text:  \n \n\t\nMore\rtext\n")],
    ["bullet", 9, Buffer.from("First\n+ Nested\n  Extra  \n\t \n \n")],
    ["next", 14, Buffer.from("Next\n")],
    ["inner", 16, Buffer.from("One\n9. Nested\n")],
    ["same", 18, Buffer.from("Two\n")],
    ["outer", 19, Buffer.from("Three\n")],
    ["last", 22, Buffer.from([255, 10])],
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

test("rejects a second mark inside an open rule", t => {
  const { root, write } = fixture(t, { [A]: "::r-a One\n::r-b Two" });
  expectFault(root, A, 2, /Nested or overlapping.*r-a/);
  write(A, "- ::r-a One\n  - ::r-b Two");
  expectFault(root, A, 2, /Nested or overlapping.*r-a/);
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
      "dp-rule-markers", "dp-rule-references", "dp-rule-concern", "dp-sentence-lines",
      "dp-workflow-tests", "dp-exact-tests", "dp-workflow-consistency",
      "dp-separation-scope", "dp-worker-instructions", "dp-rare-procedures", "dp-separation-safeguards",
      "dp-need-scope", "dp-line-need", "dp-line-content", "dp-line-once", "dp-rule-steps", "dp-failure-note",
    ]],
    [".pi/review-perspectives/workflow-structure.md", [
      "ws-review-trigger", "ws-review-evidence", "ws-review-compose", "ws-review-scope",
      "ws-review-reporting", "ws-review-criteria",
    ]],
    ["docs/diagram-rules.md", ["diagram-title", "diagram-arrows", "diagram-types", "diagram-size", "diagram-style"]],
    ["docs/failed-implementation.md", ["fi-failure-count", "fi-investigation", "fi-sequence", "fi-limits", "fi-later"]],
    ["docs/maps.md", ["map-diagram-placement", "map-diagram-rules", "map-reader"]],
    ["docs/design-format.md", [
      "design-diagram-rules", "design-alternatives", "design-goal-boundary", "design-reader", "design-report-changes",
    ]],
    ["docs/track-workflow.md", [
      "tw-no-area-category", "tw-routing-advice-order", "tw-worker-read", "tw-forms", "tw-diagram-rules", "tw-design-presentation", "tw-subject-explanation", "tw-subject-comparison",
      "tw-explanation-rule", "tw-candidate-replacement", "tw-user-request", "tw-record-disclosure", "tw-record-request", "tw-change-close", "tw-archive-offer", "tw-current-duties", "tw-current-writer-rules", "tw-boundary-route", "tw-boundary-gate", "tw-boundary-record", "tw-boundary-proof",
    ]],
    ["docs/change-records.md", ["records-lasting-write", "records-lasting-write-task", "records-finish", "records-lasting-write-privacy"]],
    ["docs/review-write-scope.md", ["review-write-scope", "gate-missing-run"]],
    ["docs/delivery-packages.md", ["pkg-reference-privacy"]],
    ["docs/recursive-workflow.md", ["recursive-acceptance-references"]],
    ["docs/user-notes.md", ["notes-package-references", "un-escalation-wording"]],
    ["docs/writing-guidance.md", ["writing-internal-scope"]],
  ] as const;
  const owners = roster.flatMap(([path, ids]) => ids.map(id => `${path}::${id}`)).sort();
  assert.equal(owners.length, 78);
  const compactOwners = expected.flatMap(path => {
    const lines = readFileSync(join(root, path), "latin1").split(/\r?\n/);
    assert.ok(lines.every(line => !/^[ \t]*(?:(?:[-+*]|\d+[.)])[ \t]*)?<!--[ \t]*slate-rule(?![a-zA-Z0-9_-])/.test(line)), path);
    return lines.flatMap(line => {
      const mark = /^(?: *(?:[-+*]|\d{1,9}[.)]) )?::([a-z][a-z0-9-]*) \S/.exec(line);
      return mark ? [`${path}::${mark[1]}`] : [];
    });
  });
  assert.deepEqual(compactOwners.sort(), owners);
  assert.deepEqual([...rules].map(([id, { path }]) => `${path}::${id}`).sort(), owners);
});

test("the separation, routing, and changed review rules match their exact text", () => {
  const { rules } = readWorkflowRules(process.cwd());
  const expected = {
    "dp-separation-scope": "81ccf651db700f1ee591e4bf422f12354841496136d3b989f6a0e13526230442",
    "fi-failure-count": "f0c8361e1e9a38b203ee8c69a307e6fbc6c82eb0033dd4946e04b9ab33abd241",
    "fi-investigation": "ba2354a1363ad116a68a3a4adb9430d856c50843bde0f085e1342a4ae79ffaea",
    "fi-sequence": "b9c1d404403a25e981d9f540abeeedc9512ec260e38f4df880945531d5cb316f",
    "fi-limits": "3d38bb5c3ee3e965ef24865fdf060dfced8a01e4be20f0d0cbb6f04ca89f29aa",
    "fi-later": "00927fb9e9dc26df1ecfe9a5cd976e37a2cbcbe96b81e7793c86e0de4978a760",
    "tw-no-area-category": "ee9a0e16d86e927a27a0923016027ddb383c29cca493a546c7cbcbfd133c5e24",
    "tw-routing-advice-order": "5fbcbf04d24327dcf4285d7ea6c11a04babfb8705854c66677d06b362d3ccd58",
    "dp-worker-instructions": "565ba98d615e12e8039adc763cb50a413dc6cc2e02b5dc3ad1446f161795c370",
    "dp-rare-procedures": "17bd7ec80ffc97d3e9a853b153d732795a5dd9d8507d6880e3c2b31ddc42f4c5",
    "dp-separation-safeguards": "a506039f16f3a5dcbb949305b48ee0b9acadfc03a5855e99a4e8af96552f4d8f",
    "tw-worker-read": "13b54331aa540e444f080a8244ea1f8cdd1cb6d1cf510c8f9efe0c8f196fdf3e",
    "ws-review-trigger": "af22fa7a2f7d760041285df703fef06e8339825b67784f9080eb08cf4e1681d7",
    "ws-review-scope": "b1760d85d80bbd4c67360244c179f59fc3e0fe263ea9ba347e0b2eb98a6e3ee4",
    "ws-review-criteria": "cd52846627be6587c96f3ee43d471aa9e2d4a5dba1fabd1e6fac7c4f22660a9c",
  };
  for (const [id, digest] of Object.entries(expected)) {
    const rule = rules.get(id);
    assert.ok(rule, id);
    const body = rule.body.toString("utf8").replaceAll("\r\n", "\n");
    assert.equal(createHash("sha256").update(body).digest("hex"), digest, id);
  }
});
