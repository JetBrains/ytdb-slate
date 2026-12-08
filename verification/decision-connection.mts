import { addAbortListener } from "node:events"
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http"
import { request as httpsRequest } from "node:https"
import { url as inspectorUrl } from "node:inspector"
import { homedir } from "node:os"
import { join } from "node:path"
import { setTimeout as wait } from "node:timers/promises"
import { getEnabledCategories } from "node:trace_events"
import { debuglog } from "node:util"
import { readText } from "./decision-file.mts"

export const MODEL = "gpt-6-luna"
export const CHAT_MODEL = "claude-haiku-5-5"
export const CHAT_OUTPUT_TOKENS = 8192

export type ChatEffort = "medium" | "high"
export const SATISFIED = "satisfied"
export const NOT_SATISFIED = "not satisfied"
export const RESPONSE_BYTES = 64 * 1024
export const RESEND_MS = 250
const MAX_REFUSAL_WAIT_MS = 60_000

type Verdict = typeof SATISFIED | typeof NOT_SATISFIED | "tie"
type Usage = { input: number, output: number }
type Invalid = { verdict: "invalid evidence", usage?: Usage }
export type Answer = { verdict: Verdict, usage: Usage } | Invalid
type ChatAnswer = { verdict: Exclude<Verdict, "tie">, usage: Usage } | Invalid
type RateLimited = { outcome: "rate limited" }
type Refusal = { refusal: string }
const invalid = (): Invalid => ({ verdict: "invalid evidence" })
export type ConnectionInputs = {
  configuration?: () => unknown
  env?: NodeJS.ProcessEnv
  request?: typeof httpRequest
  refusalTimer?: (delay: number, signal: AbortSignal) => Promise<void>
}

function refusalDelay(response: IncomingMessage, fallback: number): number {
  const read = (name: string, format: RegExp) => {
    const values = response.headersDistinct[name]
    const value = values?.[0]
    return values?.length === 1 && value && value.length <= 32 && format.test(value) ? Number(value) : undefined
  }
  const milliseconds = read("retry-after-ms", /^\d+(?:\.\d+)?$/)
  const seconds = milliseconds === undefined ? read("retry-after", /^\d+$/) : undefined
  return Math.min(MAX_REFUSAL_WAIT_MS, milliseconds ?? (seconds === undefined ? fallback : seconds * 1000))
}

type RefusalWait = { signal: AbortSignal, fallbackMs: number }

const duplicateMember = Symbol()

export function parseUniqueJson(text: string): unknown {
  const value: unknown = JSON.parse(text)
  // Check names in valid JSON text before accepting values that JSON.parse could overwrite.
  const objects: Set<string>[] = []
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:|"(?:[^"\\]|\\.)*"|[{}]/g)) {
    if (token === "{") objects.push(new Set())
    else if (token === "}") objects.pop()
    else if (token.endsWith(":")) {
      const name: string = JSON.parse(token.slice(0, -1))
      const names = objects.at(-1)!
      if (names.has(name)) throw duplicateMember
      names.add(name)
    }
  }
  return value
}

