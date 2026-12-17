import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { readWorkflowRules } from "../verification/workflow-rule-reader.ts";
import { checkWorkflowRuleReferences } from "../verification/workflow-rule-references.ts";

const checkout = fileURLToPath(new URL("..", import.meta.url));
const source = "docs/from/source.md";
const outside = "Target path is outside the workflow document set";
const missing = "Target document does not define the rule";
const rule = (id: string) => `::${id} Invented duty.\n`;

function repository(t: TestContext, files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "slate-rule-references-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (args: string[]) => execFileSync("git", args, { cwd: root, timeout: 5000 });
  git(["init", "--quiet"]);
  for (const [path, text] of Object.entries(files)) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  git(["add", "--", "."]);
  return root;
}

test("resolves from the referring directory, including parent and dot steps", t => {
  const root = repository(t, {
    [source]: rule("r-local") + "\n" + [
      "`source.md::r-local`",
      "`nested/./target.md::r-nested`",
      "`../parent.md::r-parent`",
      "`docs/decoy.md::r-right`",
    ].join("\n"),
    "docs/from/nested/target.md": rule("r-nested"),
    "docs/parent.md": rule("r-parent"),
    "docs/from/docs/decoy.md": rule("r-right"),
    "docs/decoy.md": rule("r-wrong"),
  });
  assert.deepEqual(checkWorkflowRuleReferences(root), { examined: 4, failures: [] });
});

test("scans code, prose, comments and fences and skips non-candidates", t => {
  const root = repository(t, {
    [source]: [
      rule("r-local"),
      "(`source.md::r-local`), nested/v1.Target.MD::r-cap.",
      "```text",
      "source.md::r-local!",
      "```",
      "<!-- source.md::r-local -->",
      "`PATH::ID` and source.md",
      "source.md::",
      "r-local",
      "source.mdx::r-local",
    ].join("\n"),
    "docs/from/nested/v1.Target.MD": rule("r-cap"),
  });
  assert.deepEqual(checkWorkflowRuleReferences(root), { examined: 4, failures: [] });
});

test("keeps an internal semicolon and rejects a rule in the suffix document", t => {
  const root = repository(t, {
    [source]: "part;target.md::r-decoy\npart;target.md::r-real\n",
    "docs/from/part;target.md": rule("r-real"),
    "docs/from/target.md": rule("r-decoy"),
  });
  assert.deepEqual(checkWorkflowRuleReferences(root), {
    examined: 2,
    failures: [`${source}:1: part;target.md::r-decoy: ${missing}`],
  });
});

test("keeps internal parentheses and ignores the suffix document", t => {
  const root = repository(t, {
    [source]: "`phase(2).md::r-present`\n`phase(2).md::r-decoy`\n",
    "docs/from/phase(2).md": rule("r-present"),
    "docs/from/.md": rule("r-decoy"),
  });
  assert.deepEqual(checkWorkflowRuleReferences(root), {
    examined: 2,
    failures: [`${source}:2: phase(2).md::r-decoy: ${missing}`],
  });
});

test("keeps an internal apostrophe and ignores the suffix document", t => {
  const root = repository(t, {
    [source]: "owner's-guide.md::r-owner\nowner's-guide.md::r-suffix\n",
    "docs/from/owner's-guide.md": rule("r-owner"),
    "docs/from/s-guide.md": rule("r-suffix"),
  });
  assert.deepEqual(checkWorkflowRuleReferences(root), {
    examined: 2,
    failures: [`${source}:2: owner's-guide.md::r-suffix: ${missing}`],
  });
});

test("finds the second reference after an em dash without spaces", t => {
  const root = repository(t, {
    [source]: "target.md::r-one—ghost.md::r-missing\n",
    "docs/from/target.md": rule("r-one"),
  });
  assert.deepEqual(checkWorkflowRuleReferences(root), {
    examined: 2,
    failures: [`${source}:1: ghost.md::r-missing: ${outside}`],
  });
});

test("removes leading surrounding punctuation without requiring backticks", t => {
  const root = repository(t, {
    [source]: "—target.md::r-decoy— [“*,./target.md::r-decoy”]\n",
    "docs/from/target.md": rule("r-decoy"),
  });
  assert.deepEqual(checkWorkflowRuleReferences(root), { examined: 2, failures: [] });
});

test("matches the independent separator count for mixed forms", t => {
  const text = [
    "target.md::r-one,ghost.md::r-missing",
    "`phase(2).Md::r-two` target.md::r-one—ghost.md::r-missing",
    "key=target.md::r-one target.md::r-one.md::r-three",
    "empty.md:: and PATH::ID",
  ].join("\n");
  const root = repository(t, {
    [source]: text,
    "docs/from/target.md": rule("r-one"),
    "docs/from/phase(2).Md": rule("r-two"),
    "docs/from/.md": rule("r-three"),
  });
  const result = checkWorkflowRuleReferences(root);
  assert.equal(result.examined, [...text.matchAll(/\.md::(?=[A-Za-z0-9_-])/gi)].length);
  assert.deepEqual(result.failures, [
    `${source}:1: ghost.md::r-missing: ${outside}`,
    `${source}:2: ghost.md::r-missing: ${outside}`,
    `${source}:3: key=target.md::r-one: ${outside}`,
  ]);
});

