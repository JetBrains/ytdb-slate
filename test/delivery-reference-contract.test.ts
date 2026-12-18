import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

// Run the contracts through the resolver wrapper.
// The aggregate limit allows slow-runner margin for sequential resolver calls.
test("delivery references stay inside reviewed contexts across shipped docs", { timeout: 840_000 }, async (t) => {
  const repo = process.cwd();
  const fixture = mkdtempSync(join(tmpdir(), "slate-delivery-references-"));
  try {
    for (const path of ["extension", "verification", "docs", "test", "README.md", "AGENTS.md", "package.json"]) {
      cpSync(join(repo, path), join(fixture, path), { recursive: true });
    }
    mkdirSync(join(fixture, ".pi/review-perspectives"), { recursive: true });
    for (const path of [".pi/slate.json", ".pi/issue-workflow.md", ".pi/review-perspectives/workflow-structure.md"]) {
      cpSync(join(repo, path), join(fixture, path));
    }
    symlinkSync(join(repo, "node_modules"), join(fixture, "node_modules"), "dir");
    // The two excluded checks read the original Git history.
    const excluded = ["doctrine-original-base", "doctrine-original-controls"];
    const workflowFile = "docs/track-workflow.md";
    const workflow = readFileSync(join(fixture, workflowFile), "utf8");
    const readme = readFileSync(join(fixture, "README.md"), "utf8");
    const readmeReference = "- [`docs/delivery-packages.md`](docs/delivery-packages.md) — the compact track and change package format, read only before package preparation";
    const actor = "| orchestrator | track or change package | [delivery-packages.md](delivery-packages.md) | § Package preparation |";
    const begin = "<!-- delivery-package-loading:begin -->";
    const end = "<!-- delivery-package-loading:end -->";
    const loading = workflow.slice(workflow.indexOf(begin), workflow.indexOf(end) + end.length);
    assert.ok(readme.includes(readmeReference) && workflow.includes(actor) && loading.includes("Immediately before"));

    const historyContract = "contract-review-history";
    let cleanOutput = "";
    function selectedOutput(output: string, contract: string, accepted: boolean): void {
      assert.deepEqual([...output.matchAll(/^CHECK +(\S+) /gm)].map((match) => match[1]), [contract, "roster"]);
      assert.doesNotMatch(output, /^NOTE executed mutation counts:/m);
      const failures = Number(!accepted);
      assert.match(output, new RegExp(`^== summary: ${2 - failures} pass, ${failures} fail, 0 not run \\(2 result lines = 1 selected checks \\+ this roster audit\\) ==$`, "m"));
    }
    async function check(name: string, changes: Record<string, string>, accepted = false, contract = "contract-delivery-packages"): Promise<void> {
      await t.test(name, { timeout: 65_000 }, () => {
        const originals = new Map<string, string | undefined>();
        try {
          for (const [file, source] of Object.entries(changes)) {
            const path = join(fixture, file);
            const original = existsSync(path) ? readFileSync(path, "utf8") : undefined;
            originals.set(path, original);
            assert.notEqual(source, original, `${name}: inert fixture`);
            mkdirSync(dirname(path), { recursive: true });
            writeFileSync(path, source);
          }
          const result = spawnSync("bash", [join(fixture, "verification/run-resolver-checks.sh"), "--repo", fixture, "--strict", ...(name === "clean source" || contract === "contract-escalation-routing" ? ["--exclude", excluded.join(",")] : ["--only", contract])], {
            cwd: fixture, encoding: "utf8", timeout: 60_000, maxBuffer: 2 * 1024 * 1024,
            env: { ...process.env, JITI_FS_CACHE: "true" },
          });
          const output = `${result.stdout}\n${result.stderr}`;
          assert.equal(result.error, undefined, output);
          assert.equal(result.signal, null, output);
          if (name === "clean source") cleanOutput = output;
          assert.equal(result.status, accepted ? 0 : 1, output);
          assert.match(output, new RegExp(`^CHECK +${contract} +${accepted ? "PASS" : "FAIL"}\\b`, "m"));
          assert.match(output, /^CHECK +roster +PASS\b/m);
          if (name === "clean source") {
            assert.deepEqual([...output.matchAll(/^CHECK +(\S+) +EXCLUDED\b/gm)].map((match) => match[1]), excluded);
            assert.match(output, /^== summary: 242 pass, 0 fail, 0 not run, 2 excluded \(244 result lines = 243 expected checks \+ this roster audit\) ==$/m);
          } else if (contract !== "contract-escalation-routing") selectedOutput(output, contract, accepted);
        } finally {
          for (const [path, original] of originals) {
            if (original === undefined) rmSync(path);
            else writeFileSync(path, original);
          }
        }
      });
    }

    await check("clean source", {}, true);
    await t.test("selected checks equal clean full-run verdicts", { timeout: 10_000 }, () => {
      for (const [contract, fullContract] of [
        ["contract-heading-regions", "contract-heading-regions"],
        ["contract-delivery-packages", "contract-delivery-packages"],
        [historyContract, "contract-escalation-routing"],
      ] as const) {
        const result = spawnSync("bash", [join(fixture, "verification/run-resolver-checks.sh"), "--repo", fixture, "--only", contract], {
          encoding: "utf8", timeout: 5_000, maxBuffer: 2 * 1024 * 1024,
        });
        const output = `${result.stdout}\n${result.stderr}`;
        assert.equal(result.error, undefined, output);
        assert.equal(result.signal, null, output);
        assert.equal(result.status, 0, output);
        assert.match(cleanOutput, new RegExp(`^CHECK +${fullContract} +PASS\\b`, "m"));
        assert.match(output, new RegExp(`^CHECK +${contract} +PASS\\b`, "m"));
        assert.match(output, /^CHECK +roster +PASS\b/m);
        selectedOutput(output, contract, true);
      }
    });
    const resolverFile = "verification/resolver-checks.mjs";
    const resolver = readFileSync(join(fixture, resolverFile), "utf8");
    const recursiveFile = "docs/recursive-workflow.md";
    const recursive = readFileSync(join(fixture, recursiveFile), "utf8");
    for (const rule of [
      "Never destroy the exact state the user reviewed.",
      "A later aggregate package cannot authorize rewriting earlier user-reviewed ranges.",
      "Keep the local change branch and accepted-marker branches until root closure.",
      "Missing or contradictory history evidence pauses affected work.",
      "Do not rebase except for a user-chosen privacy rewrite under the duties below.",
      "Before a privacy rewrite, keep reviewed and accepted heads reachable on a local branch.",
      "Keep it unchanged until root closure, even on rewrite conflicts.",
      "Log each preserved head and branch in its owning log.",
      "After rewriting, reconcile markers and recorded ranges against preserved evidence.",
      "Keep original marker evidence, not just rewritten titles.",
      "Log the rewritten head separately. Keep the earlier review binding unchanged.",
      "Renew acceptance of the rewritten head before delivery verification.",
      "Pause if those bindings cannot be established.",
      "Completed descendant ranges need not form one uninterrupted subtree slice.",
      "It may pause before its first code track or after completed code tracks.",
      "Before resume, read the decision and verify the dependency's completion evidence.",
      "No code track may leave an open owned range while another track commits.",
    ]) {
      const source = /^(Never destroy|A later aggregate|Keep the local|Missing or contradictory|Do not rebase|Before a privacy|Keep it unchanged|Log each|After rewriting|Keep original|Log the rewritten|Renew acceptance|Pause if those)/.test(rule) ? workflow : recursive;
      assert.ok(source.includes(rule), rule);
    }
    await check("valid pauses before work and after descendants retain dependency-gated resume", {
      [recursiveFile]: recursive
        .replace("It may pause before its first code track or after completed code tracks.", "It may pause before its first code track\n or after completed code tracks.")
        .replace("Completed descendant ranges need not form one uninterrupted subtree slice.", "Completed descendant ranges need not form\n one uninterrupted subtree slice.")
        .replace("Before resume, read the decision and verify the dependency's completion evidence.", "Before resume, read the decision and verify\n the dependency's completion evidence."),
    }, true, "contract-heading-regions");
    const designContent = '"Intent: Keep review fixes separate.\\n\\nDeviation delta: Approved title change."';
    assert.ok(resolver.includes(designContent));
    for (const content of ['""', '"Replacement content."']) {
      await check(`independent body expectation rejects ${content}`, {
        [resolverFile]: resolver.replace(designContent, content),
      }, false, "contract-escalation-routing");
    }
    for (const rule of ["The implementation commit message must not include designs.", "Do not include designs in the implementation commit body.", "Keep review fixes in separate commits and do not squash them.", "The implementation commit message describes intent, not the design.", "A user-chosen privacy rewrite may rewrite history after preserving the reviewed head."]) {
      for (const text of [rule, rule.replace(/ /g, "\n")]) {
        await check(`compliant history: ${text}`, { "docs/new/history-control.md": text + "\n" }, true, "contract-escalation-routing");
      }
    }
    const deliveryFile = "docs/delivery-packages.md";
    const delivery = readFileSync(join(fixture, deliveryFile), "utf8");
    for (const rule of [
      "Acceptance adds no commit or rewrite.",
      "Keep the local branch and accepted-marker branches until root closure.",
      "Use the local branch for delivery verification and resume.",
      "check all history reachable from the delivered branch for",
      "and private bytes, not only the final tree.",
      "On a match, pause.",
      "explicit waiver, or abandonment",
      "The user chooses",
      "§ Delivery history and accounting.\n   Renew acceptance",
      "Renew acceptance of the rewritten head before delivery verification.",
    ]) assert.ok(delivery.includes(rule));
    assert.ok(delivery.includes("Keep all manual records and source chains."));
    await check("valid accepted history with reflowed no-rewrite rule", {
      [deliveryFile]: delivery.replace("Acceptance adds no commit or rewrite.", "Acceptance adds no commit\n   or rewrite."),
    }, true);
    const publishingFile = "docs/pr-publishing.md";
    const publishing = readFileSync(join(fixture, publishingFile), "utf8");
    for (const rule of [
      "At creation, describe why the change is needed and the planned change.",
      "For the final description at change completion, describe delivered results.",
      "This form adds no workflow accounting or progress table.",
    ]) {
      assert.ok(publishing.includes(rule));
    }
    for (const rule of [
      "Keep progress, decisions, and plan differences in the research log during implementation.",
      "Do not refresh the draft description after each track or marker.",
      "Before renewed merge handoff after fixes, refresh final-result text if the result or template changed.",
    ]) {
      assert.ok(publishing.includes(rule));
    }
    const rewriteLimit = "Only a user-chosen privacy rewrite permits rewriting history under the duties below.";
    assert.ok(workflow.includes(rewriteLimit));
    const handoffRule = "Follow [delivery-packages.md](delivery-packages.md) § Durable accounting in order.";
    assert.ok(publishing.includes(handoffRule));
    const notes = readFileSync(join(fixture, "docs/user-notes.md"), "utf8");
    const combinedPackage = notes.match(/Use \[delivery-packages\.md\]\(delivery-packages\.md\) § Change package[\s\S]*?(?=\n\n)/)?.[0];
    assert.ok(combinedPackage);
    for (const [file, heading] of [[workflowFile, "### Delivery history and accounting"], ["docs/user-notes.md", "### Final accounting preparation"]] as const) {
      const source = readFileSync(join(fixture, file), "utf8");
      assert.ok(source.includes(heading));
    }
    for (const [file, rule] of [
      ["docs/user-notes.md", "- every finding and its disposition."],
      [workflowFile, "Accepted history is delivery. Acceptance adds no commit or rewrite."],
      [workflowFile, "A bootstrap commit created to open a draft pull request uses\n`Bootstrap: <intent title>`."],
    ] as const) {
      const source = readFileSync(join(fixture, file), "utf8");
      assert.ok(source.includes(rule));
    }
    for (const rule of [
      "starts its body with",
      "Keep it fixed across pull request renames.",
      "with the complete line `Change: <change title>`",
    ] as const) {
      assert.ok(workflow.includes(rule));
    }
    await check("unrelated prose edit", { "README.md": readme.replace("Slate sends bounded actions", "Slate sends small, bounded actions") }, true);
    await check("new unreferenced nested document", { "docs/new/nested/unrelated.md": "# Notes\n\nThis document contains an unrelated note.\n" }, true);
    await check("harmless wrapping in reviewed list and loading paragraph", {
      "README.md": readme.replace(readmeReference, readmeReference.replace(" — the compact", " —\n  the compact")),
      [workflowFile]: workflow.replace("Immediately before preparing any track package or final change package, read\n", "Immediately before preparing any track\npackage or final change package, read\n"),
    }, true);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