function loadConfiguration(env: NodeJS.ProcessEnv): unknown {
  const home = homedir()
  const configured = env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent")
  const dir = configured === "~" ? home : configured.startsWith("~/") ? join(home, configured.slice(2)) : configured
  return parseUniqueJson(readText(join(dir, "models.json"), 1024 * 1024))
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function endpoint(base: unknown, destination: "decisions" | "v1/messages"): URL | undefined {
  if (typeof base !== "string" || !/^https?:\/\//i.test(base) || /[\s\\?#]/u.test(base)) return
  const url = URL.parse(base)
  if (!url || url.username || url.password) return
  const loopback = /^127\.\d+\.\d+\.\d+$/.test(url.hostname) || url.hostname === "[::1]"
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return
  if (destination === "v1/messages") {
    if (/[\x00-\x1f\x7f]/u.test(base)) return
    // Pi joins the beta Messages suffix to the raw base before parsing the address.
    return URL.parse(base + (base.endsWith("/") ? "" : "/") + "v1/messages?beta=true") ?? undefined
  }
  url.pathname = url.pathname.replace(/\/+$/, "") + "/decisions"
  return url
}

const probability = (value: unknown): value is number =>
  typeof value === "number" && value >= 0 && value <= 1
const tokens = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0

function decodeLuna(body: unknown, name: string): Answer {
  const reply = record(body)
  const usage = record(reply?.usage)
  if (!tokens(usage?.input_tokens) || !tokens(usage?.output_tokens)) return { verdict: "invalid evidence" }
  const safeUsage = { usage: { input: usage.input_tokens, output: usage.output_tokens } }
  const invalid: Answer = { verdict: "invalid evidence", ...safeUsage }
  const rows = reply?.answers
  if (reply?.error != null || !Array.isArray(rows) || rows.length !== 1) return invalid
  const answer = record(rows[0])
  if (answer?.name !== name || answer.type !== "choice" || !probability(answer.confidence)) return invalid
  const choice = answer.choice
  const values = answer.probabilities
  if ((choice !== SATISFIED && choice !== NOT_SATISFIED) || !Array.isArray(values) || values.length !== 2) return invalid
  const yes = record(values.find((value: unknown) => record(value)?.value === SATISFIED))?.probability
  const no = record(values.find((value: unknown) => record(value)?.value === NOT_SATISFIED))?.probability
  if (!probability(yes) || !probability(no) || Math.abs(yes + no - 1) > 0.001) return invalid
  if (yes === no) return { verdict: "tie", ...safeUsage }
  const winner = yes > no ? SATISFIED : NOT_SATISFIED
  return choice === winner ? { verdict: winner, ...safeUsage } : invalid
}

function decodeChat(body: unknown): ChatAnswer {
  const reply = record(body)
  const usage = record(reply?.usage)
  const input = usage?.input_tokens
  const output = usage?.output_tokens
  const cacheRead = usage?.cache_read_input_tokens ?? 0
  const cacheWrite = usage?.cache_creation_input_tokens ?? 0
  if (!tokens(input) || !tokens(output) || !tokens(cacheRead) || !tokens(cacheWrite)
    || !tokens(input + cacheRead + cacheWrite)) return invalid()
  const safeUsage = { input: input + cacheRead + cacheWrite, output }
  const incomplete: Invalid = { verdict: "invalid evidence", usage: safeUsage }
  if (reply?.type !== "message" || reply.role !== "assistant" || reply.error != null
    || reply.stop_reason !== "end_turn" || output > CHAT_OUTPUT_TOKENS || !Array.isArray(reply.content)) return incomplete
  let answer = ""
  for (const raw of reply.content) {
    const part = record(raw)
    if (part?.type === "thinking" && typeof part.thinking === "string") continue
    if (part?.type === "redacted_thinking" && typeof part.data === "string") continue
    if (part?.type !== "text" || typeof part.text !== "string") return incomplete
    answer += part.text
  }
  return answer === SATISFIED || answer === NOT_SATISFIED
    ? { verdict: answer, usage: safeUsage } : incomplete
}

// JavaScript debug sections measured on Node 22.23.1, 24.18.0 and 24.22.3.
// Rebuild this list from Node's embedded JavaScript source when a pinned Node version changes.
const debugSections = [
  "async_loader_worker", "child_process", "esm", "fetch", "http", "http2", "https",
  "inspect", "inspect_probe", "module", "module_hooks", "module_timer", "net", "quic",
  "repl", "source_map", "stream", "stream_socket", "test_runner", "timer", "tls",
  "undici", "undici:socks5", "undici:socks5-proxy", "websocket", "worker",
]

function diagnosticRefusal(): string | undefined {
  // Only the listed sections are detectable after Node's debug environment variables are cleared.
  // The check does not cover other instrumentation or diagnostics enabled after startup.
  if (process.env.NODE_DEBUG || debugSections.some(section => debuglog(section).enabled)) {
    return "Node debug logging must be disabled"
  }
  if (process.env.NODE_DEBUG_NATIVE) return "Node native debug logging must be disabled"
  if (getEnabledCategories()) return "Node trace events must be disabled"
  if (inspectorUrl() !== undefined) return "The Node inspector must not be listening"
  return undefined
}

function connectService(
  inputs: ConnectionInputs, service: "openai" | "anthropic", destination: "decisions" | "v1/messages",
): Refusal | { send: <T>(body: string, signal: AbortSignal, decode: (reply: unknown) => T, retry?: RefusalWait) => Promise<T | Invalid | RateLimited> } {
  const refusal = diagnosticRefusal()
  if (refusal) return { refusal }
  const prefix = "providers." + service
  const setting = prefix + ".apiKey"
  const address = prefix + ".baseUrl"
  try {
    const env = inputs.env ?? process.env
    const config = inputs.configuration ? inputs.configuration() : loadConfiguration(env)
    const provider = record(record(record(config)?.providers)?.[service])
    const raw = provider?.apiKey
    if (typeof raw === "string" && raw.startsWith("!")) return { refusal: setting + " cannot run a command" }
    const reference = typeof raw === "string" && raw.match(/^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/)
    const key = reference ? env[(reference[1] ?? reference[2])!] : raw
    if (typeof key !== "string" || !key.trim()) return { refusal: "missing " + setting }
    if (!/^[\x21-\x7e]+$/.test(key) || (!reference && key.includes("$"))) return { refusal: "invalid " + setting }
    const url = endpoint(provider?.baseUrl, destination)
    if (!url) return { refusal: address + " must use encrypted HTTP or a literal loopback address" }
    const request = inputs.request ?? (url.protocol === "https:" ? httpsRequest : httpRequest)
    const auth = service === "anthropic"
      ? { "x-api-key": key, "anthropic-version": "2023-06-01" }
      : { authorization: "Bearer " + key }
    return {
      async send(body, signal, decode, retry) {
        let req: ClientRequest | undefined
        let closed: Promise<void> | undefined
        let abort: ReturnType<typeof addAbortListener> | undefined
        try {
          signal.throwIfAborted()
          const response = await new Promise<IncomingMessage>((resolve, reject) => {
            const outgoing = req = request(url, {
              method: "POST", agent: false, rejectUnauthorized: true,
              headers: { ...auth, "content-type": "application/json",
                "content-length": Buffer.byteLength(body) },
            }, resolve)
            // Keep the byte limit and retain all fields so repeats cannot look unique.
            outgoing.maxHeadersCount = 0
            outgoing.on("error", reject)
            closed = new Promise<void>(done => outgoing.once("close", () => {
              reject(new Error("Request closed"))
              done()
            }))
            abort = addAbortListener(signal, () => outgoing.destroy())
            outgoing.once("upgrade", (_response, socket) => {
              socket.destroy()
              reject(new Error("Unexpected protocol upgrade"))
            })
            outgoing.end(body)
          })
          if (response.statusCode !== 200) {
            response.destroy()
            if (response.statusCode !== 429) return invalid()
            const delay = Math.ceil(refusalDelay(response, retry?.fallbackMs ?? RESEND_MS))
            req?.destroy()
            await closed
            const waitSignal = retry?.signal ?? signal
            const pending = inputs.refusalTimer ? inputs.refusalTimer(delay, waitSignal)
              : wait(delay, undefined, { signal: waitSignal })
            await pending.catch(() => undefined)
            return { outcome: "rate limited" }
          }
          const chunks: Buffer[] = []
          let size = 0
          for await (const chunk of response as AsyncIterable<Buffer>) {
            size += chunk.length
            if (size > RESPONSE_BYTES) throw new Error("Response too large")
            chunks.push(chunk)
          }
          signal.throwIfAborted()
          const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))
          return decode(parseUniqueJson(text))
        } catch {
          return invalid()
        } finally {
          req?.destroy()
          await closed
          abort?.[Symbol.dispose]()
        }
      },
    }
  } catch (error) {
    if (error === duplicateMember) return { refusal: "ambiguous entries in local Pi models.json" }
    return { refusal: "cannot read local Pi models.json for " + setting + " and " + address }
  }
}