test("scans the issue workflow directly under .pi", t => {
  const root = repository(t, {
    ".pi/issue-workflow.md": "../docs/target.md::r-absent\n",
    "docs/target.md": rule("r-one"),
  });
  assert.deepEqual(checkWorkflowRuleReferences(root), {
    examined: 1,
    failures: [`.pi/issue-workflow.md:1: ../docs/target.md::r-absent: ${missing}`],
  });
});

test("requires the exact identifier in the exact document", t => {
  const root = repository(t, {
    [source]: [
      "../target.md::r-elsewhere",
      "../target.md::r-absent",
      "../target.md::R-One",
      "../target.md::r-one_extra",
      "../target.md::r-one-",
      "../target.md::1r-one",
      "../Target.md::r-one",
      "../unmarked.md::r-one",
    ].join("\n"),
    "docs/target.md": rule("r-one"),
    "docs/other.md": rule("r-elsewhere"),
    "docs/unmarked.md": "No marked rules.\n",
  });
  assert.deepEqual(checkWorkflowRuleReferences(root), {
    examined: 8,
    failures: [
      `${source}:1: ../target.md::r-elsewhere: ${missing}`,
      `${source}:2: ../target.md::r-absent: ${missing}`,
      `${source}:3: ../target.md::R-One: ${missing}`,
      `${source}:4: ../target.md::r-one_extra: ${missing}`,
      `${source}:5: ../target.md::r-one-: ${missing}`,
      `${source}:6: ../target.md::1r-one: ${missing}`,
      `${source}:7: ../Target.md::r-one: ${outside}`,
      `${source}:8: ../unmarked.md::r-one: ${missing}`,
    ],
  });
});

test("reports every failure in document and source order with Windows line endings", t => {
  const root = repository(t, {
    [source]: ["No candidate.", "ghost.md::r-nowhere,ghost.md::r-nowhere",
      "`../configuration.md::r-excluded`"].join("\r\n"),
    "docs/z.md": "from/source.md::r-nowhere\n",
    "docs/configuration.md": rule("r-excluded") + "\nignored.md::r-nowhere\n",
  });
  assert.deepEqual(checkWorkflowRuleReferences(root), {
    examined: 4,
    failures: [
      `${source}:2: ghost.md::r-nowhere: ${outside}`,
      `${source}:2: ghost.md::r-nowhere: ${outside}`,
      `${source}:3: ../configuration.md::r-excluded: ${outside}`,
      `docs/z.md:1: from/source.md::r-nowhere: ${missing}`,
    ],
  });
});

test("rejects whole absolute and escaping paths without resolving a valid suffix", t => {
  const references = [
    "../../../outside.md::r-one",
    "../../../docs/from/source.md::r-one",
    "/source.md::r-one",
    "C:/source.md::r-one",
    String.raw`C:\source.md::r-one`,
    String.raw`\\host\share\source.md::r-one`,
  ];
  const root = repository(t, { [source]: rule("r-one") + "\n" + references.join("\n") });
  assert.deepEqual(checkWorkflowRuleReferences(root), {
    examined: references.length,
    failures: references.map((ref, index) => `${source}:${index + 3}: ${ref}: ${outside}`),
  });
});

test("a space in backticks leaves only the suffix candidate", t => {
  const root = repository(t, { [source]: "`two rules.md::r-one`\n" });
  assert.deepEqual(checkWorkflowRuleReferences(root), {
    examined: 1,
    failures: [`${source}:1: rules.md::r-one: ${outside}`],
  });
});

test("a structure fault fails the check", t => {
  const root = repository(t, { [source]: "::NOT-A-RULE Invalid mark.\n" });
  assert.throws(() => checkWorkflowRuleReferences(root), /docs\/from\/source\.md:1: Malformed compact rule mark/);
});

test("a selected document read fault fails the check", t => {
  const root = repository(t, { [source]: rule("r-one") });
  rmSync(join(root, source));
  assert.throws(() => checkWorkflowRuleReferences(root), /docs\/from\/source\.md:1: Cannot read workflow document/);
});

test("examines a positive independent count and resolves all live references", () => {
  const { documents } = readWorkflowRules(checkout);
  let count = 0;
  for (const path of documents) {
    const text = readFileSync(join(checkout, path), "utf8").toLowerCase();
    for (const suffix of text.split(".md::").slice(1)) {
      const first = suffix.charCodeAt(0);
      if ((first >= 97 && first <= 122) || (first >= 48 && first <= 57) || first === 45 || first === 95) count++;
    }
  }
  assert.ok(count > 0, "Expected live reference separators followed by an identifier character");
  const { examined, failures } = checkWorkflowRuleReferences(checkout);
  assert.equal(examined, count, "The live reference count differs from the independent separator count");
  assert.deepEqual(failures, [], failures.join("\n"));
});
