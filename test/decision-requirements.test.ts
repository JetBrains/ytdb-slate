import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { join } from "node:path"
import { test } from "node:test"
import { assignedDutyGroups } from "../verification/assigned-form-duties.ts"
import { RESPONSE_BYTES } from "../verification/decision-connection.mts"
import { REQUEST_BYTES, RUN_BYTES, runDecisionTests } from "../verification/run-decision-tests.mts"

type Targets = Record<string, string[]>
type Accounting = {
  exactChecks: Record<string, string>
  duties: Record<string, Targets>
  sentenceSweep: Record<string, { sentences: number, edits: number, groups: string[] }>
  assignedFormDutyCases: string[]
  assignedFormOtherCases: Targets
  otherCases: Record<string, Targets>
}

const root = join(import.meta.dirname, "..")
const file = join(root, "verification/decision-requirements.json")
const accounting: Accounting = JSON.parse(readFileSync(join(root, "verification/decision-case-accounting.json"), "utf8"))

const charters = "cb cn du gr lx nl pf pl ri se tq uf".split(" ").map(id => `docs/review-perspectives/${id}.md`)
const documents: Record<string, string[]> = {
  "no-design-in-commit-body": [],
  "no-single-commit-before-user-review": [],
  "no-routine-history-rewrite": [],
  "no-ban-on-separate-review-fixes": [],
  "design-authoring": ["docs/design-format.md"],
  "design-abstraction": ["docs/design-format.md", "docs/track-workflow.md", "docs/review-rules.md", "docs/recursive-workflow.md"],
  "design-handoff": ["docs/design-format.md", "docs/track-workflow.md"],
  "design-reference-access": ["docs/design-format.md", "docs/track-workflow.md", "docs/context-budget.md", "docs/review-rules.md", "docs/recursive-workflow.md", "docs/review-common-policy.md", "docs/review-implementation-input.md", ...charters],
  "shared-design-models": ["docs/design-format.md", "docs/track-workflow.md", "verification/README.md"],
  "shared-presentation": ["docs/design-format.md", "docs/track-workflow.md", "docs/maps.md", "docs/writing-guidance.md"],
  "task-note-handoff": ["docs/design-format.md", "docs/track-workflow.md", "docs/maps.md", "docs/review-rules.md", "docs/review-implementation-input.md"],
  "review-private-inputs": ["docs/review-rules.md", "docs/review-implementation-input.md", "docs/review-common-policy.md", "docs/track-workflow.md", "docs/change-records.md", ...charters],
  "design-adversary-input": ["docs/review-rules.md", "docs/track-workflow.md"],
  "stuck-fix-input": ["docs/review-rules.md", "docs/review-implementation-input.md"],
  "map-authoring": ["docs/maps.md", "docs/track-workflow.md"],
  "map-access": ["docs/maps.md", "docs/review-rules.md", "docs/review-implementation-input.md", "docs/track-workflow.md", "docs/change-records.md", "docs/review-common-policy.md", ...charters],
  "delivered-reviewer-authority": ["docs/review-rules.md", "docs/review-common-policy.md", "docs/review-implementation-input.md", ...charters],
}

const familyDigests: Record<string, string> = {
  "assigned-forms": "ee82d91d82699892cdbc048fccc8bb1a4ba94b97f8e38e08a79c2bce2c06adc1",
  "task-note-review": "92081b618c2e5a1a125d57b2682f6cd18d93e9d171633be4667ea6334c4ecdf3",
  "review-history": "e350bdd6df70b945994487a21047444827b4edb6187a5bad48a15c8c6e4e4f53",
}

const sweepCounts = {
  "docs/design-format.md": [56, 587],
  "docs/track-workflow.md": [34, 332],
  "docs/review-rules.md": [32, 441],
  "docs/review-implementation-input.md": [9, 116],
  "docs/maps.md": [33, 302],
}
const nativeCases = {
  "delivered-reviewer-input": [
    "research-log-permission", "private-rule-quote", "private-rule-hard-break",
    "private-rule-nonplain-heading", "duplicate-input-heading", "preface-private-override", "appendix-private-override",
    "escape-input-heading", "decimal-duplicate-input-heading", "quoted-duplicate-input-heading",
    "decimal-owner-input-heading",
    ...charters.map(path => "nonplain-charter-" + path.split("/").at(-1)!.replace(".md", "")),
  ],
  "map-access-delegation": ["drop-only-when-assigned", "drop-authorized-content-checker"],
  "design-reference-permissions": [
    "direct", "reference-definition", "line-wrapped-link", "worker-failure", "resume", "design-adversary", "review-rules",
  ],
}

const ids = (targets: Targets) => Object.values(targets).flat()
const matches = (actual: string[], expected: string[]) => assert.deepEqual(actual.toSorted(), expected.toSorted())
const checkTargets = (targets: Targets) => {
  for (const [target, cases] of Object.entries(targets)) {
    assert.ok(cases.length, target)
    const exact = target.startsWith("exact:")
    assert.ok(exact ? accounting.exactChecks[target.slice(6)]?.includes("contract-dispatch-context")
      : Object.hasOwn(documents, target), target)
  }
}