export function connect(inputs: ConnectionInputs):
  Refusal | { ask: (name: string, body: string, signal: AbortSignal, retry?: RefusalWait) => Promise<Answer | RateLimited> } {
  const connection = connectService(inputs, "openai", "decisions")
  if ("refusal" in connection) return connection
  return { ask: (name, body, signal, retry) => connection.send(body, signal, reply => decodeLuna(reply, name), retry) }
}

type ChatQuestion = { instructions: string, evidence: readonly { path: string, text: string }[] }

export function encodeChat(question: ChatQuestion, effort: ChatEffort): string {
  return JSON.stringify({
    model: CHAT_MODEL,
    max_tokens: CHAT_OUTPUT_TOKENS,
    thinking: { type: "adaptive" },
    output_config: { effort },
    system: question.instructions + "\nReply with exactly one label: " + SATISFIED + " or " + NOT_SATISFIED + "."
      + " Do not add formatting marks, quotation marks, punctuation, an explanation, or any other text.",
    messages: [{ role: "user", content: JSON.stringify(question.evidence) }],
  })
}

export function connectChat(inputs: ConnectionInputs, effort: ChatEffort):
  Refusal | { ask: (question: ChatQuestion, signal: AbortSignal, retry?: RefusalWait) => Promise<ChatAnswer | RateLimited> } {
  if (effort !== "medium" && effort !== "high") return { refusal: "chat reasoning effort must be medium or high" }
  const connection = connectService(inputs, "anthropic", "v1/messages")
  if ("refusal" in connection) return connection
  return {
    async ask(question, signal, retry) {
      try {
        return await connection.send(encodeChat(question, effort), signal, decodeChat, retry)
      } catch {
        return invalid()
      }
    },
  }
}
