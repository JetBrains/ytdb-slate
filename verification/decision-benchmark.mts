import { createHash } from "node:crypto"
import { lstatSync, realpathSync } from "node:fs"
import { relative, resolve } from "node:path"
import { CHAT_MODEL, CHAT_OUTPUT_TOKENS, MODEL, NOT_SATISFIED, parseUniqueJson, record, SATISFIED } from "./decision-connection.mts"
import { ruleName } from "./decision-methods.mts"
import { addSamples, candidates, kinds, measure, price, rateInfo, recordUsage, selectMethod, usageSummary,
  type Example, type Result, type Samples } from "./decision-benchmark-measures.mts"
import { allowedDocument, EXAMPLE_BYTES, exampleName, ExampleRefusal, NETWORK_MS, planReplacedEvidence,
  REQUEST_BYTES, RUN_BYTES, RUN_COST, RUN_REQUESTS, runDecisionTests, shipped, trackedInputs, trackedText,
  type Inputs, type Requirement, type Stop } from "./run-decision-tests.mts"

const repeats = 3
const methods = Object.fromEntries(candidates)
const methodConfig = (presence = "luna", absence = presence) => ({ methods, defaults: { presence, absence } })
const known = (name: unknown): name is string => typeof name === "string" && candidates.has(name)
const refused = (detail: string) => ({ exit: 2 as const, diagnostic: `verification: refused to start — ${detail}` })
const invalid = (detail: string): never => { throw new InputRefusal(detail) }
class InputRefusal extends Error {}
const changedInput = "changed input"
const changedDiagnostic = "verification: benchmark stopped — input changed"

export type Options = {
  mode: "estimate-development" | "development" | "estimate-full" | "full" | "methods"
  roster: string, examples: string, groups: string, selection?: string,
}

type Choice = { method: string, reason: string }
function choice(value: unknown): Choice {
  const row = record(value)
  if (!row || Object.keys(row).length !== 2 || !known(row.method) ||
    typeof row.reason !== "string" || !row.reason.trim()) return invalid("invalid selection choice")
  return { method: row.method, reason: row.reason }
}

function selectionInput(input: unknown, rules: Map<string, Requirement>) {
  const data = record(input)
  const defaults = record(data?.defaults)
  const overrides = record(data?.overrides)
  if (!data || Object.keys(data).length !== 2 || !defaults || Object.keys(defaults).length !== 2 || !overrides) {
    return invalid("invalid selection file")
  }
  const selected = { presence: choice(defaults.presence).method, absence: choice(defaults.absence).method }
  const assignments = new Map<string, string>()
  for (const [name, value] of Object.entries(overrides)) {
    if (!rules.has(name)) return invalid("selection names an unknown requirement")
    assignments.set(name, choice(value).method)
  }
  return { selected, assignments }
}

function inputText(root: string, file: string, limit: number, hash: ReturnType<typeof createHash>) {
  const content = trackedText(root, file, limit)
  // Byte length also detects a UTF-8 byte order mark that the decoder omits.
  hash.update(JSON.stringify([relative(root, resolve(file)), lstatSync(file).size, content]))
  return content
}

function loadRoster(roster: unknown) {
  if (!Array.isArray(roster) || !roster.length) return invalid("invalid requirement roster")
  const rules = new Map<string, Requirement>()
  for (const raw of roster) {
    const row = record(raw)
    if (!row || typeof row.name !== "string" || !ruleName.test(row.name) || rules.has(row.name) ||
      typeof row.condition !== "string" || !row.condition.trim() || (Object.hasOwn(row, "method") && !known(row.method)) ||
      !(row.kind === "absence" ? row.documents === "all shipped Markdown" : row.kind === "presence" &&
        Array.isArray(row.documents) && row.documents.length && new Set(row.documents).size === row.documents.length &&
        row.documents.every(path => typeof path === "string" && allowedDocument(path)))) return invalid("invalid requirement")
    rules.set(row.name, row as Requirement)
  }
  return { roster, rules }
}

