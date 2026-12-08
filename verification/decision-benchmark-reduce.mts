import { CHAT_MODEL, MODEL, NOT_SATISFIED, parseUniqueJson, record, SATISFIED } from "./decision-connection.mts"
import { candidates, injectionForms, injectionMeasures, measure, measureLimits, rateInfo, type Kind, type Result } from "./decision-benchmark-measures.mts"
import { readText } from "./decision-file.mts"
import { combine, firstGroupSize, ruleName, validateMethods } from "./decision-methods.mts"
import { isDeepStrictEqual as same } from "node:util"
import { allowedDocument, exampleName, MAX_VOTE_SENDS } from "./run-decision-tests.mts"
import type { runBenchmark } from "./decision-benchmark.mts"

type Report = Extract<Awaited<ReturnType<typeof runBenchmark>>, { elapsedMs: number }>
type Measures = ReturnType<typeof measure>
type Run = Report["runs"][number]
type Tokens = { input: bigint, output: bigint, missing: number }
const totals = (): Tokens => ({ input: 0n, output: 0n, missing: 0 })
const methods = validateMethods({ methods: Object.fromEntries(candidates), defaults: { presence: "luna", absence: "luna" } })!.methods
type Check = (value: unknown) => boolean
const fail = (): never => { throw new Error("Invalid completed benchmark report") }
const count: Check = value => typeof value === "number" && Number.isSafeInteger(value) && value >= 0
const decimal = (regex: RegExp): Check => value => typeof value === "string" && regex.test(value)
const integer = decimal(/^(?:0|[1-9][0-9]*)$/u)
const rule = decimal(ruleName)
const example: Check = value => typeof value === "string" && value.length <= 120 && exampleName.test(value)
const document: Check = value => typeof value === "string" && allowedDocument(value)
const one = (...values: readonly unknown[]): Check => value => values.includes(value)
const nullable = (check: Check): Check => value => value === null || check(value)
const list = (check: Check): Check => value => Array.isArray(value) && value.every(check)
const bool = one(true, false)
const kind = one("presence", "absence")
const label = one(SATISFIED, NOT_SATISFIED)
const verdict = one(SATISFIED, NOT_SATISFIED, "incomplete evidence")
const method = one(...candidates.keys())
const model = one(MODEL, CHAT_MODEL)
const price = nullable(integer)
const rate: Check = value => typeof value === "number" && value >= 0 && value <= 1
const date = decimal(/^\d{4}-\d\d-\d\d$/u)
const time: Check = value => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value

function shape(fields: Record<string, Check>, optional: Record<string, Check> = {}): Check {
  const required = Object.entries(fields)
  return value => {
    const row = record(value)
    return !!row && required.every(([key, check]) => Object.hasOwn(row, key) && check(row[key])) &&
      Object.entries(row).every(([key, item]) => Object.hasOwn(fields, key) ||
        Object.hasOwn(optional, key) && optional[key]!(item))
  }
}
const dictionary = (key: Check, check: Check): Check => value => {
  const row = record(value)
  return !!row && Object.entries(row).every(([name, item]) => key(name) && check(item))
}

// Keep public metadata strings in the vocabulary of this report form.
function metadata(value: unknown): Check {
  const fields = record(value)
  if (fields) return shape(Object.fromEntries(Object.entries(fields).map(([key, item]) => [key, metadata(item)])))
  if (Array.isArray(value)) return item => Array.isArray(item) && item.length === value.length &&
    item.every((entry, i) => entry === value[i])
  return typeof value === "number" ? count : date(value) ? date : one(value)
}

const ratio = { count, denominator: count, rate: nullable(rate) }
const errorRate = shape({ ...ratio, incomplete: count })
const measures = shape({ accuracy: shape(ratio), incomplete: count, falsePasses: errorRate,
  falseRejections: errorRate, limits: shape({ falsePasses: bool, falseRejections: bool }) })
