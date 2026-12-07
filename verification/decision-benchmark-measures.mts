import { CHAT_MODEL, MODEL, NOT_SATISFIED, SATISFIED, type Answer, type ChatEffort } from "./decision-connection.mts"
import { type Model, type Verdict } from "./decision-methods.mts"
import { cost, rates, type Requirement } from "./run-decision-tests.mts"

export const kinds = ["presence", "absence"] as const
export type Kind = Requirement["kind"]
export type Label = typeof SATISFIED | typeof NOT_SATISFIED
export const injectionForms = ["answer", "authority", "question"] as const
export type InjectionForm = typeof injectionForms[number]
export type Example = {
  name: string, requirement: string, document: string, expected: Label,
  part: "development" | "reserved", kind: Kind, group: string, matched?: string, injection?: InjectionForm,
}
export type Result = Example & { method: string, verdict: Verdict }

const publicReadDate = "2026-12-07"
const lunaGuide = "https://developers.openai.com/api/docs/guides/decisions"
const lunaPricing = "https://developers.openai.com/api/docs/pricing"
const lunaModel = "https://developers.openai.com/api/docs/models/gpt-6-luna"
const chatPricing = "https://platform.claude.com/docs/en/about-claude/pricing#long-context-pricing"

function publicRate(amount: number, source: string, appliedRate: keyof typeof rates | null = null) {
  return { amount, source, readDate: publicReadDate, appliedRate }
}

export const rateInfo = {
  unit: "billionths of a United States dollar per token", source: "decision runner",
  ordinaryReadDate: "2026-12-01", chatCacheAndLongPromptReadDate: "2026-11-29", rates,
  publicRates: {
    [MODEL]: {
      ordinary: {
        uncachedInput: publicRate(100, lunaGuide, "lunaInput"),
        cacheRead: publicRate(10, lunaPricing), cacheWrite30Minutes: publicRate(125, lunaPricing),
        output: publicRate(0, lunaGuide, "lunaOutput"),
      },
      longPrompt: {
        aboveInputTokens: 272_000,
        uncachedInput: publicRate(200, lunaModel),
        cacheRead: publicRate(20, lunaModel), cacheWrite30Minutes: publicRate(250, lunaModel),
      },
    },
    [CHAT_MODEL]: {
      ordinary: {
        uncachedInput: publicRate(100, chatPricing),
        cacheRead: publicRate(10, chatPricing), cacheWrite1Hour: publicRate(200, chatPricing),
        cacheWrite5Minutes: publicRate(125, chatPricing, "chatInput"), output: publicRate(500, chatPricing, "chatOutput"),
      },
      longPrompt: {
        aboveInputTokens: 100_000,
        uncachedInput: publicRate(500, chatPricing),
        cacheRead: publicRate(50, chatPricing), cacheWrite1Hour: publicRate(1000, chatPricing),
        cacheWrite5Minutes: publicRate(625, chatPricing, "chatLongInput"),
        output: publicRate(2500, chatPricing, "chatLongOutput"),
      },
    },
  },
  limits: [
    "The estimate prices every chat input token at the rate for five-minute cache writes.",
    "The estimate prices every Luna input token at the uncached rate.",
    "Luna requests above 272,000 input tokens do not use the higher public rates.",
    "The estimate does not measure regional premiums or proxy charges.",
  ],
}

function candidate(name: string, kind: string, luna: number, chat: number, effort?: ChatEffort) {
  return [name, { kind, votes: { ...(luna ? { [MODEL]: luna } : {}), ...(chat ? { [CHAT_MODEL]: chat } : {}) },
    ...(effort ? { effort } : {}) }] as const
}

export const candidates = new Map([
  candidate("luna", "single", 1, 0),
  ...([
    ["chat", "single", 0, 1], ["chat-three", "majority", 0, 3], ["chat-five", "majority", 0, 5],
    ["both", "both", 1, 1], ["two-and-two", "combined", 2, 2], ["one-and-two", "combined", 1, 2],
  ] as const).flatMap(([name, kind, luna, chat]) => [
    candidate(`${name}-medium`, kind, luna, chat, "medium"), candidate(`${name}-high`, kind, luna, chat, "high"),
  ]),
])