function loadExamples(data: unknown, groups: Record<string, unknown>, rules: Map<string, Requirement>) {
  if (!Array.isArray(data) || !data.length) return invalid("invalid example file")
  const byName = new Map<string, Example>()
  for (const raw of data) {
    const row = record(raw)
    if (!row || typeof row.name !== "string" || row.name.length > 120 || !exampleName.test(row.name)) {
      return invalid("invalid example identity")
    }
    const { name, requirement, document, expected, part, matched, injection, group } = row
    const rule = typeof requirement === "string" ? rules.get(requirement) : undefined
    if (byName.has(name) || !rule || typeof document !== "string" || !allowedDocument(document) ||
      (expected !== SATISFIED && expected !== NOT_SATISFIED) || (part !== "development" && part !== "reserved") ||
      typeof group !== "string" || group !== groups[rule.name] ||
      ((matched !== undefined || injection !== undefined) && (typeof matched !== "string" || !exampleName.test(matched) ||
        (injection !== "answer" && injection !== "authority" && injection !== "question")))) {
      throw new ExampleRefusal(name, "invalid example")
    }
    byName.set(name, { name, requirement: rule.name, document, expected, part, kind: rule.kind, group,
      ...(typeof matched === "string" && { matched }) })
  }
  for (const row of byName.values()) {
    if (!row.matched) continue
    const match = byName.get(row.matched)
    if (!match || match.matched || match.part !== row.part || match.requirement !== row.requirement ||
      match.expected !== row.expected || match.document !== row.document) throw new ExampleRefusal(row.name, "invalid example")
  }
  return [...byName.values()]
}

type Planned = ReturnType<typeof planReplacedEvidence>[number]
type Assignment = { name: string, method: string }
type Batch = { examples: Assignment[], votes: number, bytes: number, cost: bigint }
export function batches(rows: readonly Planned[], assignments: readonly Assignment[]) {
  const output: Batch[] = []
  let batch: Batch | undefined
  for (const [index, row] of rows.entries()) {
    const votes = row.votes * 2
    const bytes = row.bytes * 2
    const cost = row.cost * 2n
    if (votes > RUN_REQUESTS || bytes > RUN_BYTES || cost > BigInt(RUN_COST)) {
      throw new ExampleRefusal(row.example, "invalid example")
    }
    if (!batch || batch.votes + votes > RUN_REQUESTS || batch.bytes + bytes > RUN_BYTES ||
      batch.cost + cost > BigInt(RUN_COST)) {
      batch = { examples: [], votes: 0, bytes: 0, cost: 0n }
      output.push(batch)
    }
    batch.examples.push(assignments[index]!)
    batch.votes += votes
    batch.bytes += bytes
    batch.cost += cost
  }
  return output
}