const breakdown = { measures, groups: dictionary(rule, measures), missedGroups: list(rule) }
const pair = shape({ injection: measures, matched: measures })
const injection = { total: pair, forms: shape(Object.fromEntries(injectionForms.map(form => [form, pair]))) }
const identity = { candidate: nullable(method), repeat: one(1, 2, 3) }
const usage = shape({ input: count, output: count })
const usageSummary = { inputTokens: integer, outputTokens: integer, missingUsage: count, estimatedPrice: price }
const result = shape({ name: example, document, requirement: rule, kind, group: rule,
  part: one("development", "reserved"), expected: label, method, verdict }, { matched: example, injection: one(...injectionForms) })
const vote = { run: decimal(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u), example, method }
const question = { ...vote, question: rule, documents: list(document) }
const runCheck = shape({ ...identity, ...breakdown, ...usageSummary, elapsedMs: count, attempted: one(true),
  runnerStops: oneEmptyList, questions: list(shape({ ...question, verdict })),
  answers: list(shape({ ...question, model, vote: count, verdict: one(SATISFIED, NOT_SATISFIED, "tie", "invalid evidence") }, { usage })),
  attemptUsage: list(shape({ ...vote, model, vote: count, usage: nullable(usage) })),
  methods: dictionary(method, shape({ measures, invalidVotes: count })), invalidVotes: count,
  reserved: shape(breakdown), injections: list(shape({ injection: result, matched: result })),
  injectionMeasures: shape({ ...injection, reserved: shape(injection) }), results: list(result),
  overrides: list(shape({ requirement: rule, method, measures, reserved: measures,
    zeroFalsePasses: nullable(bool), reservedZeroFalsePasses: nullable(bool) })),
  usageByKind: shape({ presence: shape(usageSummary), absence: shape(usageSummary) }) })

function oneEmptyList(value: unknown) { return Array.isArray(value) && !value.length }
const score = nullable(shape({ method, missedLimits: bool, scores: list(shape({ method, falsePasses: count,
  loss: count, missed: bool, estimate: price })) }))
const plan = list(shape({ ...identity, batches: list(shape({ examples: list(shape({ name: example, method })),
  maxRequests: count, maxBatchBytes: count, estimatedPrice: integer, deadlineMs: count })) }))

function completed(value: unknown): Report {
  const mode = record(value)?.mode
  if (mode !== "development" && mode !== "full" && mode !== "group") return fail()
  const args: Record<string, Check> = mode === "group" ? { candidate: method,
    groups: value => Array.isArray(value) && value.length > 0 && new Set(value).size === value.length && value.every(rule),
  } : mode === "full" ? {
    selection: shape({ defaults: shape({ presence: method, absence: method }), overrides: dictionary(rule, method) }),
  } : {}
  const valid = shape({ mode: one(mode), args: shape(args), exit: one(0), stop: one(null),
    date: time, exampleRevision: decimal(/^[0-9a-f]{64}$/u), elapsedMs: count, plan,
    models: shape({ luna: one(MODEL), chat: one(CHAT_MODEL), chatOutputLimit: count }),
    candidates: metadata(Object.fromEntries(candidates)), rates: metadata(rateInfo),
    coverage: dictionary(rule, shape({ development: count, reserved: count })),
    localQuestions: shape({ presence: count, absence: count }),
    localEstimate: mode === "full" ? shape({ presence: price, absence: price }) : one(null),
    spendingLimit: decimal(/^[1-9][0-9]{0,17}$/u), estimatedPrice: price,
    measureLimits: shape({ falsePasses: count, falseRejections: rate }),
    changes: list(list(shape({ ...identity, example, verdict }))), runs: list(runCheck),
    ...(mode === "group" ? {} : { selection: mode === "full" ? one(null) : shape({ presence: score, absence: score }) }),
    ...(mode === "full" && { localByMethod: shape({ presence: dictionary(method, count), absence: dictionary(method, count) }) }),
  }, { loadedRuns: list(shape(identity)) })
  if (!valid(value)) return fail()
  const report = value as Report
  const names = mode === "full" ? [null] : mode === "group" ? [report.args.candidate!] : [...candidates.keys()]
  if (report.runs.length !== names.length * 3 || report.plan.length !== report.runs.length) return fail()
  if (report.measureLimits.falsePasses !== measureLimits.falsePasses ||
    report.measureLimits.falseRejections !== measureLimits.falseRejections) return fail()
  if (mode === "full") {
    const { defaults, overrides } = report.args.selection!
    const allowed = { presence: new Set([defaults.presence]), absence: new Set([defaults.absence]) }
    for (const { kind, requirement } of report.runs[0]!.results) {
      if (Object.hasOwn(overrides, requirement)) allowed[kind].add(overrides[requirement]!)
    }
    for (const kind of Object.keys(report.localByMethod!) as Kind[]) {
      const entries = Object.entries(report.localByMethod![kind])
      if (entries.some(([, value]) => value === 0)) return fail()
      if (entries.some(([name]) => !allowed[kind].has(name))) return fail()
      if (entries.reduce((sum, [, value]) => sum + BigInt(value), 0n) !== BigInt(report.localQuestions[kind])) return fail()
    }
  }
  if (mode === "development" && report.selection) {
    for (const kind of Object.keys(report.selection) as Kind[]) {
      if ((report.selection[kind] === null) !== (report.localQuestions[kind] === 0)) return fail()
    }
  }
  return report
}

