import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join, relative, sep } from "node:path"
import { test } from "node:test"
import * as form from "../verification/assigned-form-duties.ts"
import {
  allowedDocument, REQUEST_BYTES, RUN_BYTES, RUN_REQUESTS, runDecisionTests, trackedInputs, workingText, type Requirement,
} from "../verification/run-decision-tests.mts"

type Binding = [owner: string, duty: string, target: string]
type Accounting = {
  owners: Record<string, string>
  duties: Record<string, string[]>
  extraSentenceDuties: Record<string, string[]>
  exactChecks: Record<string, string[]>
  sentenceSweep: Record<string, { sentences: number, edits: number, exact: string, groups: string[] }>
  cases: Record<string, Record<string, Binding[]>>
}

const root = join(import.meta.dirname, "..")
const read = (path: string) => readFileSync(join(root, path), "utf8")
const rosterText = read("verification/decision-requirements.json")
const roster: Requirement[] = JSON.parse(rosterText)
const accounting: Accounting = JSON.parse(read("verification/decision-case-accounting.json"))
const tracked = new Set(execFileSync("git", ["ls-files", "--cached", "--deduplicate", "-z"], {
  cwd: root, env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT },
  timeout: 5000, maxBuffer: 1024 * 1024,
}).toString("utf8").split("\0").filter(Boolean))
const shipped = [...tracked].filter(path => /^(?:README\.md|CHANGELOG\.md|docs\/.+\.md)$/s.test(path))
const absences = [
  "no-design-in-commit-body", "no-single-commit-before-user-review",
  "no-routine-history-rewrite", "no-ban-on-separate-review-fixes",
]
const requirement = (owner: string, duty: string) => owner === "shipped" ? duty : `${duty}-${owner}`
const sameMembers = (actual: string[], expected: string[], label: string) =>
  assert.deepEqual(actual.toSorted(), expected.toSorted(), label)
const sha = (text: string) => createHash("sha256").update(text).digest("hex")

const caseInventory = {
  "assigned-forms": [246, "ee82d91d82699892cdbc048fccc8bb1a4ba94b97f8e38e08a79c2bce2c06adc1"],
  "task-note-review": [7, "92081b618c2e5a1a125d57b2682f6cd18d93e9d171633be4667ea6334c4ecdf3"],
  "delivered-reviewer-input": [23, "dfbfbb23c2c6cfb04f4de8a6e51aca01b15aeea71d5c142e7d0807fa4bcb6059"],
  "map-access-delegation": [2, "4aa0ae69e0f9a4d03c0781e654f2e1bee628ef341fb36a1526cb7f1139eefddf"],
  "design-reference-permissions": [7, "4dab027ba2a774717ce14c64f4055af49d75ecbd45b91829f85b17b3b35ddaae"],
  "review-history": [17, "e350bdd6df70b945994487a21047444827b4edb6187a5bad48a15c8c6e4e4f53"],
  "history-word-check": [1, "f73026a87510bff9701b530971839cf35e9a5ccf4bca8b9a5a31ac6a2786aeaa"],
} as const

const retained = {
  "owned-form-blocks": ["assignedFormProblems", "ownedSentenceProblems", "ownedFormProblems"],
  "plain-headings": ["hasNonPlainHeading", "implementationInputProblems"],
  "owner-uniqueness": ["formSection", "implementationInputProblems"],
  "design-whole-reference": ["assignedFormProblems", "workerFormReferences", "sameBlocks"],
  "model-credit-occurrence": ["acceptsAssignedForms", "hasOnce"],
  "shared-model-blocks": ["modelProblems", "sameBlocks"],
  "delivered-input-blocks": ["deliveredProblems", "implementationInputProblems", "wholeImplementationInputProblems"],
  "map-whole-reference": ["assignedFormProblems", "workerFormReferences", "sameBlocks"],
  "design-reference-registration": ["onlyDesign", "scan", "references"],
}

