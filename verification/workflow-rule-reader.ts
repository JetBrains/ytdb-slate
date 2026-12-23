import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";

export interface RuleLocation {
  readonly path: string;
  readonly line: number;
}

export interface WorkflowRule extends RuleLocation {
  readonly id: string;
  readonly body: Buffer;
}

// Document scope: docs/design-principles.md::dp-workflow-scope.
const EXCLUDED = new Set([
  "docs/configuration.md", "docs/context-budget.md", "docs/model-routing.md",
  "docs/roadmap.md", "docs/safety-and-trust.md",
]);
const PROJECT_FILES = new Set([
  ".pi/issue-workflow.md", ".pi/sub-issue-split.md", ".pi/review-perspectives/workflow-structure.md",
]);

const ID = "[a-z][a-z0-9]*(?:-[a-z0-9]+)*";
const ITEM = String.raw`(?:[-+*]|[0-9]{1,9}[.)])`;
const CANDIDATE = /^[ \t]*(?:(?:[-+*]|[0-9]+[.)])[ \t]*)?<!--[ \t]*slate-rule(?![a-zA-Z0-9_-])/;

const COMPACT_CANDIDATE = /^[ \t]*(?:(?:[-+*]|[0-9]+[.)])[ \t]*)?::/;
const COMPACT = new RegExp(String.raw`^((?: *${ITEM} )?)::(${ID}) ([^ \t\r][\s\S]*)`);
const ITEM_START = new RegExp(String.raw`^([ \t]*)${ITEM}(?:[ \t]|(?![\s\S]))`);

function indentColumn(indent: string): number {
  let column = 0;
  for (const char of indent) column += char === "\t" ? 4 - column % 4 : 1;
  return column;
}

const location = ({ path, line }: RuleLocation): string => `${path}:${line}`;

function fault(at: RuleLocation, detail: string): never {
  throw new Error(`${location(at)}: ${detail}\nThe orchestrator must ensure the workflow rule structure is valid.`);
}

function indexedPaths(root: string): string[] {
  let indexed: Buffer;
  try {
    const cwd = { cwd: root };
    if (execFileSync("git", ["rev-parse", "--show-prefix"], cwd).toString() !== "\n") {
      throw new Error("Run the workflow rule reader from the checkout root");
    }
    indexed = execFileSync("git", ["ls-files", "--cached", "--full-name", "-z"],
      { ...cwd, maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    fault({ path: ".", line: 1 }, String(error));
  }
  return indexed.toString("latin1").split("\0");
}

function documentPaths(indexed: readonly string[]): Map<string, string> {
  const selected = new Map<string, string>();
  for (const raw of indexed) {
    const path = Buffer.from(raw, "latin1").toString("utf8");
    if (!PROJECT_FILES.has(path) &&
        !(path.startsWith("docs/") && /\.md$/i.test(path) && !EXCLUDED.has(path))) continue;
    if (selected.has(raw)) fault({ path, line: 1 }, "Duplicate or unmerged workflow document in the Git index");
    selected.set(raw, path);
  }
  return selected;
}

function readDocument(root: string, raw: string, path: string): Buffer {
  try {
    const bytes = Buffer.from(raw, "latin1");
    if (bytes.equals(Buffer.from(path))) return readFileSync(join(root, path));
    return readFileSync(Buffer.concat([Buffer.from(resolve(root) + sep), bytes]));
  } catch (error) {
    fault({ path, line: 1 }, `Cannot read workflow document: ${String(error)}`);
  }
}

function bodyLine(line: string, prefix: string): string {
  return (line.startsWith(prefix) ? line.slice(prefix.length) : line) + "\n";
}

function parseDocument(path: string, bytes: Buffer, rules: Map<string, WorkflowRule>): void {
  // Little-endian UTF-16 and UTF-32 byte order marks both start with FF FE.
  const signature = bytes.subarray(0, 4).toString("hex");
  if (/^(?:efbbbf|fffe|feff|0000feff)/.test(signature)) {
    fault({ path, line: 1 }, "Byte order mark at the start of a workflow document");
  }
  // Latin-1 keeps the byte values intact while the reader examines source lines.
  const lines = bytes.toString("latin1").replace(/\r\n/g, "\n").split("\n");
  let compact: { at: RuleLocation; id: string; prefix: string; first: string } | undefined;
  const closeCompact = (end: number) => {
    const { at, id, prefix, first } = compact!;
    const rest = lines.slice(at.line, end).map(line => bodyLine(line, prefix)).join("");
    rules.set(id, { ...at, id, body: Buffer.from(first + "\n" + rest, "latin1") });
    compact = undefined;
  };
  const requireUnique = (at: RuleLocation, id: string) => {
    const prior = rules.get(id);
    if (prior) fault(at, `Duplicate rule identifier ${id} (first declared at ${location(prior)})`);
  };
  for (const [index, line] of lines.entries()) {
    const at = { path, line: index + 1 };
    if (CANDIDATE.test(line)) fault(at, "The old rule comment form is no longer accepted");
    const mark = COMPACT_CANDIDATE.test(line) ? COMPACT.exec(line) : undefined;
    if (mark === null) fault(at, "Malformed compact rule mark");
    if (compact) {
      const indent = ITEM_START.exec(line)?.[1];
      if (line === "" || (indent !== undefined && indentColumn(indent) < compact.prefix.length)) closeCompact(index);
      else if (mark) {
        fault(at, `Nested or overlapping rule marker inside ${compact.id} (opened at ${location(compact.at)})`);
      }
    }
    if (mark) {
      const [, wrapper, id, first] = mark;
      requireUnique(at, id!);
      compact = { at, id: id!, prefix: " ".repeat(wrapper!.length), first: first! };
    }
  }
  if (compact) closeCompact(lines.length);
}

export function readWorkflowRules(root: string): {
  readonly documents: readonly string[];
  readonly rules: ReadonlyMap<string, WorkflowRule>;
} {
  const paths = documentPaths(indexedPaths(root));
  const rules = new Map<string, WorkflowRule>();
  for (const [raw, path] of paths) parseDocument(path, readDocument(root, raw, path), rules);
  return { documents: [...paths.values()], rules };
}