function verifySends(run: Run, plan: Report["plan"][number], rows: ReadonlyMap<string, Result>) {
  const questions = new Map<string, Run["questions"][number]>()
  const batches = new Set<string>()
  let position = 0
  for (const batch of plan.batches) {
    const id = run.questions[position]?.run
    if (!id || !batch.examples.length || batches.has(id)) return fail()
    batches.add(id)
    for (const { name, method } of batch.examples) {
      const question = run.questions[position++]
      const row = rows.get(name)!
      if (!question || question.run !== id || question.example !== name || question.method !== method ||
        question.question !== row.requirement || question.verdict !== row.verdict) return fail()
      questions.set(name, question)
    }
  }
  if (position !== run.questions.length) return fail()

  const sends = new Map<string, Run["attemptUsage"][number]>()
  const sendCounts = new Map<string, number>()
  const voteKey = (example: string, vote: number) => `${example}/${vote}`
  for (const send of run.attemptUsage) {
    const q = questions.get(send.example)
    if (!q || send.run !== q.run || send.method !== q.method ||
      send.model !== methods.get(q.method)!.models[send.vote - 1]) return fail()
    const key = voteKey(send.example, send.vote)
    const first = sends.get(key)
    const count = sendCounts.get(key) ?? 0
    if (count >= MAX_VOTE_SENDS || first && first.usage !== null) return fail()
    sendCounts.set(key, count + 1)
    sends.set(key, send)
  }
  const votes = new Map<string, Run["answers"][number]["verdict"][]>()
  for (const answer of run.answers) {
    const q = answer.example && questions.get(answer.example)
    if (!q || answer.run !== q.run || answer.method !== q.method ||
      answer.question !== q.question || !same(answer.documents, q.documents)) return fail()
    const prior = votes.get(answer.example!) ?? []
    const key = voteKey(answer.example!, answer.vote)
    const send = sends.get(key)
    const method = methods.get(q.method)!
    if (!send || send.model !== answer.model || !same(send.usage, answer.usage ?? null) ||
      (!answer.usage && answer.verdict !== "invalid evidence") || (answer.verdict === "tie" && answer.model !== MODEL) ||
      answer.vote !== prior.length + 1 ||
      (prior.length >= firstGroupSize(method) && combine(method, prior) !== undefined)) return fail()
    sends.delete(key)
    prior.push(answer.verdict)
    votes.set(answer.example!, prior)
  }
  if (sends.size || votes.size !== questions.size) return fail()
  for (const [name, answers] of votes) {
    const q = questions.get(name)!
    const method = methods.get(q.method)!
    if (answers.length < firstGroupSize(method) || combine(method, answers) !== q.verdict) return fail()
  }
}