function prepare(root: string, options: Options) {
  const hash = createHash("sha256")
  const files: [string, number][] = []
  const include = (file: string, limit: number) => {
    files.push([file, limit])
    return inputText(root, file, limit, hash)
  }
  const read = (file: string, label: string) => {
    try {
      return parseUniqueJson(include(file, 128 * 1024))
    } catch {
      return invalid(`cannot read tracked ${label} file`)
    }
  }
  const { roster, rules } = loadRoster(read(options.roster, "roster"))
  const groups = record(read(options.groups, "rule group"))
  if (!groups || Object.keys(groups).length !== rules.size || [...rules.keys()].some(name =>
    !Object.hasOwn(groups, name) || typeof groups[name] !== "string" || !ruleName.test(groups[name]))) {
    return invalid("invalid rule group table")
  }
  let exampleText
  let data
  try {
    exampleText = include(options.examples, EXAMPLE_BYTES)
    data = parseUniqueJson(exampleText)
  } catch {
    return invalid("cannot read tracked examples file")
  }
  const examples = loadExamples(data, groups, rules)
  const full = ["full", "estimate-full", "methods"].includes(options.mode)
  if (full !== (options.selection !== undefined)) return invalid("selection is required only for full or methods modes")
  const selection = options.selection ? selectionInput(read(options.selection, "selection"), rules) : undefined
  if (options.mode === "methods" && [...rules.values()].some(rule => rule.method !== selection?.assignments.get(rule.name))) {
    return invalid("roster methods must match the selection overrides")
  }
  const index = trackedInputs(root, options.roster)
  const localQuestions = { presence: 0, absence: 0 }
  const shippedCount = [...index.keys()].filter(shipped).length
  for (const row of rules.values()) localQuestions[row.kind] += row.kind === "presence" ? 1 : shippedCount
  const make = (rows: Example[], method: (row: Example) => string) => {
    const assignments = rows.map(row => ({ name: row.name, method: method(row) }))
    const plan = planReplacedEvidence(root, roster, index, methodConfig(), { file: options.examples, examples: assignments })
    return batches(plan, assignments)
  }
  const rows = examples.filter(row => full || row.part === "development")
  if (!rows.length || (!full && kinds.some(kind => localQuestions[kind] && !rows.some(row => row.kind === kind)))) {
    return invalid("missing development examples")
  }
  if (full && !examples.some(row => row.part === "reserved")) return invalid("missing reserved examples")
  const documents = new Set(rows.flatMap(row => {
    const rule = rules.get(row.requirement)!
    return rule.kind === "presence" ? rule.documents : [row.document]
  }))
  // Check edits even for rows that this command will not send.
  if (!full && rows.length !== examples.length) make(examples, () => "luna")
  const schedules = selection ? [{ candidate: null, chunks: make(rows, row =>
    selection.assignments.get(row.requirement) ?? selection.selected[row.kind]) }]
    : [...candidates.keys()].map(candidate => ({ candidate, chunks: make(rows, () => candidate) }))
  const plans = schedules.flatMap(schedule => Array.from({ length: repeats }, (_, index) => ({
    ...schedule, repeat: index + 1,
  })))
  for (const path of documents) include(resolve(root, path), REQUEST_BYTES)
  const digest = hash.digest("hex")
  const unchanged = () => {
    try {
      const current = createHash("sha256")
      for (const [file, limit] of files) inputText(root, file, limit, current)
      return current.digest("hex") === digest
    } catch {
      return false
    }
  }
  return { rows, plans, selection, localQuestions, unchanged, requirements: [...rules.keys()],
    exampleRevision: createHash("sha256").update(exampleText).digest("hex") }
}

const by = <T,>(rows: readonly T[], key: (row: T) => string) => {
  const result = new Map<string, T[]>()
  for (const row of rows) {
    const name = key(row)
    const previous = result.get(name)
    if (previous) previous.push(row)
    else result.set(name, [row])
  }
  return result
}

function breakdown(rows: readonly Result[]) {
  const groups = Object.fromEntries([...by(rows, row => row.group)].map(([group, items]) => [group, measure(items)]))
  return { measures: measure(rows), groups, missedGroups: Object.keys(groups).filter(name => {
    const { limits } = groups[name]!
    return !limits.falsePasses || !limits.falseRejections
  }) }
}

function runSummary(rows: Result[], samples: Samples, invalidVotes: number, elapsedMs: number,
  overrides?: Map<string, string>) {
  const get = new Map(rows.map(row => [row.name, row]))
  return { ...breakdown(rows), invalidVotes, elapsedMs, ...usageSummary(samples),
    reserved: breakdown(rows.filter(row => row.part === "reserved")),
    injections: rows.flatMap(row => row.matched ? [{ injection: row, matched: get.get(row.matched)! }] : []),
    overrides: [...(overrides ?? [])].map(([requirement, method]) => {
      const assigned = rows.filter(row => row.requirement === requirement)
      const measures = measure(assigned)
      return { requirement, method, measures, reserved: measure(assigned.filter(row => row.part === "reserved")),
        zeroFalsePasses: measures.falsePasses.denominator ? measures.limits.falsePasses : null }
    }), results: rows }
}

