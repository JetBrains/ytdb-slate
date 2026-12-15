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
  readonly dependencies: readonly string[];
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
const BEGIN = new RegExp(String.raw`^((?: *${ITEM} )?)<!-- slate-rule: (${ID}):begin deps:(?: (${ID}(?:,${ID})*))? -->(?![\s\S])`);
const END = new RegExp(String.raw`^( *)<!-- slate-rule: (${ID}):end -->(?![\s\S])`);

const location = ({ path, line }: RuleLocation): string => `${path}:${line}`;

function fault(at: RuleLocation, detail: string): never {
  throw new Error(`${location(at)}: ${detail}\nThe orchestrator must ensure the workflow rule structure is valid.`);
}

function documentPaths(root: string): Map<string, string> {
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
  const selected = new Map<string, string>();
  for (const raw of indexed.toString("latin1").split("\0")) {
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

function parseDocument(path: string, bytes: Buffer, rules: Map<string, WorkflowRule>): void {
  // Little-endian UTF-16 and UTF-32 byte order marks both start with FF FE.
  const signature = bytes.subarray(0, 4).toString("hex");
  if (/^(?:efbbbf|fffe|feff|0000feff)/.test(signature)) {
    fault({ path, line: 1 }, "Byte order mark at the start of a workflow document");
  }
  // Latin-1 keeps the byte values intact while the reader examines source lines.
  const lines = bytes.toString("latin1").replace(/\r\n/g, "\n").split("\n");
  let open: (Omit<WorkflowRule, "body"> & { prefix: string }) | undefined;
  for (const [index, line] of lines.entries()) {
    if (!CANDIDATE.test(line)) continue;
    const at = { path, line: index + 1 };
    const begin = BEGIN.exec(line);
    if (begin) {
      if (open) fault(at, `Nested or overlapping rule marker inside ${open.id} (opened at ${location(open)})`);
      const [, wrapper, id, deps] = begin;
      const prior = rules.get(id!);
      if (prior) fault(at, `Duplicate rule identifier ${id} (first declared at ${location(prior)})`);
      const dependencies = deps ? deps.split(",") : [];
      if (new Set(dependencies).size !== dependencies.length) fault(at, `Repeated dependency entry for ${id}`);
      open = { ...at, id: id!, dependencies, prefix: " ".repeat(wrapper!.length) };
      continue;
    }
    const end = END.exec(line);
    if (!end) fault(at, "Malformed workflow rule marker");
    if (!open) fault(at, `Closing marker for ${end[2]} has no opening marker`);
    const { prefix, ...rule } = open;
    if (end[2] !== rule.id) fault(at, `Closing marker for ${end[2]} does not match ${rule.id}`);
    if (end[1] !== prefix) fault(at, `Closing marker for ${rule.id} must start in the opening marker column`);
    const body = lines.slice(rule.line, index);
    if (prefix) {
      const firstText = body.findIndex(line => /[^ \t]/.test(line));
      const first = body[firstText];
      if (first !== undefined &&
          (!first.startsWith(prefix) || /^[ \t]/.test(first.slice(prefix.length)))) {
        fault({ path, line: rule.line + firstText + 1 }, `First text line for ${rule.id} must start in the opening marker column`);
      }
    }
    const bodyText = body.map(line => (line.startsWith(prefix) ? line.slice(prefix.length) : line) + "\n").join("");
    rules.set(rule.id, { ...rule, body: Buffer.from(bodyText, "latin1") });
    open = undefined;
  }
  if (open) fault(open, `Rule ${open.id} has no closing marker`);
}

function validateDependencies(rules: ReadonlyMap<string, WorkflowRule>): void {
  for (const rule of rules.values()) {
    for (const id of rule.dependencies) {
      if (!rules.has(id)) fault(rule, `Missing dependency target ${id} for ${rule.id}`);
    }
  }
  const complete = new Set<string>();
  const active = new Set<string>();
  for (const root of rules.values()) {
    if (complete.has(root.id)) continue;
    const stack = [{ rule: root, next: 0 }];
    active.add(root.id);
    while (stack.length) {
      const frame = stack[stack.length - 1]!;
      const id = frame.rule.dependencies[frame.next++];
      if (id === undefined) {
        complete.add(frame.rule.id);
        active.delete(frame.rule.id);
        stack.pop();
      } else if (active.has(id)) {
        const path = [...active];
        fault(frame.rule, `Dependency cycle: ${[...path.slice(path.indexOf(id)), id].join(" -> ")}`);
      } else if (!complete.has(id)) {
        active.add(id);
        stack.push({ rule: rules.get(id)!, next: 0 });
      }
    }
  }
}

export function readWorkflowRules(root: string): {
  readonly documents: readonly string[];
  readonly rules: ReadonlyMap<string, WorkflowRule>;
} {
  const paths = documentPaths(root);
  const rules = new Map<string, WorkflowRule>();
  for (const [raw, path] of paths) parseDocument(path, readDocument(root, raw, path), rules);
  validateDependencies(rules);
  return { documents: [...paths.values()], rules };
}
