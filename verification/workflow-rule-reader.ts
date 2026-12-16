import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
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
const ID_TOKEN = new RegExp(`^${ID}(?![\\s\\S])`);
export const validRuleId = (id: string): boolean => ID_TOKEN.test(id);
const ITEM = String.raw`(?:[-+*]|[0-9]{1,9}[.)])`;
const CANDIDATE = /^[ \t]*(?:(?:[-+*]|[0-9]+[.)])[ \t]*)?<!--[ \t]*slate-rule(?![a-zA-Z0-9_-])/;
const BEGIN = new RegExp(String.raw`^((?: *${ITEM} )?)<!-- slate-rule: (${ID}):begin deps:(?: (${ID}(?:,${ID})*))? -->(?![\s\S])`);
const END = new RegExp(String.raw`^( *)<!-- slate-rule: (${ID}):end -->(?![\s\S])`);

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

function parseDocument(path: string, bytes: Buffer, rules: Map<string, WorkflowRule>, compactIds: Set<string>): void {
  // Little-endian UTF-16 and UTF-32 byte order marks both start with FF FE.
  const signature = bytes.subarray(0, 4).toString("hex");
  if (/^(?:efbbbf|fffe|feff|0000feff)/.test(signature)) {
    fault({ path, line: 1 }, "Byte order mark at the start of a workflow document");
  }
  // Latin-1 keeps the byte values intact while the reader examines source lines.
  const lines = bytes.toString("latin1").replace(/\r\n/g, "\n").split("\n");
  let open: (Omit<WorkflowRule, "body"> & { prefix: string }) | undefined;
  let compact: { at: RuleLocation; id: string; prefix: string; first: string } | undefined;
  const closeCompact = (end: number) => {
    const { at, id, prefix, first } = compact!;
    const rest = lines.slice(at.line, end).map(line => bodyLine(line, prefix)).join("");
    rules.set(id, { ...at, id, body: Buffer.from(first + "\n" + rest, "latin1"), dependencies: [] });
    compact = undefined;
  };
  const requireUnique = (at: RuleLocation, id: string) => {
    const prior = rules.get(id);
    if (prior) fault(at, `Duplicate rule identifier ${id} (first declared at ${location(prior)})`);
  };
  const overlap = (at: RuleLocation, active: RuleLocation, id: string): never =>
    fault(at, `Nested or overlapping rule marker inside ${id} (opened at ${location(active)})`);
  for (const [index, line] of lines.entries()) {
    const at = { path, line: index + 1 };
    const mark = COMPACT_CANDIDATE.test(line) ? COMPACT.exec(line) : undefined;
    if (mark === null) fault(at, "Malformed compact rule mark");
    const paired = CANDIDATE.test(line);
    if (compact) {
      const indent = ITEM_START.exec(line)?.[1];
      if (line === "" || (indent !== undefined && indentColumn(indent) < compact.prefix.length)) closeCompact(index);
      else if (mark || paired) overlap(at, compact.at, compact.id);
    }
    if (mark) {
      if (open) overlap(at, open, open.id);
      const [, wrapper, id, first] = mark;
      requireUnique(at, id!);
      compact = { at, id: id!, prefix: " ".repeat(wrapper!.length), first: first! };
      compactIds.add(id!);
      continue;
    }
    if (!paired) continue;
    const begin = BEGIN.exec(line);
    if (begin) {
      if (open) overlap(at, open, open.id);
      const [, wrapper, id, deps] = begin;
      requireUnique(at, id!);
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
    const bodyText = body.map(line => bodyLine(line, prefix)).join("");
    rules.set(rule.id, { ...rule, body: Buffer.from(bodyText, "latin1") });
    open = undefined;
  }
  if (open) fault(open, `Rule ${open.id} has no closing marker`);
  if (compact) closeCompact(lines.length);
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

function directoryExists(path: string): boolean {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry && !entry.isDirectory()) throw new Error(`${path}: expected a directory, not a link or other entry`);
  return entry !== undefined;
}

export function readRuleStore(root: string) {
  const parent = join(root, "verification");
  const store = join(parent, "rule-hashes");
  const hasParent = directoryExists(parent);
  const hasStore = hasParent && directoryExists(store);
  const names = new Set(hasStore ? readdirSync(store).sort() : []);
  return { parent, store, hasParent, hasStore, names };
}

function readDependencyList(root: string, path: string, owner: string): string[] {
  const full = join(root, path);
  if (!lstatSync(full).isFile()) fault({ path, line: 1 }, "Expected a regular dependency file, not a link or other entry");
  const lines = readFileSync(full, "latin1").replaceAll("\r\n", "\n").split("\n");
  const final = lines.pop();
  if (final !== "") fault({ path, line: lines.length + 1 }, `Missing final line break in dependency list for ${owner}`);
  if (!lines.length) fault({ path, line: 1 }, `Empty dependency list for ${owner}`);
  const seen = new Set<string>();
  for (const [index, id] of lines.entries()) {
    const at = { path, line: index + 1 };
    if (!validRuleId(id)) fault(at, `Invalid dependency identifier for ${owner}: ${JSON.stringify(id)}`);
    if (seen.has(id)) fault(at, `Repeated dependency entry ${id} for ${owner}`);
    seen.add(id);
  }
  return lines;
}

export function readWorkflowRuleSources(root: string) {
  const indexed = indexedPaths(root);
  const paths = documentPaths(indexed);
  const indexedNames = new Set(indexed);
  const parsed = new Map<string, WorkflowRule>();
  const compactIds = new Set<string>();
  for (const [raw, path] of paths) parseDocument(path, readDocument(root, raw, path), parsed, compactIds);
  const resolveDependencies = (names: ReadonlySet<string>) => {
    const rules = new Map(parsed);
    const remaining = new Set(names);
    const unusedLists: string[] = [];
    const lists = [...names].filter(name => name.toLowerCase().endsWith(".deps"));
    const listPath = (name: string) => `verification/rule-hashes/${name}`;
    for (const name of lists) {
      const path = listPath(name);
      if (!indexedNames.has(Buffer.from(path).toString("latin1"))) {
        fault({ path, line: 1 }, "Dependency list is not in the Git index");
      }
    }
    for (const name of lists) {
      const path = listPath(name);
      const id = name.startsWith("rule-") && name.endsWith(".deps") ? name.slice(5, -5) : "";
      const rule = validRuleId(id) ? rules.get(id) : undefined;
      if (!rule) unusedLists.push(path);
      else {
        if (!compactIds.has(id)) fault({ path, line: 1 }, `Dependency list for paired rule ${id}`);
        rules.set(id, { ...rule, dependencies: readDependencyList(root, path, id) });
        remaining.delete(name);
      }
    }
    validateDependencies(rules);
    return { rules, remaining, unusedLists };
  };
  const pairedRulesForReport = () => {
    if (compactIds.size) return undefined;
    validateDependencies(parsed);
    return parsed;
  };
  return { documents: [...paths.values()], resolveDependencies, pairedRulesForReport };
}

export function readWorkflowRules(root: string): {
  readonly documents: readonly string[];
  readonly rules: ReadonlyMap<string, WorkflowRule>;
} {
  const { documents, resolveDependencies } = readWorkflowRuleSources(root);
  const { rules } = resolveDependencies(readRuleStore(root).names);
  return { documents, rules };
}
