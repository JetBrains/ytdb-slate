import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync,
  readFileSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { readRuleStore, readWorkflowRuleSources, validRuleId } from "./workflow-rule-reader.ts";
import type { WorkflowRule } from "./workflow-rule-reader.ts";

type Rules = ReadonlyMap<string, WorkflowRule>;
const fileName = (id: string) => {
  if (!validRuleId(id)) throw new Error(`Invalid rule identifier: ${JSON.stringify(id)}`);
  return `rule-${id}.sha256`;
};
const location = (rule: WorkflowRule) => `${rule.path}:${rule.line}: ${rule.id}`;

function chain(rules: Rules, rootId: string): WorkflowRule[] {
  const visited = new Set<string>();
  const pending = [rootId];
  while (pending.length) {
    const id = pending.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);
    for (const dependency of rules.get(id)!.dependencies) pending.push(dependency);
  }
  return [...visited].sort().map(id => rules.get(id)!);
}

function hash(rootId: string, members: readonly WorkflowRule[]): string {
  const records = members.map(({ id, dependencies, body }) =>
    [id, [...dependencies].sort(), body.toString("base64")]);
  const input = JSON.stringify(["slate-rule-chain-v1", rootId, records]);
  return createHash("sha256").update(input, "utf8").digest("hex");
}

const dutyId = "dp-rule-hash-review";

function compare(store: string, names: Set<string>, rules: Rules): { failures: string[]; dutyFault: boolean } {
  const failures: string[] = [];
  let dutyFault = false;
  for (const id of [...rules.keys()].sort()) {
    const name = fileName(id);
    const members = chain(rules, id);
    const path = join(store, name);
    let fault: string | undefined;
    if (!names.delete(name)) {
      fault = "missing stored hash";
    } else {
      try {
        if (!lstatSync(path).isFile()) throw new Error("expected a regular file, not a link or other entry");
        const text = readFileSync(path).toString("latin1");
        if (!/^[a-f0-9]{64}\r?\n(?![\s\S])/.test(text)) fault = "malformed stored hash";
        else if (text.slice(0, 64) !== hash(id, members)) fault = "stored SHA-256 does not match";
      } catch (error) {
        fault = `cannot read stored hash: ${String(error)}`;
      }
    }
    if (fault) {
      if (id === dutyId) dutyFault = true;
      failures.push(`${location(rules.get(id)!)}: ${fault} (${name})`,
        "  Current chain:", ...members.map(member => `    ${location(member)}`));
    }
  }
  for (const name of names) {
    const id = name.startsWith("rule-") && name.endsWith(".sha256") ? name.slice(5, -7) : "";
    failures.push(`${join("verification", "rule-hashes", name)}: leftover store entry` +
      (validRuleId(id) ? ` for ${id}` : ""));
  }
  return { failures, dutyFault };
}

function reportFailures(rules: Rules, failures: string[], dutyFault: boolean): never {
  const duty = rules.get(dutyId);
  const report = [...failures, "", "Actor: orchestrator", ""].join("\n") + "\n";
  if (!duty) throw new Error(report + `Missing duty rule: ${dutyId}`);
  const label = dutyFault ? `Current text of ${dutyId}:\n` : "";
  throw new Error(report + label + duty.body.toString("utf8"));
}

function compareCheckout(root: string) {
  const { resolveDependencies, pairedRulesForReport } = readWorkflowRuleSources(root);
  let store: ReturnType<typeof readRuleStore>;
  try {
    store = readRuleStore(root);
  } catch (error) {
    const rules = pairedRulesForReport();
    if (!rules) throw error;
    return { rules, failures: [String(error)], dutyFault: true };
  }
  const { rules, remaining } = resolveDependencies(store.names);
  return { rules, ...compare(store.store, remaining, rules) };
}

export function checkRuleHashes(root: string): void {
  let result: ReturnType<typeof compareCheckout>;
  try {
    result = compareCheckout(root);
  } catch (error) {
    throw new Error(`${(error as Error).message}\nRepair the rule structure before updating hashes.\nActor: orchestrator`);
  }
  if (result.failures.length) reportFailures(result.rules, result.failures, result.dutyFault);
}

export function updateRuleHashes(root: string, ids: readonly string[]): void {
  if (!ids.length) throw new Error("Name at least one rule identifier");
  const names = ids.map(fileName);
  if (new Set(ids).size !== ids.length) throw new Error("Duplicate rule identifier in update request");
  const { resolveDependencies } = readWorkflowRuleSources(root);
  const { parent, store, hasParent, hasStore, names: listed } = readRuleStore(root);
  const { rules, unusedLists } = resolveDependencies(listed);
  if (unusedLists.length) throw new Error(unusedLists.map(path => `${path}: leftover store entry`).join("\n"));
  const writes = ids.map((id, index) => {
    if (!rules.has(id)) throw new Error(`Unknown live rule: ${id}`);
    const name = names[index]!;
    const path = join(store, name);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry && (!listed.has(name) || !entry.isFile() || entry.nlink > 1)) {
      throw new Error(`${path}: unsafe hash destination`);
    }
    return { path, exists: entry !== undefined, text: hash(id, chain(rules, id)) + "\n" };
  });
  if (!hasParent) mkdirSync(parent);
  if (!hasStore) mkdirSync(store);
  for (const { path, exists, text } of writes) {
    const flags = constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const fd = openSync(path, flags | (exists ? 0 : constants.O_CREAT | constants.O_EXCL));
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.nlink > 1) throw new Error(`${path}: unsafe hash destination`);
      if (exists) ftruncateSync(fd);
      writeFileSync(fd, text);
    } finally {
      closeSync(fd);
    }
  }
}
