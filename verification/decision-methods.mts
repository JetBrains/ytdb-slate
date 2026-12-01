import { CHAT_MODEL, MODEL, NOT_SATISFIED, record, SATISFIED, type Answer, type ChatEffort } from "./decision-connection.mts"

export const ruleName = /^[a-z][a-z0-9-]{0,63}$/
export type Model = typeof MODEL | typeof CHAT_MODEL
type Method = { kind: string, models: Model[], effort?: ChatEffort }
export type Verdict = typeof SATISFIED | typeof NOT_SATISFIED | "incomplete evidence"

export function validateMethods(input: unknown) {
  const config = record(input)
  if (!config || Object.keys(config).length !== 2) return
  const entries = record(config.methods)
  const defaults = record(config.defaults)
  if (!entries || !defaults || Object.keys(defaults).length !== 2) return
  const methods = new Map<string, Method>()
  for (const [name, raw] of Object.entries(entries)) {
    const method = record(raw)
    const votes = record(method?.votes)
    if (!ruleName.test(name) || !method || !votes ||
      Object.keys(method).some(key => !["kind", "votes", "effort"].includes(key))) return
    let luna = 0
    let chat = 0
    for (const [model, count] of Object.entries(votes)) {
      if ((model !== MODEL && model !== CHAT_MODEL) || typeof count !== "number" ||
        !Number.isInteger(count) || count < 1 || count > 5) return
      if (model === MODEL) luna = count
      else chat = count
    }
    const effort = method.effort
    if (chat ? effort !== "medium" && effort !== "high" : Object.hasOwn(method, "effort")) return
    const kind = method.kind
    if (!(kind === "single" && luna + chat === 1 ||
      kind === "majority" && luna === 0 && (chat === 3 || chat === 5) ||
      kind === "both" && luna === 1 && chat === 1 ||
      kind === "combined" && luna > 0 && chat > 0 && luna + chat <= 5)) return
    methods.set(name, { kind, models: [...Array<Model>(luna).fill(MODEL), ...Array<Model>(chat).fill(CHAT_MODEL)],
      ...(effort === "medium" || effort === "high" ? { effort } : {}) })
  }
  const { presence, absence } = defaults
  if (typeof presence !== "string" || typeof absence !== "string" ||
    !methods.has(presence) || !methods.has(absence)) return
  return { methods, defaults: { presence, absence } }
}

export function firstGroupSize(method: Method): number {
  const count = method.models.length
  return method.kind === "both" ? count : Math.floor(count / 2) + 1
}

export function combine(method: Method, answers: readonly Answer["verdict"][]): Verdict | undefined {
  const count = method.models.length
  const yes = answers.filter(answer => answer === SATISFIED).length
  const no = answers.filter(answer => answer === NOT_SATISFIED || answer === "tie").length
  const yesNeeded = firstGroupSize(method)
  const noNeeded = method.kind === "both" ? 1 : method.kind === "combined" ? Math.ceil(count / 2) : yesNeeded
  if (yes >= yesNeeded) return SATISFIED
  if (no >= noNeeded) return NOT_SATISFIED
  const remaining = count - answers.length
  return yes + remaining < yesNeeded && no + remaining < noNeeded ? "incomplete evidence" : undefined
}