const sourcePaths = [
  "verification/resolver-checks.mjs", "verification/assigned-form-duties.ts", "test/workflow-context-budget.test.ts",
]
const source = sourcePaths.map(read)

// Recognize the declaration forms used by the retained checks. Ignore text
// in comments and literals. This scan does not resolve aliases or type flow.
// The scan recognizes selected source spellings: text inside a nested template literal can count as a declaration,
// text in a comment can count as a call, and a real call need not affect the result, but deleting or renaming a
// predicate or removing a call still fails when the required spelling is absent.
const declarationLines = (sourceText: string) => sourceText.replace(
  /\/\*[\s\S]*?\*\/|\/\/[^\n]*|(?<=[(=,:!?])[ \t]*\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[dgimsuvy]*|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`/g,
  token => token.replace(/[^\n]/g, " "),
)

function checkExact(checks: Accounting["exactChecks"], sources: string[]) {
  assert.deepEqual(checks, retained, "retained exact predicate names")
  const [resolver, helpers, references] = sources as [string, string, string]
  const declared = sources.map(declarationLines)
  for (const predicate of new Set(Object.values(checks).flat())) {
    const definition = new RegExp(`^[\\t ]*(?:export )?(?:function ${predicate}\\(|const ${predicate} =)`, "m")
    assert.ok(declared.some(text => definition.test(text)), `missing exact predicate ${predicate}`)
  }
  assert.equal(form.hasNonPlainHeading("## Plain heading"), false)
  assert.equal(form.hasNonPlainHeading("## **Nonplain heading**"), true)
  for (const [text, anchors] of [
    [resolver, [
      'checkAll("contract-dispatch-context",',
      "acceptsAssignedForms(formDocs)",
      "problems = assignedFormProblems(docs)",
      "ownedSentenceProblems(file, heading, groups, docs[file])",
      "ownedFormProblems(source, heading, formSection(sectionFixtures[file], heading), groups)",
      "hasNonPlainHeading(docs[file])",
      "Object.entries(workerFormReferences).flatMap",
      "sameBlocks(formBlocks(docs[file]), formBlocks(expected))",
      "hasOnce(sectionText(docs.design, modelHeading), formCredit)",
      'hasOnce(normalizeText(Object.values(docs).join("\\n")), formCredit)',
      "...modelProblems(docs)",
      "sameBlocks(workflowModel, designModel)",
      "implementationInputProblems(delivered)",
      "wholeImplementationInputProblems(delivered.slice(",
    ]],
    [helpers, [
      'if (headings.get(owner) !== 1) return null',
      'return form(source) === "plain-heading"',
      "return ownedFormProblems(delivered, implementationOwner",
      'return sameBlocks(formBlocks(input), expected) ? [] : ["implementation-whole-input"]',
    ]],
    [references, [
      "onlyDesign(inputs)",
      'keys(scan(inputs).filter((r) => r.target === "design-format.md")), keys(authorized)',
      "Object.entries(sources).flatMap",
    ]],
  ] as const) {
    for (const anchor of anchors) assert.ok(text.includes(anchor), `missing exact check use: ${anchor}`)
  }
}

const sweep = {
  design: [56, 587, ["design-readers", "design-purpose", "design-reminder", "shared-model", "design-credit", "design-handoff"]],
  workflow: [34, 332, ["workflow-abstraction", "shared-model", "workflow-form", "workflow-omissions", "workflow-notes"]],
  reviews: [32, 441, ["review-private", "review-adversary-input", "review-map", "review-episode-exception", "review-parent",
    "review-episode-selection", "review-episode-integrity"]],
  implementation: [9, 116, ["implementation-private"]],
  map: [33, 302, ["map-readers", "map-form", "map-questions"]],
} as const

const isFile = (path: string) => lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile() === true

function checkRoster(rows: Requirement[], data: Accounting, index = tracked, exists = isFile) {
  assert.ok(index.has("verification/decision-requirements.json"), "untracked roster")
  const byName = new Map<string, Requirement>()
  for (const row of rows) {
    sameMembers(Object.keys(row), ["name", "kind", "documents", "condition"], row.name)
    assert.match(row.name, /^[a-z][a-z0-9-]{0,63}$/)
    assert.ok(!byName.has(row.name), `duplicate requirement ${row.name}`)
    assert.ok(typeof row.condition === "string" && row.condition.trim(), `empty condition ${row.name}`)
    byName.set(row.name, row)
    if (row.kind === "absence") {
      assert.equal(row.documents, "all shipped Markdown", row.name)
    } else {
      assert.equal(row.kind, "presence", row.name)
      assert.ok(Array.isArray(row.documents) && row.documents.length === 1, `one owner document: ${row.name}`)
      const [path] = row.documents as [string]
      assert.ok(index.has(path), `untracked document ${path}`)
      assert.ok(exists(path), `missing or nonregular document ${path}`)
    }
  }
  sameMembers(rows.filter(row => row.kind === "absence").map(row => row.name), absences, "absence requirements")
  sameMembers(Object.keys(data.owners), Object.keys(data.duties), "owner paths")
  for (const [owner, duties] of Object.entries(data.duties)) {
    const path = data.owners[owner]
    for (const duty of duties) {
      const name = requirement(owner, duty)
      const row = byName.get(name)
      assert.ok(row?.kind === "presence", `missing duty requirement ${name}`)
      assert.deepEqual(row.documents, [path], name)
      byName.delete(name)
    }
  }
  sameMembers([...byName.keys()], absences, "requirements without a duty")
  const conditions = new Map(rows.map(row => [row.name, row.condition]))
  const duties = Object.entries(data.duties).flatMap(([owner, names]) => names.map(duty =>
    [owner, duty, data.owners[owner], conditions.get(requirement(owner, duty))]))
  const absent = absences.map(name => ["shipped", name, "all shipped Markdown", conditions.get(name)])
  const paths = Object.entries(data.owners).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  assert.equal(sha(JSON.stringify(paths)), "2f3d3ef16242576c79cf3a0c2ff1860314bd7ac17a7c7aec69460176a10fc880", "reviewed owner documents")
  // Pin reviewed wording. This comparison does not judge the condition's meaning.
  assert.equal(sha(JSON.stringify([...duties, ...absent].sort())),
    "f3a392b6296a0c9dfd1887f0542b7a964ec29ae9a727b3b5760903c82eb9fdcc", "reviewed requirement conditions")
}

function checkSweep(data: Accounting) {
  sameMembers(Object.keys(data.sentenceSweep), Object.keys(sweep), "sentence sweep owners")
  assert.equal(sha(JSON.stringify(Object.entries(data.extraSentenceDuties).sort())),
    "60e788466a0ff82c4956579f562c6c82cc13104d10f3864f1cfb2c5cedcbfb8d", "reviewed extra sweep duties")
  const groupNames: string[] = []
  for (const [owner, [sentences, edits, groups]] of Object.entries(sweep)) {
    const row = data.sentenceSweep[owner]!
    assert.deepEqual(row, { sentences, edits, groups, exact: owner === "implementation" ? "delivered-input-blocks" : "owned-form-blocks" }, owner)
    const sourceRows = groups.flatMap(group => form.assignedDutyGroups[group].map(([ids]) => ids))
    assert.equal(sourceRows.length, sentences, owner)
    for (const duty of sourceRows.flatMap(ids => ids.split(" "))) {
      for (const id of [duty, ...(data.extraSentenceDuties[duty] ?? [])]) {
        assert.ok(data.duties[owner]?.includes(id), `missing sweep duty ${id} in ${owner}`)
      }
    }
    groupNames.push(...groups)
  }
  sameMembers(groupNames, [...Object.keys(form.assignedDutyGroups), "shared-model"], "sweep groups")
}

function checkCases(data: Accounting) {
  sameMembers(Object.keys(data.cases), Object.keys(caseInventory), "case families")
  const bindings = []
  for (const [family, [count, digest]] of Object.entries(caseInventory)) {
    const cases = data.cases[family]!
    const ids = Object.keys(cases).sort()
    assert.equal(ids.length, count, `case count for ${family}`)
    assert.equal(sha(ids.join("\n")), digest, `case identities for ${family}`)
    for (const id of ids) {
      const targets = cases[id]!
      assert.ok(Array.isArray(targets) && targets.length > 0, `case without target: ${id}`)
      for (const [owner, duty, target] of targets) {
        if (owner === "shipped") {
          assert.ok(absences.includes(duty), id)
          assert.equal(target, duty, `wrong duty target: ${id}`)
        } else if (target.startsWith("exact:")) {
          assert.ok(Object.hasOwn(data.owners, owner) && Object.hasOwn(retained, duty), id)
          assert.equal(target, "exact:" + duty, id)
        } else {
          assert.ok(data.duties[owner]?.includes(duty), id)
          assert.equal(target, requirement(owner, duty), `wrong duty target: ${id}`)
        }
      }
      bindings.push([family, id, targets])
    }
  }
  assert.equal(sha(JSON.stringify(bindings.sort())), "6944131ab0ea13c088fac8123620b867b4d8af017bdfb67940e255a76fbcbd4a",
    "reviewed case and duty bindings")
}

test("every duty, owner copy and agreed removal case has a target", () => {
  checkRoster(roster, accounting)
  checkSweep(accounting)
  checkCases(accounting)
  checkExact(accounting.exactChecks, source)
  assert.ok(Buffer.byteLength(rosterText) <= 128 * 1024, "roster file limit")
})

test("accounting rejects a missing duty, missing copy, absent target, or swapped valid target", () => {
  const without = (name: string) => roster.filter(row => row.name !== name)
  for (const name of ["author-off-goal-disclosure-design", "direct-children-recursive"]) {
    assert.throws(() => checkRoster(without(name), accounting), new RegExp(`missing duty requirement ${name}`))
  }
  const changed = structuredClone(accounting)
  const cases = changed.cases["review-history"]!
  const fold = cases["fold-corrections"]!
  cases["fold-corrections"] = []
  assert.throws(() => checkCases(changed), /case without target: fold-corrections/)
  cases["fold-corrections"] = [[fold[0]![0], fold[0]![1], "no-single-commit-before-user-review"]]
  assert.throws(() => checkCases(changed), /wrong duty target: fold-corrections/)
  cases["fold-corrections"] = [["shipped", "no-single-commit-before-user-review", "no-single-commit-before-user-review"]]
  assert.throws(() => checkCases(changed), /reviewed case and duty bindings/)
})

test("exact check labels cannot substitute for source predicates", () => {
  const changed = structuredClone(accounting.exactChecks)
  changed["plain-headings"] = ["nonexistentFunction", "contract-dispatch-context"]
  assert.throws(() => checkExact(changed, source), /retained exact predicate names/)
  for (const decoy of [
    "",
    "// function hasNonPlainHeading\n",
    "/*\nexport function hasNonPlainHeading(source: string) {\n*/\n",
    'const text = "function hasNonPlainHeading(source: string) {"\n',
    "const text = `\nexport function hasNonPlainHeading(source: string) {\n`\n",
  ]) {
    const withoutPredicate = source.map(text => text.replace(
      "export function hasNonPlainHeading", decoy + "export function renamedPredicate",
    ))
    assert.throws(() => checkExact(accounting.exactChecks, withoutPredicate), /missing exact predicate hasNonPlainHeading/)
  }
})

test("reviewed wording rejects a copied, swapped or reversed condition", () => {
  const rejects = (change: (conditions: Map<string, Requirement>) => void) => {
    const rows = structuredClone(roster)
    change(new Map(rows.map(row => [row.name, row])))
    assert.throws(() => checkRoster(rows, accounting), /reviewed requirement conditions/)
  }
  rejects(rows => {
    const path = rows.get("common-metadata-reviews")!
    const follow = rows.get("common-metadata-no-follow-reviews")!
    path.condition = follow.condition
  })
  rejects(rows => {
    const notes = rows.get("implementation-no-notes-implementation")!
    const logs = rows.get("implementation-no-research-logs-implementation")!
    const original = notes.condition
    notes.condition = logs.condition
    logs.condition = original
  })
  rejects(rows => {
    const readDesign = rows.get("author-only-design")!
    readDesign.condition = readDesign.condition.replace("must read", "must not read")
  })
})

test("presence requires one existing tracked owner document", () => {
  const rows = structuredClone(roster)
  const row = rows.find(row => row.kind === "presence")!
  assert.equal(row.kind, "presence")
  const [path] = row.documents as [string]
  row.documents.push("docs/maps.md")
  assert.throws(() => checkRoster(rows, accounting), /one owner document/)
  row.documents.pop()
  assert.throws(() => checkRoster(rows, accounting, tracked, candidate => candidate !== path && isFile(candidate)),
    /missing or nonregular document/)
  assert.throws(() => checkRoster(rows, accounting, new Set([...tracked].filter(candidate => candidate !== path))),
    /untracked document/)
})

test("one run sends every whole current document to a local test server", { timeout: 30000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "slate-decision-requirements-"))
  const rosterFile = join(directory, "requirements.json")
  const byName = new Map(roster.map(row => [row.name, row]))
  const expected = roster.flatMap(row =>
    (row.kind === "presence" ? row.documents : shipped).map(path => JSON.stringify([row.name, path])))
  const seen = new Set<string>()
  const chatVotes = new Map<string, number>()
  const byCondition = new Map(roster.flatMap(row => (row.kind === "presence" ? row.documents : shipped)
    .map(path => [JSON.stringify([row.condition, path]), row] as const)))
  assert.equal(byCondition.size, expected.length)
  const documents = new Map<string, string>()
  let totalBytes = 0
  let chatBytes = 0
  let maxPresenceBytes = 0
  let maxAbsenceBytes = 0
  let requestError: unknown
  const server = createServer(async (request, response) => {
    try {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const body = Buffer.concat(chunks)
      const payload = JSON.parse(body.toString("utf8"))
      const chat = payload.model === "claude-haiku-5-5"
      const evidence: { path: string, text: string }[] = JSON.parse(chat ? payload.messages[0].content : payload.input)
      const path = evidence[0]?.path
      const suffix = "\nReply with exactly one label: satisfied or not satisfied."
        + " Do not add formatting marks, quotation marks, punctuation, an explanation, or any other text."
      const instructions: string = chat ? payload.system.slice(0, -suffix.length) : payload.questions[0].instructions
      const row = chat ? byCondition.get(JSON.stringify([instructions.slice(instructions.indexOf("\n\n") + 2), path]))
        : byName.get(payload.questions[0].name)
      assert.ok(row)
      const { name } = row
      assert.ok(instructions.endsWith("\n\n" + row.condition), name)
      if (chat) assert.ok(payload.system.endsWith(suffix), name)
      assert.ok(path && (row.kind === "presence" ? row.documents : shipped).includes(path), name)
      assert.ok(documents.has(path), path)
      assert.deepEqual(evidence, [{ path, text: documents.get(path) }], name)
      assert.ok(body.length <= REQUEST_BYTES, name)
      const identity = JSON.stringify([name, path])
      if (chat) {
        chatBytes += body.length
        const vote = (chatVotes.get(identity) ?? 0) + 1
        chatVotes.set(identity, vote)
        assert.ok(vote <= 5)
        response.end(JSON.stringify({
          type: "message", role: "assistant", stop_reason: "end_turn",
          usage: { input_tokens: Math.floor(body.length / 4), output_tokens: 221 },
          content: [{ type: "text", text: vote === 3 || vote === 4 ? "not satisfied" : "satisfied" }],
        }))
        return
      }
      assert.ok(!seen.has(identity), `repeated question ${identity}`)
      seen.add(identity)
      totalBytes += body.length
      if (row.kind === "presence") maxPresenceBytes = Math.max(maxPresenceBytes, body.length)
      else maxAbsenceBytes = Math.max(maxAbsenceBytes, body.length)
      response.end(JSON.stringify({
        usage: { input_tokens: 0, output_tokens: 0 },
        answers: [{ name, type: "choice", choice: "satisfied", confidence: 1,
          probabilities: [{ value: "satisfied", probability: 1 }, { value: "not satisfied", probability: 0 }] }],
      }))
    } catch (error) {
      requestError = error
      response.writeHead(500).end()
    }
  })
  try {
    const git = (...args: string[]) => execFileSync("git", args, {
      cwd: directory, env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT },
      timeout: 5000, stdio: "pipe",
    })
    const checkout = realpathSync(root)
    const trackedFiles = trackedInputs(checkout, "verification/decision-requirements.json")
    const sources = new Set([...shipped, ...roster.flatMap(row => row.kind === "presence" ? row.documents : [])])
    const copies = [...sources].map(path => {
      assert.ok(typeof path === "string" && allowedDocument(path) && trackedFiles.get(path) === true,
        "Expected a permitted tracked file")
      const text = workingText(checkout, path)
      const destination = join(directory, path)
      assert.equal(relative(directory, destination).split(sep).join("/"), path)
      documents.set(path, text)
      return { destination, text }
    })
    git("init", "-q")
    for (const { destination, text } of copies) {
      mkdirSync(dirname(destination), { recursive: true })
      writeFileSync(destination, text, { flag: "wx" })
    }
    writeFileSync(rosterFile, rosterText)
    git("add", "--", ".")
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve))
    const address = server.address()
    assert.ok(address && typeof address === "object")
    const result = await runDecisionTests(directory, rosterFile, {
      methods: { methods: { single: { kind: "single", votes: { "gpt-6-luna": 1 } } },
        defaults: { presence: "single", absence: "single" } },
      configuration: () => ({ providers: { openai: { apiKey: "fixture", baseUrl: `http://127.0.0.1:${address.port}` } } }),
    }, AbortSignal.timeout(15000))
    if (requestError) throw requestError
    assert.equal(result.exit, 0)
    sameMembers([...seen], expected, "sent questions")
    const largest = await runDecisionTests(directory, rosterFile, {
      methods: { methods: { five: { kind: "majority", votes: { "claude-haiku-5-5": 5 }, effort: "medium" } },
        defaults: { presence: "five", absence: "five" } },
      configuration: () => ({ providers: { anthropic: { apiKey: "fixture", baseUrl: `http://127.0.0.1:${address.port}` } } }),
    }, AbortSignal.timeout(15000))
    if (requestError) throw requestError
    assert.equal(largest.exit, 0)
    sameMembers([...chatVotes.keys()], expected, "sent five-vote questions")
    assert.ok([...chatVotes.values()].every(votes => votes === 5))
    assert.equal(largest.answers.length, seen.size * 5)
    assert.ok(largest.answers.length <= RUN_REQUESTS && chatBytes <= RUN_BYTES)
    assert.ok(totalBytes <= RUN_BYTES)
    console.log(JSON.stringify({ questions: seen.size, shippedDocuments: shipped.length, rosterBytes: Buffer.byteLength(rosterText),
      maxPresenceBytes, maxAbsenceBytes, totalBytes, chatBytes, chatRequests: largest.answers.length }))
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(directory, { recursive: true, force: true })
  }
})