test("every assigned duty and sentence sweep owner has a named target", () => {
  matches(Object.keys(accounting.duties), Object.keys(assignedDutyGroups))
  for (const [group, rows] of Object.entries(assignedDutyGroups)) {
    const targets = accounting.duties[group]!
    checkTargets(targets)
    matches(ids(targets), rows.flatMap(([names]) => names.split(" ")))
  }
  matches(Object.keys(accounting.sentenceSweep), Object.keys(sweepCounts))
  const groups = Object.entries(assignedDutyGroups)
  const owners = Object.values(accounting.sentenceSweep).flatMap(row => row.groups)
  matches(owners, [...groups.map(([group]) => group), "shared-model"])
  for (const [path, [sentences, edits]] of Object.entries(sweepCounts)) {
    const row = accounting.sentenceSweep[path]!
    assert.deepEqual([row.sentences, row.edits], [sentences, edits], path)
    const count = row.groups.reduce((n, group) => n + groups.find(([name]) => name === group)![1].length, 0)
    assert.equal(count, sentences, path)
  }
})

test("every agreed removal identity is accounted without reading removed cases", () => {
  const allDuties = new Set(Object.values(accounting.duties).flatMap(ids))
  for (const id of accounting.assignedFormDutyCases) assert.ok(allDuties.has(id), id)
  checkTargets(accounting.assignedFormOtherCases)
  const assigned = [...accounting.assignedFormDutyCases, ...ids(accounting.assignedFormOtherCases)]
  matches(Object.keys(accounting.otherCases), ["task-note-review", "review-history", ...Object.keys(nativeCases)])
  for (const targets of Object.values(accounting.otherCases)) checkTargets(targets)
  for (const [family, cases] of Object.entries(nativeCases)) matches(ids(accounting.otherCases[family]!), cases)
  for (const [family, cases, count] of [
    ["assigned-forms", assigned, 246],
    ["task-note-review", ids(accounting.otherCases["task-note-review"]!), 7],
    ["review-history", ids(accounting.otherCases["review-history"]!), 17],
  ] as const) {
    assert.equal(cases.length, count, family)
    assert.equal(new Set(cases).size, count, family)
    assert.equal(createHash("sha256").update(cases.toSorted().join("\n")).digest("hex"), familyDigests[family], family)
  }
})

test("the full roster sends the required tracked documents and stays within the runner limits", { timeout: 10000 }, async () => {
  const shipped = execFileSync("git", ["ls-files", "-z", "--", "README.md", "CHANGELOG.md", "docs/"], { cwd: root })
    .toString("utf8").split("\0").filter(path => path.endsWith(".md"))
  const rows: { name: string, kind: string, documents: unknown }[] = JSON.parse(readFileSync(file, "utf8"))
  matches(rows.map(row => row.name), Object.keys(documents))
  const seen: { name: string, paths: string[], current: boolean, size: number }[] = []
  let replyBytes = 0
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    const { input, questions: [{ name }] } = JSON.parse(body.toString("utf8"))
    const evidence: { path: string, text: string }[] = JSON.parse(input)
    const paths = evidence.map(({ path }) => path)
    seen.push({ name, paths, size: body.length, current: evidence.every(({ path, text }) => readFileSync(join(root, path), "utf8") === text) })
    const reply = JSON.stringify({
      usage: { input_tokens: 0, output_tokens: 0 },
      answers: [{ name, type: "choice", choice: "satisfied", confidence: 1,
        probabilities: [{ value: "satisfied", probability: 1 }, { value: "not satisfied", probability: 0 }] }],
    })
    replyBytes = Math.max(replyBytes, Buffer.byteLength(reply))
    response.end(reply)
  })
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    const address = server.address()
    assert.ok(address && typeof address === "object")
    const result = await runDecisionTests(root, file, {
      configuration: () => ({ providers: { openai: { apiKey: "fixture", baseUrl: `http://127.0.0.1:${address.port}` } } }),
    }, AbortSignal.timeout(4000))
    assert.equal(result.exit, 0)
    matches(seen.map(request => request.name), Object.keys(documents))
    for (const { name, kind, documents: declared } of rows) {
      const expected = documents[name]!
      const request = seen.find(item => item.name === name)!
      if (expected.length === 0) {
        assert.equal(kind, "absence", name)
        assert.equal(declared, "all shipped Markdown", name)
        matches(request.paths, shipped)
      } else {
        assert.equal(kind, "presence", name)
        assert.deepEqual(declared, expected, name)
        assert.deepEqual(request.paths, expected, name)
      }
      assert.ok(request.current, name)
      assert.ok(request.size <= REQUEST_BYTES, name)
    }
    assert.ok(replyBytes <= RESPONSE_BYTES)
    assert.ok(seen.reduce((n, request) => n + request.size, 0) <= RUN_BYTES)
    console.log(JSON.stringify({ questions: seen.length, requestBytes: seen.map(({ size }) => size),
      totalRequestBytes: seen.reduce((n, request) => n + request.size, 0), maxFixtureResponseBytes: replyBytes }))
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
