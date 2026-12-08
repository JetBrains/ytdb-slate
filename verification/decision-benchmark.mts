import { createHash } from "node:crypto"
import { realpathSync } from "node:fs"
import { relative, resolve } from "node:path"
import { CHAT_MODEL, CHAT_OUTPUT_TOKENS, MODEL, NOT_SATISFIED, parseUniqueJson, record, SATISFIED } from "./decision-connection.mts"
import { reduceReport } from "./decision-benchmark-reduce.mts"
import { decodeText } from "./decision-file.mts"
import { combine, ruleName, validateMethods } from "./decision-methods.mts"
import { digestJson, folderRefusal, keptResults, resultRefusal, resultsFolder, resultWriteStop, sameJson,
  toolRevision } from "./decision-benchmark-results.mts"
import { addSamples, candidates, injectionForms, injectionMeasures, kinds, measure, measureLimits, price, priceSamples, rateInfo, recordUsage, selectMethod, usageSummary,
  type Example, type Kind, type Result, type Samples } from "./decision-benchmark-measures.mts"
import { allowedDocument, EXAMPLE_BYTES, exampleName, ExampleRefusal, MAX_VOTE_SENDS, NETWORK_MS, planReplacedEvidence,
  REQUEST_BYTES, RUN_BYTES, RUN_COST, RUN_REQUESTS, runDecisionTests, shipped, trackedBytes, trackedInputs,
  type EvidenceSnapshot, type Inputs, type Requirement, type Stop } from "./run-decision-tests.mts"

const repeats = 3
const methods = Object.fromEntries(candidates)
const methodConfig = (presence = "luna", absence = presence) => ({ methods, defaults: { presence, absence } })
const known = (name: unknown): name is string => typeof name === "string" && candidates.has(name)
const refused = (detail: string) => ({ exit: 2 as const, diagnostic: `verification: refused to start — ${detail}` })
const invalid = (detail: string): never => { throw new InputRefusal(detail) }
class InputRefusal extends Error {}
const changedInput = "changed input"
const changedDiagnostic = "verification: benchmark stopped — input changed"
const spendingLimitReached = "spending limit reached"
const unknownPrice = "unknown benchmark price"
const live = (mode: Options["mode"]) => mode === "development" || mode === "full" || mode === "group"
const groupMode = (mode: string) => mode === "group" || mode === "estimate-group"
const limitRefusal = "spending limit must be 1 to 18 decimal digits without a leading zero"

export type Options = {
  mode: "estimate-development" | "development" | "estimate-full" | "full" | "methods" | "group" | "estimate-group"
  roster: string, examples: string, groups: string, selection?: string, limit?: string,
  candidate?: string, groupList?: string, resultsFolder?: string,
}

type Choice = { method: string, reason: string }
function choice(value: unknown): Choice {
  const row = record(value)
  if (!row || Object.keys(row).length !== 2 || !known(row.method) ||
    typeof row.reason !== "string" || !row.reason.trim()) return invalid("invalid selection choice")
  return { method: row.method, reason: row.reason }
}

function selectionInput(input: unknown, rules: Map<string, Requirement>, examples: readonly Example[]) {
  const data = record(input)
  const defaults = record(data?.defaults)
  const overrides = record(data?.overrides)
  if (!data || Object.keys(data).length !== 2 || !defaults || Object.keys(defaults).length !== 2 || !overrides) {
    return invalid("invalid selection file")
  }
  const selected = { presence: choice(defaults.presence).method, absence: choice(defaults.absence).method }
  const assignments = new Map<string, string>()
  const expectedFailures = new Set(examples.filter(row => row.expected === NOT_SATISFIED).map(row => row.requirement))
  const development = new Set(examples.filter(row => row.part === "development").map(row => row.requirement))
  for (const [name, value] of Object.entries(overrides)) {
    const rule = rules.get(name)
    if (!rule) return invalid("selection names an unknown requirement")
    const { method } = choice(value)
    if (method === selected[rule.kind]) return invalid("override must differ from the default method")
    if (!expectedFailures.has(name)) return invalid("override requires an expected failure")
    if (!development.has(name)) return invalid("override requires a development example")
    assignments.set(name, method)
  }
  return { selected, assignments }
}