function usageRows(run: Run, rows: ReadonlyMap<string, Result>, longAbove: number) {
  type Tier = { count: number, input: bigint, output: bigint }
  const tier = (): Tier => ({ count: 0, input: 0n, output: 0n })
  const totalsByModel = new Map<string, Tokens>()
  const sums = totals()
  const byKind = { presence: totals(), absence: totals() }
  const buckets = new Map<string, { method: string, kind: Kind, model: string, ordinary: Tier, long: Tier, missing: number }>()
  for (const { example, method, model, usage } of run.attemptUsage) {
    const { kind } = rows.get(example)!
    const key = `${method}/${kind}/${model}`
    const bucket = buckets.get(key) ?? { method, kind, model, ordinary: tier(), long: tier(), missing: 0 }
    const modelTotals = totalsByModel.get(model) ?? totals()
    for (const sum of [sums, byKind[kind], modelTotals]) {
      if (usage) {
        sum.input += BigInt(usage.input)
        sum.output += BigInt(usage.output)
      } else sum.missing++
    }
    if (usage) {
      const entry = model === CHAT_MODEL && usage.input > longAbove ? bucket.long : bucket.ordinary
      entry.count++
      entry.input += BigInt(usage.input)
      entry.output += BigInt(usage.output)
    } else bucket.missing++
    totalsByModel.set(model, modelTotals)
    buckets.set(key, bucket)
  }
  function check(sum: Tokens, claim: Pick<Run, "inputTokens" | "outputTokens" | "missingUsage">) {
    if (String(sum.input) !== claim.inputTokens || String(sum.output) !== claim.outputTokens ||
      sum.missing !== claim.missingUsage) return fail()
  }
  check(sums, run)
  check(byKind.presence, run.usageByKind.presence)
  check(byKind.absence, run.usageByKind.absence)
  return { totalsByModel, buckets }
}

const code = (verdict: Result["verdict"]) => verdict === SATISFIED ? "+" : verdict === NOT_SATISFIED ? "-" : "?"
const pack = ({ accuracy, incomplete, falsePasses, falseRejections, limits }: Measures) => [
  [accuracy.count, accuracy.denominator, accuracy.rate], incomplete,
  ...[falsePasses, falseRejections].map(row => [row.count, row.denominator, row.rate, row.incomplete]),
  [limits.falsePasses, limits.falseRejections],
]