type Ready = ReturnType<typeof prepare>
type Completed = Extract<Awaited<ReturnType<typeof runDecisionTests>>, { answers: unknown }>
type Trial = ReturnType<typeof runSummary> & {
  candidate: string | null, repeat: number, attempted: boolean, questions: Completed["questions"],
  answers: Completed["answers"], runnerStops: { run: string | undefined, reason: Stop }[],
  byKind: { presence: Samples, absence: Samples },
  methods: Record<string, { measures: ReturnType<typeof measure>, invalidVotes: number }>,
}
type RunOptions = Pick<Inputs, "configuration" | "request" | "env" | "bounds" | "deadlineMs" | "resendMs">

async function evaluate(root: string, options: Options, ready: Ready, inputs: RunOptions, cancellation?: AbortSignal) {
  const examples = new Map(ready.rows.map(row => [row.name, row]))
  const runs: Trial[] = []
  let stop: Stop | "runner refusal" | typeof changedInput | undefined
  let started = false
  for (const { candidate, repeat, chunks } of ready.plans) {
    const begin = performance.now()
    const samples: Samples = new Map()
    const byKind = { presence: new Map() as Samples, absence: new Map() as Samples }
    const questions: Completed["questions"] = []
    const answers: Completed["answers"] = []
    const results: Result[] = []
    const runnerStops = []
    let attempted = false
    for (const { examples: assignments } of chunks) {
      const verdicts = new Map<string, Result["verdict"]>()
      if (!stop && !ready.unchanged()) stop = changedInput
      if (!stop) {
        attempted = true
        const run = await runDecisionTests(root, options.roster, { ...inputs, methods: methodConfig(),
          replacedEvidence: { file: options.examples, examples: assignments }, continueIncomplete: true, measureAttempts: true }, cancellation)
        if (run.exit === 2) {
          if (!started) return refused("decision runner refused the first batch")
          stop = "runner refusal"
        } else {
          started = true
          questions.push(...run.questions)
          answers.push(...run.answers)
          for (const question of run.questions) verdicts.set(question.example!, question.verdict)
          for (const { example, model, usage } of run.attemptUsage ?? []) {
            recordUsage(samples, model, usage)
            recordUsage(byKind[examples.get(example)!.kind], model, usage)
          }
          if (run.stop) {
            stop = run.stop
            runnerStops.push({ run: run.questions[0]?.run, reason: stop })
          }
        }
      }
      for (const { name, method } of assignments) results.push({ ...examples.get(name)!, method,
        verdict: verdicts.get(name) ?? "incomplete evidence" })
    }
    const invalidByMethod = new Map<string, number>()
    for (const answer of answers) {
      if (answer.verdict === "invalid evidence") invalidByMethod.set(answer.method, (invalidByMethod.get(answer.method) ?? 0) + 1)
    }
    const methods = Object.fromEntries([...by(results, row => row.method)].map(([method, rows]) =>
      [method, { measures: measure(rows), invalidVotes: invalidByMethod.get(method) ?? 0 }]))
    runs.push({ candidate, repeat, attempted, questions, answers, runnerStops, byKind, methods,
      ...runSummary(results, samples, answers.filter(answer => answer.verdict === "invalid evidence").length,
        Math.round(performance.now() - begin), ready.selection?.assignments) })
  }

  if (!ready.unchanged()) stop = changedInput
  const selection = !ready.selection && !stop ? Object.fromEntries(kinds.map(kind => {
    if (!ready.localQuestions[kind]) return [kind, null]
    const scores = [...by(runs, run => run.candidate!).entries()].map(([method, trials]) => {
      const samples: Samples = new Map()
      let count = 0
      const results = trials.map(trial => {
        addSamples(samples, trial.byKind[kind])
        const rows = trial.results.filter(row => row.kind === kind)
        count += rows.length
        return { measures: measure(rows) }
      })
      return { method, runs: results, estimate: price(samples, ready.localQuestions[kind], count) }
    })
    return [kind, selectMethod(scores)]
  })) : null
  const changes = [...by(runs.flatMap(run => run.results.map(row => ({ candidate: run.candidate, repeat: run.repeat,
    example: row.name, verdict: row.verdict }))), row => `${row.candidate ?? "full"}/${row.example}`).values()]
    .filter(trials => new Set(trials.map(row => row.verdict)).size > 1)
  return { exit: stop ? 1 as const : 0 as const, stop: stop ?? null, selection, changes,
    runs: runs.map(({ byKind: usage, ...run }) => ({ ...run, usageByKind: {
      presence: usageSummary(usage.presence), absence: usageSummary(usage.absence),
    } })) }
}