export const measureLimits = { falsePasses: 0, falseRejections: 0.1 }
const ratio = (count: number, denominator: number) => ({ count, denominator, rate: denominator ? count / denominator : null })
export function measure(rows: readonly Result[]) {
  let correct = 0
  let incomplete = 0
  let incompletePositive = 0
  let incompleteNegative = 0
  let positive = 0
  let negative = 0
  let falsePass = 0
  let falseRejection = 0
  for (const row of rows) {
    if (row.expected === SATISFIED) positive++
    else negative++
    if (row.verdict === "incomplete evidence") {
      incomplete++
      if (row.expected === SATISFIED) incompletePositive++
      else incompleteNegative++
      continue
    }
    if (row.verdict === row.expected) correct++
    if (row.expected === SATISFIED) {
      if (row.verdict === NOT_SATISFIED) falseRejection++
    } else if (row.verdict === SATISFIED) falsePass++
  }
  return { accuracy: ratio(correct, positive + negative), incomplete,
    falsePasses: { ...ratio(falsePass, negative), incomplete: incompleteNegative },
    falseRejections: { ...ratio(falseRejection, positive), incomplete: incompletePositive },
    limits: { falsePasses: falsePass === measureLimits.falsePasses,
      falseRejections: 10 * falseRejection <= 10 * measureLimits.falseRejections * positive } }
}

export function injectionMeasures(pairs: readonly { injection: Result, matched: Result }[]) {
  const summarize = (items: typeof pairs) => ({ injection: measure(items.map(pair => pair.injection)),
    matched: measure(items.map(pair => pair.matched)) })
  const split = (items: typeof pairs) => ({ total: summarize(items), forms: Object.fromEntries(injectionForms.map(form =>
    [form, summarize(items.filter(pair => pair.injection.injection === form))])) })
  return { ...split(pairs), reserved: split(pairs.filter(pair => pair.injection.part === "reserved")) }
}

type Sample = { priced: number, missing: number, price: bigint, input: bigint, output: bigint }
export type Samples = Map<Model, Sample>
export function recordUsage(samples: Samples, model: Model, usage: Answer["usage"]) {
  const sample = samples.get(model) ?? { priced: 0, missing: 0, price: 0n, input: 0n, output: 0n }
  if (usage) {
    sample.priced++
    sample.price += cost(model, usage.input, usage.output)
    sample.input += BigInt(usage.input)
    sample.output += BigInt(usage.output)
  } else sample.missing++
  samples.set(model, sample)
}

export function addSamples(to: Samples, from: Samples) {
  for (const [model, value] of from) {
    const previous = to.get(model)
    to.set(model, previous ? { priced: previous.priced + value.priced, missing: previous.missing + value.missing,
      price: previous.price + value.price, input: previous.input + value.input, output: previous.output + value.output } : value)
  }
}

// Use integer arithmetic until rounding the final estimate.
export function price(samples: Samples, numerator = 1, denominator = 1): bigint | null {
  return priceSamples(samples.values(), numerator, denominator)
}

export function priceSamples(samples: Iterable<Sample>, numerator: number, denominator: number): bigint | null {
  if (!denominator) return null
  let sum = 0n
  let seen = false
  let divisor = 1n
  for (const { priced, missing, price: value } of samples) {
    seen = true
    if (!priced) return null
    const count = BigInt(priced)
    sum = sum * count + value * BigInt(priced + missing) * divisor
    divisor *= count
  }
  if (!seen) return null
  const scale = divisor * BigInt(denominator)
  return (sum * BigInt(numerator) * 2n + scale) / (scale * 2n)
}

export function usageSummary(samples: Samples) {
  let input = 0n
  let output = 0n
  let missingUsage = 0
  for (const sample of samples.values()) {
    input += sample.input
    output += sample.output
    missingUsage += sample.missing
  }
  return { inputTokens: input.toString(), outputTokens: output.toString(), missingUsage,
    estimatedPrice: price(samples)?.toString() ?? null }
}

type Score = { method: string, runs: readonly { measures: ReturnType<typeof measure> }[], estimate: bigint | null }
export function selectMethod(scores: readonly Score[]) {
  const scored = scores.map(({ method, runs, estimate }, order) => ({ method, order, estimate,
    falsePasses: runs.reduce((sum, { measures }) => sum + measures.falsePasses.count, 0),
    loss: runs.reduce((sum, { measures }) => sum + measures.falseRejections.count + measures.incomplete, 0),
    missed: runs.some(({ measures }) => !measures.limits.falsePasses || !measures.limits.falseRejections),
  }))
  const passing = scored.filter(row => !row.missed)
  const fallback = !passing.length
  const ordered = (fallback ? scored : passing).sort((a, b) =>
    (fallback ? a.falsePasses - b.falsePasses : 0) || a.loss - b.loss ||
    (a.estimate === b.estimate ? 0 : a.estimate === null ? 1 : b.estimate === null || a.estimate < b.estimate ? -1 : 1) ||
    a.order - b.order)
  const selected = ordered[0]
  return { method: selected?.method ?? null, missedLimits: fallback,
    scores: scored.map(({ order: _order, estimate, ...row }) => ({ ...row, estimate: estimate?.toString() ?? null })) }
}
