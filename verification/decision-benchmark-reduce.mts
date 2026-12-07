import { CHAT_MODEL, MODEL, NOT_SATISFIED, parseUniqueJson, record, SATISFIED } from "./decision-connection.mts"
import { candidates, injectionForms, injectionMeasures, measure, rateInfo, type Result } from "./decision-benchmark-measures.mts"
import { readText } from "./decision-file.mts"
import { ruleName } from "./decision-methods.mts"
import { allowedDocument, exampleName } from "./run-decision-tests.mts"
import type { runBenchmark } from "./decision-benchmark.mts"

type Report = Extract<Awaited<ReturnType<typeof runBenchmark>>, { elapsedMs: number }>
type Measures = ReturnType<typeof measure>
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
    changes: list(list(shape({ ...identity, example, verdict }))), runs: list(runCheck),
    ...(mode === "group" ? {} : { selection: mode === "full" ? one(null) : shape({ presence: score, absence: score }) }),
  }, { loadedRuns: list(shape(identity)), measureLimits: shape({ falsePasses: count, falseRejections: rate }) })
  if (!valid(value)) return fail()
  const report = value as Report
  const names = mode === "full" ? [null] : mode === "group" ? [report.args.candidate!] : [...candidates.keys()]
  if (report.runs.length !== names.length * 3 || report.plan.length !== report.runs.length) return fail()
  return report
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
  if (measureLimits) emit("measureLimits", measureLimits)
  if (report.selection) emit("selection", report.selection)
  if (localEstimate) emit("localEstimate", localQuestions, localEstimate)
  for (const name of Object.keys(report.coverage).sort()) emit("coverage", name, report.coverage[name])
  emit("measureFields", ["accuracy", "incomplete", "falsePasses", "falseRejections", "limits"],
    ["count", "denominator", "rate", "incomplete (errors only)"], ["falsePasses", "falseRejections"])
  const examples = [...report.runs[0]!.results].sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1)
  emit("exampleFields", ["name", "requirement", "group", "part", "expected", "matched", "injection",
    ...(mode === "full" ? ["method"] : [])])
  for (const { name, requirement, group, part, expected, matched, injection, method } of examples) {
    emit("example", name, requirement, group, part, code(expected), matched ?? null, injection ?? null,
      ...(mode === "full" ? [method] : []))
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
    const tokens = new Map<string, { input: bigint, output: bigint }>()
    for (const { model, usage } of run.attemptUsage) {
      const sum = tokens.get(model) ?? { input: 0n, output: 0n }
      if (usage) {
        sum.input += BigInt(usage.input)
        sum.output += BigInt(usage.output)
      }
      tokens.set(model, sum)
    }
    emit("run", run.candidate, run.repeat, { elapsedMs: run.elapsedMs, estimatedPrice: run.estimatedPrice,
      inputTokens: run.inputTokens, outputTokens: run.outputTokens, invalidVotes: run.invalidVotes, missingUsage: run.missingUsage })
    for (const model of [...tokens.keys()].sort()) {
      const sum = tokens.get(model)!
      emit("tokens", model, sum.input.toString(), sum.output.toString())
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