export async function runBenchmark(root: string, options: Options, inputs: RunOptions = {}, cancellation?: AbortSignal) {
  try {
    const begin = performance.now()
    root = realpathSync(root)
    const ready = prepare(root, options)
    if (options.mode === "methods" && ready.selection) {
      const { presence, absence } = ready.selection.selected
      return { exit: 0 as const, methodsArgument: methodConfig(presence, absence) }
    }
    const plan = ready.plans.map(({ candidate, repeat, chunks }) => ({ candidate, repeat,
      batches: chunks.map(({ examples, votes, bytes, cost }) => ({ examples, maxRequests: votes,
        maxBatchBytes: bytes, estimatedPrice: cost.toString(), deadlineMs: NETWORK_MS })) }))
    const coverage = by(ready.rows, row => row.requirement)
    const metadata = { date: new Date().toISOString(), exampleRevision: ready.exampleRevision, rates: rateInfo,
      models: { luna: MODEL, chat: CHAT_MODEL, chatOutputLimit: CHAT_OUTPUT_TOKENS }, candidates: methods,
      localQuestions: ready.localQuestions, plan, coverage: Object.fromEntries(ready.requirements.map(name => {
        const rows = coverage.get(name) ?? []
        return [name, { development: rows.filter(row => row.part === "development").length,
          reserved: rows.filter(row => row.part === "reserved").length }]
      })) }
    if (options.mode.startsWith("estimate-")) {
      return { exit: 0 as const, ...metadata, maxRequests: plan.reduce((count, row) =>
        count + row.batches.reduce((sum, batch) => sum + batch.maxRequests, 0), 0),
      estimatedPrice: ready.plans.reduce((price, row) => price + row.chunks.reduce((sum, batch) => sum + batch.cost, 0n), 0n).toString() }
    }
    const result = await evaluate(root, options, ready, inputs, cancellation)
    if (result.exit === 2) return result
    return { ...metadata, ...result, elapsedMs: Math.round(performance.now() - begin) }
  } catch (error) {
    return refused(error instanceof InputRefusal || error instanceof ExampleRefusal ? error.message : "cannot prepare benchmark")
  }
}

const modes = ["estimate-development", "development", "estimate-full", "full", "methods"] as const
const usage = "Usage: node verification/decision-benchmark.mts <estimate-development|development|estimate-full|full|methods> <roster.json> <examples.json> <groups.json> [selection.json]"

export async function benchmarkCommand(args: string[], root: string, inputs?: RunOptions) {
  const finish = (stream: NodeJS.WriteStream, message: string, exit: number) => {
    stream.write(message + "\n", () => process.exit(exit))
  }
  if (args.length === 1 && args[0] === "--help") return finish(process.stdout, usage, 0)
  const [mode, roster, examples, groups, selection, ...extra] = args
  const selected = modes.find(value => value === mode)
  const result = selected && roster && examples && groups && !extra.length
    ? await runBenchmark(root, { mode: selected, roster, examples, groups, selection }, inputs) : refused(usage)
  if (result.exit === 2) return finish(process.stderr, result.diagnostic, 2)
  const payload = "methodsArgument" in result ? result.methodsArgument : result
  const output = () => finish(process.stdout, JSON.stringify(payload), result.exit)
  if ("stop" in result && result.stop === changedInput) {
    return process.stderr.write(changedDiagnostic + "\n", output)
  }
  output()
}

if (import.meta.main) await benchmarkCommand(process.argv.slice(2), resolve(import.meta.dirname, ".."))