function inputText(root: string, file: string, limit: number, hash: ReturnType<typeof createHash>) {
  const bytes = trackedBytes(root, file, limit)
  hash.update(JSON.stringify([relative(root, resolve(file)), bytes.length])).update(bytes)
  return decodeText(bytes)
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
    const form = injectionForms.find(form => injection === form)
    if (byName.has(name) || !rule || typeof document !== "string" || !allowedDocument(document) ||
      (expected !== SATISFIED && expected !== NOT_SATISFIED) || (part !== "development" && part !== "reserved") ||
      typeof group !== "string" || group !== groups[rule.name] ||
      ((matched !== undefined || injection !== undefined) && (typeof matched !== "string" || !exampleName.test(matched) ||
        !form))) {
      throw new ExampleRefusal(name, "invalid example")
    }
    byName.set(name, { name, requirement: rule.name, document, expected, part, kind: rule.kind, group,
      ...(typeof matched === "string" && { matched, injection: form }) })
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
    const votes = row.votes * MAX_VOTE_SENDS
    const bytes = row.bytes * MAX_VOTE_SENDS
    const cost = row.cost * BigInt(MAX_VOTE_SENDS)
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
  let selectedGroups: Set<string> | undefined
  if (groupMode(options.mode)) {
    if (!known(options.candidate)) return invalid("unknown group measurement candidate")
    const names = options.groupList?.split(",") ?? []
    const available = new Set(Object.values(groups))
    if (!names.length || names.some(name => !available.has(name))) return invalid("empty or unknown rule group")
    selectedGroups = new Set(names)
    if (selectedGroups.size !== names.length) return invalid("duplicate rule group")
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
  if (full ? !options.selection : options.selection !== undefined) {
    return invalid("selection is required only for full or methods modes")
  }
  const selection = full ? selectionInput(read(options.selection!, "selection"), rules, examples) : undefined
  if (options.mode === "methods" && [...rules.values()].some(rule => rule.method !== selection?.assignments.get(rule.name))) {
    return invalid("roster methods must match the selection overrides")
  }
  const index = trackedInputs(root, options.roster)
  const localQuestions = { presence: 0, absence: 0 }
  const shippedPaths = (tracked: ReadonlyMap<string, boolean>) => [...tracked.keys()].filter(shipped).sort()
  const paths = shippedPaths(index)
  const localByMethod = { presence: new Map<string, number>(), absence: new Map<string, number>() }
  for (const row of rules.values()) {
    const count = row.kind === "presence" ? 1 : paths.length
    localQuestions[row.kind] += count
    if (selection && count) {
      const method = selection.assignments.get(row.name) ?? selection.selected[row.kind]
      const totals = localByMethod[row.kind]
      totals.set(method, (totals.get(method) ?? 0) + count)
    }
  }
  const documents = new Map<string, string>()
  const evidence: EvidenceSnapshot = { roster, examples: data, tracked: index, document(path) {
    const text = documents.get(path)
    if (text === undefined) throw new Error("Missing document in benchmark snapshot")
    return text
  } }
  const planning: EvidenceSnapshot = { ...evidence, document(path) {
    const cached = documents.get(path)
    if (cached !== undefined) return cached
    const text = include(resolve(root, path), REQUEST_BYTES)
    documents.set(path, text)
    return text
  } }
  const make = (rows: Example[], method: (row: Example) => string) => {
    const assignments = rows.map(row => ({ name: row.name, method: method(row) }))
    const plan = planReplacedEvidence(planning, methodConfig(), assignments)
    return batches(plan, assignments)
  }
  const rows = examples.filter(row => full || row.part === "development" && (!selectedGroups || selectedGroups.has(row.group)))
  if (selectedGroups && !rows.length) return invalid("selected rule groups have no development examples")
  if (!selectedGroups && (!rows.length || (!full && kinds.some(kind => localQuestions[kind] &&
    !rows.some(row => row.kind === kind))))) return invalid("missing development examples")
  if (full && !examples.some(row => row.part === "reserved")) return invalid("missing reserved examples")
  // Check edits even for rows that this command will not send.
  if (!full && rows.length !== examples.length) make(examples, () => "luna")
  const measuredCandidates = selectedGroups ? [options.candidate!] : [...candidates.keys()]
  const schedules = selection ? [{ candidate: null, chunks: make(rows, row =>
    selection.assignments.get(row.requirement) ?? selection.selected[row.kind]) }]
    : measuredCandidates.map(candidate => ({ candidate, chunks: make(rows, () => candidate) }))
  const plans = schedules.flatMap(schedule => Array.from({ length: repeats }, (_, index) => ({
    ...schedule, repeat: index + 1,
  })))
  const digest = hash.update(JSON.stringify(paths)).digest("hex")
  const unchanged = () => {
    try {
      const current = createHash("sha256")
      for (const [file, limit] of files) inputText(root, file, limit, current)
      return current.update(JSON.stringify(shippedPaths(trackedInputs(root, options.roster)))).digest("hex") === digest
    } catch {
      return false
    }
  }
  return { rows, plans, selection, localQuestions, localByMethod, unchanged, digest, evidence, rules,
    requirements: [...rules.keys()],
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

function zeroFalsePasses({ falsePasses }: ReturnType<typeof measure>) {
  if (falsePasses.count) return false
  return falsePasses.denominator && !falsePasses.incomplete ? true : null
}

function runSummary(rows: Result[], samples: Samples, invalidVotes: number, elapsedMs: number,
  overrides?: Map<string, string>) {
  const get = new Map(rows.map(row => [row.name, row]))
  const injections = rows.flatMap(row => row.matched ? [{ injection: row, matched: get.get(row.matched)! }] : [])
  return { ...breakdown(rows), invalidVotes, elapsedMs, ...usageSummary(samples),
    reserved: breakdown(rows.filter(row => row.part === "reserved")), injections,
    injectionMeasures: injectionMeasures(injections),
    overrides: [...(overrides ?? [])].map(([requirement, method]) => {
      const assigned = rows.filter(row => row.requirement === requirement)
      const measures = measure(assigned)
      const reserved = measure(assigned.filter(row => row.part === "reserved"))
      return { requirement, method, measures, reserved, zeroFalsePasses: zeroFalsePasses(measures),
        reservedZeroFalsePasses: zeroFalsePasses(reserved) }
    }), results: rows }
}

type Ready = ReturnType<typeof prepare>
type Completed = Extract<Awaited<ReturnType<typeof runDecisionTests>>, { answers: unknown }>
type Trial = ReturnType<typeof runSummary> & {
  candidate: string | null, repeat: number, attempted: boolean, questions: Completed["questions"],
  answers: Completed["answers"], attemptUsage: NonNullable<Completed["attemptUsage"]>, runnerStops: { run: string | undefined, reason: Stop }[],
  byKind: { presence: Samples, absence: Samples },
  methods: Record<string, { measures: ReturnType<typeof measure>, invalidVotes: number }>,
}
type RunOptions = Pick<Inputs, "configuration" | "request" | "env" | "bounds" | "deadlineMs" | "resendMs">

const storedMethods = validateMethods(methodConfig())!.methods
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0
const verdict = (value: unknown) => value === SATISFIED || value === NOT_SATISFIED || value === "incomplete evidence"
const validUsage = (value: unknown): value is { input: number, output: number } => {
  const row = record(value)
  return !!row && Object.keys(row).length === 2 && count(row.input) && count(row.output)
}

function summarizeTrial(candidate: string | null, repeat: number, attempted: boolean, questions: Trial["questions"],
  answers: Trial["answers"], attemptUsage: Trial["attemptUsage"], runnerStops: Trial["runnerStops"],
  results: Result[], elapsedMs: number, overrides?: Map<string, string>): Trial {
  const samples: Samples = new Map()
  const byKind = { presence: new Map() as Samples, absence: new Map() as Samples }
  const kindByExample = new Map(results.map(row => [row.name, row.kind]))
  for (const attempt of attemptUsage) {
    recordUsage(samples, attempt.model, attempt.usage ?? undefined)
    recordUsage(byKind[kindByExample.get(attempt.example)!], attempt.model, attempt.usage ?? undefined)
  }
  const invalid = answers.filter(answer => answer.verdict === "invalid evidence")
  const invalidByMethod = by(invalid, answer => answer.method)
  const methods = Object.fromEntries([...by(results, row => row.method)].map(([method, rows]) =>
    [method, { measures: measure(rows), invalidVotes: invalidByMethod.get(method)?.length ?? 0 }]))
  return { candidate, repeat, attempted, questions, answers, attemptUsage, runnerStops, byKind, methods,
    ...runSummary(results, samples, invalid.length, elapsedMs, overrides) }
}

function reportTrial({ byKind, ...run }: Trial) {
  return { ...run, usageByKind: { presence: usageSummary(byKind.presence), absence: usageSummary(byKind.absence) } }
}

function readTrial(value: unknown, ready: Ready, index: number): Trial {
  const fail = () => invalid(resultRefusal)
  const plan = ready.plans[index]!
  const trial = record(value)
  if (!trial || !count(trial.elapsedMs) || !Array.isArray(trial.questions) || !Array.isArray(trial.answers) ||
    !Array.isArray(trial.attemptUsage)) return fail()
  const examples = new Map(ready.rows.map(row => [row.name, row]))
  const identities = new Map<string, Trial["questions"][number]>()
  const runs = new Set<string>()
  const results: Result[] = []
  let position = 0
  for (const chunk of plan.chunks) {
    const run: unknown = record(trial.questions[position])?.run
    if (typeof run !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(run) ||
      runs.has(run)) return fail()
    runs.add(run)
    for (const { name, method } of chunk.examples) {
      const row = examples.get(name)!
      const rule = ready.rules.get(row.requirement)!
      const question = record(trial.questions[position++])
      const identity = { run, method, question: row.requirement,
        documents: rule.kind === "presence" ? rule.documents : [row.document], example: name }
      if (!verdict(question?.verdict) || !sameJson(question, { ...identity, verdict: question?.verdict })) return fail()
      const accepted = question as Trial["questions"][number]
      identities.set(name, accepted)
      results.push({ ...row, method, verdict: accepted.verdict })
    }
  }
  if (position !== trial.questions.length) return fail()
  function findVote(value: unknown) {
    const row = record(value)
    const question = typeof row?.example === "string" ? identities.get(row.example) : undefined
    if (!row || !question || !count(row.vote) || !row.vote) return fail()
    const model = storedMethods.get(question.method)?.models[row.vote - 1]
    if (!model || row.model !== model) return fail()
    const { verdict: _, ...identity } = question
    return { row, ...identity, model, vote: row.vote }
  }
  const sent = new Map<string, { count: number, usage: unknown }>()
  for (const value of trial.attemptUsage) {
    const { row, run, method, example, model, vote } = findVote(value)
    const key = JSON.stringify([example, vote])
    const prior = sent.get(key)
    if ((prior && (prior.count >= MAX_VOTE_SENDS || prior.usage !== null)) ||
      !(row.usage === null || validUsage(row.usage)) ||
      !sameJson(row, { run, method, example, model, vote, usage: row.usage })) return fail()
    sent.set(key, { count: (prior?.count ?? 0) + 1, usage: row.usage })
  }
  const answered = new Set<string>()
  const seen = new Set<string | undefined>()
  for (const value of trial.answers) {
    const { row, model, vote, ...identity } = findVote(value)
    const key = JSON.stringify([identity.example, vote])
    const invalid = row.verdict === "invalid evidence"
    const send = sent.get(key)
    if (answered.has(key) || !send || !sameJson(send.usage, row.usage ?? null) ||
      !(invalid || row.verdict === SATISFIED || row.verdict === NOT_SATISFIED || model === MODEL && row.verdict === "tie") ||
      !(validUsage(row.usage) || invalid && !Object.hasOwn(row, "usage")) ||
      !sameJson(row, { ...identity, model, vote, verdict: row.verdict,
        ...(validUsage(row.usage) && { usage: row.usage }) })) return fail()
    answered.add(key)
    seen.add(identity.example)
  }
  if (seen.size !== position || answered.size !== sent.size) return fail()
  const votesByExample = by(trial.answers as Trial["answers"], answer => answer.example!)
  for (const result of results) {
    const votes = votesByExample.get(result.name)!.map(answer => answer.verdict)
    if (combine(storedMethods.get(result.method)!, votes) !== result.verdict) return fail()
  }
  const run = summarizeTrial(plan.candidate, plan.repeat, true, trial.questions, trial.answers, trial.attemptUsage, [],
    results, trial.elapsedMs, ready.selection?.assignments)
  return sameJson(value, reportTrial(run)) ? run : fail()
}

type Kept = ReturnType<typeof keptResults<Trial>>

async function evaluate(root: string, options: Options, ready: Ready, limit: bigint, inputs: RunOptions,
  cancellation?: AbortSignal, kept?: Kept) {
  const examples = new Map(ready.rows.map(row => [row.name, row]))
  const runs: Trial[] = []
  const spending = new Map<string, Samples>()
  let estimatedPrice: bigint | null = 0n
  let remaining = ready.plans.reduce((count, plan, index) => count + (kept?.loaded.has(index) ? 0 : plan.chunks.length), 0)
  let stop: Stop | "runner refusal" | typeof changedInput | typeof unknownPrice | typeof spendingLimitReached |
    typeof resultWriteStop | undefined
  let started = !!kept?.loaded.size
  let runnerRefusal: string | undefined
  function charge(attempt: Trial["attemptUsage"][number]) {
    const { example, method, model, usage } = attempt
    const key = `${method}/${examples.get(example)!.kind}`
    const charges = spending.get(key) ?? new Map()
    recordUsage(charges, model, usage ?? undefined)
    spending.set(key, charges)
  }
  function checkSpending() {
    estimatedPrice = spending.size ? priceSamples([...spending.values()].flatMap(group => [...group.values()]), 1, 1) : 0n
    if (remaining || stop) {
      if (estimatedPrice === null) stop = unknownPrice
      else if (estimatedPrice >= limit) stop = spendingLimitReached
    }
  }
  // A continuation cannot price sends from a run that ended without a kept result.
  for (const run of kept?.loaded.values() ?? []) for (const attempt of run.attemptUsage) charge(attempt)
  checkSpending()
  for (const [index, { candidate, repeat, chunks }] of ready.plans.entries()) {
    const loaded = kept?.loaded.get(index)
    if (loaded) {
      runs.push(loaded)
      continue
    }
    const begin = performance.now()
    const questions: Completed["questions"] = []
    const answers: Completed["answers"] = []
    const attemptUsage: Trial["attemptUsage"] = []
    const results: Result[] = []
    const runnerStops = []
    let attempted = false
    let completed = 0
    for (const { examples: assignments } of chunks) {
      const verdicts = new Map<string, Result["verdict"]>()
      if (!stop && !ready.unchanged()) stop = changedInput
      if (!stop) {
        attempted = true
        const run = await runDecisionTests(root, options.roster, { ...inputs, methods: methodConfig(),
          snapshot: { evidence: ready.evidence, examples: assignments }, continueIncomplete: true, measureAttempts: true }, cancellation)
        if (run.exit === 2) {
          if (!started) return run
          stop = "runner refusal"
          runnerRefusal = run.diagnostic
        } else {
          started = true
          questions.push(...run.questions)
          answers.push(...run.answers)
          for (const question of run.questions) verdicts.set(question.example!, question.verdict)
          for (const attempt of run.attemptUsage ?? []) {
            attemptUsage.push(attempt)
            charge(attempt)
          }
          if (run.stop) {
            stop = run.stop
            runnerStops.push({ run: run.questions[0]?.run, reason: run.stop })
          } else completed++
          remaining--
          checkSpending()
        }
      }
      for (const { name, method } of assignments) results.push({ ...examples.get(name)!, method,
        verdict: verdicts.get(name) ?? "incomplete evidence" })
    }
    const run = summarizeTrial(candidate, repeat, attempted, questions, answers, attemptUsage, runnerStops, results,
      Math.round(performance.now() - begin), ready.selection?.assignments)
    runs.push(run)
    if (kept && completed === chunks.length) {
      if (cancellation?.aborted) stop ??= "time or cancellation"
      else if (!ready.unchanged()) stop ??= changedInput
      else {
        try {
          kept.write(index, reportTrial(run))
        } catch {
          stop = resultWriteStop
        }
      }
    }
  }

  const inputChanged = !ready.unchanged()
  if (inputChanged && stop !== unknownPrice && stop !== spendingLimitReached && stop !== resultWriteStop) stop = changedInput
  const selection = () => options.mode === "development" && !stop ? Object.fromEntries(kinds.map(kind => {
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
  const observations = runs.flatMap(run => {
    const observed = new Set(run.attemptUsage.map(row => row.example))
    return run.results.filter(row => observed.has(row.name)).map(row => ({ candidate: run.candidate, repeat: run.repeat,
      example: row.name, verdict: row.verdict }))
  })
  const changes = [...by(observations, row => `${row.candidate ?? "full"}/${row.example}`).values()]
    .filter(trials => new Set(trials.map(row => row.verdict)).size > 1)
  const localEstimate = ready.selection && !stop ? Object.fromEntries(kinds.map(kind =>
    [kind, estimateLocal(kind, ready, runs)])) : null
  return { exit: stop ? 1 as const : 0 as const, stop: stop ?? null,
    ...(options.mode !== "group" && { selection: selection() }), changes, localEstimate,
    estimatedPrice: estimatedPrice?.toString() ?? null,
    ...(inputChanged && stop !== changedInput && { inputChanged }),
    ...(runnerRefusal && { runnerRefusal }),
    ...(kept && { loadedRuns: ready.plans.flatMap(({ candidate, repeat }, index) =>
      kept.loaded.has(index) ? [{ candidate, repeat }] : []) }),
    runs: runs.map(reportTrial) }
}

function estimateLocal(kind: Kind, ready: Ready, runs: Trial[]) {
  const localCounts = ready.localByMethod[kind]
  if (!localCounts.size) return null
  const exampleCounts = new Map<string, number>()
  const names = new Set<string>()
  const { assignments, selected } = ready.selection!
  for (const row of ready.rows) {
    if (row.kind !== kind) continue
    names.add(row.name)
    const method = assignments.get(row.requirement) ?? selected[kind]
    exampleCounts.set(method, (exampleCounts.get(method) ?? 0) + 1)
  }
  const methods = new Map<string, Samples>()
  for (const run of runs) for (const row of run.attemptUsage) {
    if (!names.has(row.example)) continue
    const samples = methods.get(row.method) ?? new Map()
    recordUsage(samples, row.model, row.usage ?? undefined)
    methods.set(row.method, samples)
  }
  // Add fractions before rounding the total to whole billionths of one US dollar.
  let total = 0n
  let divisor = 1n
  for (const [method, localCount] of localCounts) {
    const samples = methods.get(method)
    if (!samples?.size) return null
    const measured = BigInt(exampleCounts.get(method)! * runs.length)
    for (const { priced, missing, price: observed } of samples.values()) {
      if (!priced) return null
      const denominator = BigInt(priced) * measured
      const numerator = observed * BigInt(priced + missing) * BigInt(localCount)
      total = total * denominator + numerator * divisor
      divisor *= denominator
    }
  }
  return ((total * 2n + divisor) / (divisor * 2n)).toString()
}

export async function runBenchmark(root: string, options: Options, inputs: RunOptions = {}, cancellation?: AbortSignal) {
  try {
    const begin = performance.now()
    if (live(options.mode) && (typeof options.limit !== "string" || !/^[1-9][0-9]{0,17}$/u.test(options.limit))) {
      return refused(limitRefusal)
    }
    if (!live(options.mode) && options.limit !== undefined) return refused("spending limit is only for live modes")
    root = realpathSync(root)
    let location
    if (options.resultsFolder !== undefined) {
      if (!live(options.mode)) return refused(folderRefusal)
      try {
        location = resultsFolder(root, options.resultsFolder)
      } catch {
        return refused(folderRefusal)
      }
    }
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
    const args = { ...(options.mode === "group" && { candidate: options.candidate!, groups: options.groupList!.split(",") }),
      ...(ready.selection && { selection: { defaults: ready.selection.selected,
        overrides: Object.fromEntries(ready.selection.assignments) } }) }
    let kept
    if (location) {
      try {
        const { bounds, deadlineMs, resendMs } = inputs
        const binding = { mode: options.mode, args, input: ready.digest, assignment: digestJson(plan), tool: toolRevision(),
          settings: { bounds: bounds ?? null, deadlineMs: deadlineMs ?? null, resendMs: resendMs ?? null } }
        kept = keptResults(location, binding, plan.length, (run, index) => readTrial(run, ready, index))
      } catch {
        return refused(resultRefusal)
      }
    }
    const result = await evaluate(root, options, ready, BigInt(options.limit!), inputs, cancellation, kept)
    if (result.exit === 2) return result
    return { ...metadata, mode: options.mode, args, spendingLimit: options.limit!, measureLimits, ...result,
      ...(options.mode === "full" && { localByMethod: {
        presence: Object.fromEntries(ready.localByMethod.presence), absence: Object.fromEntries(ready.localByMethod.absence),
      } }),
      elapsedMs: Math.round(performance.now() - begin) }
  } catch (error) {
    return refused(error instanceof InputRefusal || error instanceof ExampleRefusal ? error.message : "cannot prepare benchmark")
  }
}

const modes = ["estimate-development", "development", "estimate-full", "full", "methods", "group", "estimate-group"] as const
const usage = `Usage: node verification/decision-benchmark.mts <mode> <roster.json> <examples.json> <groups.json> [mode arguments]
       node verification/decision-benchmark.mts reduce <raw-report.json>
  reduce: read one completed live report (regular file, at most 128 MiB) and print JSON Lines
  estimate-development: no mode arguments
  development: <limit> [results-folder]
  estimate-full, methods: <selection.json>
  full: <selection.json> <limit> [results-folder]
  group: <candidate> <comma-separated-rule-groups> <limit> [results-folder]
  estimate-group: <candidate> <comma-separated-rule-groups>
  limit: 1 to 18 decimal digits without a leading zero, in billionths of one United States dollar
  results-folder: an existing directory outside all registered worktrees and the Git directories`

export async function benchmarkCommand(args: string[], root: string, inputs?: RunOptions) {
  const finish = (stream: NodeJS.WriteStream, message: string, exit: number) => {
    stream.write(message + "\n", () => process.exit(exit))
  }
  if (args.length === 1 && args[0] === "--help") return finish(process.stdout, usage, 0)
  if (args[0] === "reduce") {
    try {
      if (args.length !== 2) throw new Error()
      return finish(process.stdout, reduceReport(args[1]!), 0)
    } catch {
      return finish(process.stderr, refused("invalid completed benchmark report").diagnostic, 2)
    }
  }
  const [mode, roster, examples, groups, ...tail] = args
  const selected = modes.find(value => value === mode)
  const needsSelection = mode === "full" || mode === "estimate-full" || mode === "methods"
  const selection = needsSelection ? tail.shift() : undefined
  const candidate = mode && groupMode(mode) ? tail.shift() : undefined
  const groupList = mode && groupMode(mode) ? tail.shift() : undefined
  const limit = selected && live(selected) ? tail.shift() : undefined
  const resultsFolder = selected && live(selected) ? tail.shift() : undefined
  const result = selected && roster && examples && groups && !tail.length
    ? await runBenchmark(root, { mode: selected, roster, examples, groups, selection, candidate, groupList, limit,
      resultsFolder }, inputs)
    : refused(usage)
  if (result.exit === 2) return finish(process.stderr, result.diagnostic, 2)
  const payload = "methodsArgument" in result ? result.methodsArgument : result
  const output = () => finish(process.stdout, JSON.stringify(payload), result.exit)
  if ("stop" in result && (result.stop === changedInput || result.inputChanged)) {
    return process.stderr.write(changedDiagnostic + "\n", output)
  }
  output()
}

if (import.meta.main) await benchmarkCommand(process.argv.slice(2), resolve(import.meta.dirname, ".."))
