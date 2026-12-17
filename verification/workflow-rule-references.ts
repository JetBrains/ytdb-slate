import { readFileSync } from "node:fs";
import { join, posix, win32 } from "node:path";
import { readWorkflowRules } from "./workflow-rule-reader.ts";

// Keep periods and path separators inside a path token.
const PATH_CHAR = "[^\\s`<>()\\[\\]{}\"'“”‘’,;:!?*|]";
const CANDIDATE = new RegExp(
  `(?<!${PATH_CHAR})((?:[A-Za-z]:)?${PATH_CHAR}*\\.[mM][dD])::([A-Za-z0-9_-]+)`, "g",
);

function resolveTarget(directory: string, path: string): string | undefined {
  if (posix.isAbsolute(path) || win32.isAbsolute(path)) return undefined;
  const parts = directory === "." ? [] : directory.split("/");
  for (const part of path.split("/")) {
    if (part === "..") {
      if (parts.pop() === undefined) return undefined;
    } else if (part !== "" && part !== ".") {
      parts.push(part);
    }
  }
  return parts.join("/");
}

export function checkWorkflowRuleReferences(root: string): {
  readonly examined: number;
  readonly failures: readonly string[];
} {
  const { documents, rules } = readWorkflowRules(root);
  const documentSet = new Set(documents);
  const failures: string[] = [];
  let examined = 0;
  for (const source of documents) {
    const directory = posix.dirname(source);
    const lines = readFileSync(join(root, source), "utf8").split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      for (const [reference, path, id] of line.matchAll(CANDIDATE)) {
        examined++;
        const target = resolveTarget(directory, path!);
        const reason = target === undefined || !documentSet.has(target)
          ? "Target path is outside the workflow document set"
          : rules.get(id!)?.path !== target
            ? "Target document does not define the rule"
            : undefined;
        if (reason) failures.push(`${source}:${index + 1}: ${reference}: ${reason}`);
      }
    }
  }
  return { examined, failures };
}