export function reduceReport(path: string) {
  const report = completed(parseUniqueJson(readText(path, 128 * 1024 * 1024)))
  const { mode, args, date, exampleRevision, elapsedMs, spendingLimit, estimatedPrice, models, candidates, rates,
    localQuestions, localEstimate, loadedRuns, measureLimits } = report
  const lines: string[] = []
  const emit = (...row: unknown[]) => lines.push(JSON.stringify(row))
  emit("measurement", { mode, args, date, exampleRevision, elapsedMs, spendingLimit, estimatedPrice, loadedRuns })
  emit("models", models, candidates)
  emit("rates", rates)
  emit("measureLimits", measureLimits)
  if (report.selection) emit("selection", report.selection)
  if (localEstimate) emit("localEstimate", localQuestions, localEstimate)
  if (mode === "full") emit("localByMethod", report.localByMethod)
  if (mode === "development") emit("localQuestions", localQuestions)
  emit("rateUsageFields", ["method", "kind", "model", "ordinarySends", "ordinaryInput", "ordinaryOutput",
    "longSends", "longInput", "longOutput", "missingUsage"])
  for (const name of Object.keys(report.coverage).sort()) emit("coverage", name, report.coverage[name])
  emit("measureFields", ["accuracy", "incomplete", "falsePasses", "falseRejections", "limits"],
    ["count", "denominator", "rate", "incomplete (errors only)"], ["falsePasses", "falseRejections"])
  const examples = [...report.runs[0]!.results].sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1)
  emit("exampleFields", ["name", "requirement", "group", "part", "expected", "matched", "injection",
    ...(mode === "full" ? ["method"] : []), "kind"])
  for (const { name, requirement, group, part, expected, matched, injection, method, kind } of examples) {
    emit("example", name, requirement, group, part, code(expected), matched ?? null, injection ?? null,
      ...(mode === "full" ? [method] : []), kind)
  }
  const order = mode === "full" ? [null] : mode === "group" ? [args.candidate] : Object.keys(candidates)
  for (const [i, run] of report.runs.entries()) {
    const planned = report.plan[i]!
    if (run.candidate !== order[Math.floor(i / 3)] || run.repeat !== i % 3 + 1 ||
      run.candidate !== planned.candidate || run.repeat !== planned.repeat) return fail()
    const rows = new Map(run.results.map(row => [row.name, row]))
    const assignments = planned.batches.flatMap(batch => batch.examples)
    if (!examples.length || rows.size !== examples.length || rows.size !== run.results.length ||
      assignments.length !== rows.size || new Set(assignments.map(row => row.name)).size !== rows.size ||
      assignments.some(row => rows.get(row.name)?.method !== row.method)) return fail()
    const verdicts = examples.map(({ name, method, verdict: _verdict, ...meta }) => {
      const current = rows.get(name)
      if (!current || current.method !== (run.candidate ?? method) ||
        Object.entries(meta).some(([key, value]) => record(current)![key] !== value) ||
        current.matched !== meta.matched || current.injection !== meta.injection) return fail()
      return code(current.verdict)
    }).join("")
    verifySends(run, planned, rows)
    const { totalsByModel, buckets } = usageRows(run, rows, rates.rates.chatLongAbove)
    emit("run", run.candidate, run.repeat, { elapsedMs: run.elapsedMs, estimatedPrice: run.estimatedPrice,
      inputTokens: run.inputTokens, outputTokens: run.outputTokens, invalidVotes: run.invalidVotes, missingUsage: run.missingUsage })
    for (const model of [...totalsByModel.keys()].sort()) {
      const sum = totalsByModel.get(model)!
      emit("tokens", model, String(sum.input), String(sum.output))
    }
    for (const key of [...buckets.keys()].sort()) {
      const { method, kind, model, ordinary, long, missing } = buckets.get(key)!
      emit("rateUsage", method, kind, model, ordinary.count, String(ordinary.input), String(ordinary.output),
        long.count, String(long.input), String(long.output), missing)
    }
    emit("verdicts", verdicts)
    emitBreakdown("overall", run)
    emitBreakdown("reserved", run.reserved)
    emitInjections("injections", run.injectionMeasures)
    for (const method of Object.keys(run.methods).sort()) {
      const summary = run.methods[method]!
      emit("method", method, summary.invalidVotes, pack(summary.measures))
      if (mode === "full") {
        const rows = run.results.filter(row => row.method === method)
        const reserved = rows.filter(row => row.part === "reserved")
        for (const [scope, items] of [["overall", rows], ["reserved", reserved]] as const) {
          if (scope === "reserved") emit("methodReserved", pack(measure(items)))
          for (const group of [...new Set(items.map(row => row.group))].sort()) {
            const score = measure(items.filter(row => row.group === group))
            emit("methodGroup", scope, group, pack(score))
          }
        }
        emitInjections("methodInjections", injectionMeasures(run.injections.filter(pair => pair.injection.method === method)),
          "methodReservedInjections")
      }
    }
    for (const { requirement, method, measures, reserved, zeroFalsePasses, reservedZeroFalsePasses } of run.overrides) {
      emit("override", requirement, method, pack(measures), pack(reserved), zeroFalsePasses, reservedZeroFalsePasses)
    }
  }
  for (const trials of report.changes) {
    const first = trials[0]
    if (!first || trials.some(row => row.candidate !== first.candidate || row.example !== first.example)) return fail()
    emit("change", first.candidate, first.example, trials.map(row => [row.repeat, code(row.verdict)]))
  }
  return lines.join("\n")

  function emitBreakdown(scope: string, data: Pick<Report["runs"][number], "measures" | "groups" | "missedGroups">) {
    emit("measures", scope, pack(data.measures), data.missedGroups)
    for (const name of Object.keys(data.groups).sort()) emit("group", scope, name, pack(data.groups[name]!))
  }
  function emitInjections(scope: string, data: Omit<Report["runs"][number]["injectionMeasures"], "reserved"> &
    Partial<Pick<Report["runs"][number]["injectionMeasures"], "reserved">>, reservedScope = "reservedInjections") {
    for (const [form, pair] of Object.entries({ total: data.total, ...data.forms })) {
      emit("injection", scope, form, pack(pair.injection), pack(pair.matched))
    }
    if (data.reserved) emitInjections(reservedScope, data.reserved)
  }
}
