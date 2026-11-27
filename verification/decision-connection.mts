import { request as httpRequest, type IncomingMessage } from "node:http"
import { request as httpsRequest } from "node:https"
import { url as inspectorUrl } from "node:inspector"
import { homedir } from "node:os"
import { join } from "node:path"
import { getEnabledCategories } from "node:trace_events"
import { debuglog } from "node:util"
import { readText } from "./decision-file.mts"

export const MODEL = "gpt-6-luna"
export const SATISFIED = "satisfied"
export const NOT_SATISFIED = "not satisfied"
export const RESPONSE_BYTES = 64 * 1024

type Verdict = typeof SATISFIED | typeof NOT_SATISFIED | "tie"
type Usage = { input: number, output: number }
export type Answer = { verdict: Verdict, usage: Usage } | { verdict: "invalid evidence", usage?: Usage }
export type ConnectionInputs = {
  configuration?: () => unknown
  env?: NodeJS.ProcessEnv
  request?: typeof httpRequest
}

function loadConfiguration(env: NodeJS.ProcessEnv): unknown {
  const home = homedir()
  const configured = env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent")
  const dir = configured === "~" ? home : configured.startsWith("~/") ? join(home, configured.slice(2)) : configured
  return JSON.parse(readText(join(dir, "models.json"), 1024 * 1024))
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function endpoint(base: unknown): URL | undefined {
  if (typeof base !== "string" || !/^https?:\/\//i.test(base) || /[\s\\?#]/u.test(base)) return
  const url = URL.parse(base)
  if (!url || url.username || url.password) return
  const loopback = /^127\.\d+\.\d+\.\d+$/.test(url.hostname) || url.hostname === "[::1]"
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return
  url.pathname = url.pathname.replace(/\/+$/, "") + "/decisions"
  return url
}

const probability = (value: unknown): value is number =>
  typeof value === "number" && value >= 0 && value <= 1
const tokens = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0

function decode(body: unknown, name: string): Answer {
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

export function connect(inputs: ConnectionInputs):
  { refusal: string } | { ask: (name: string, body: string, signal: AbortSignal) => Promise<Answer> } {
  const refusal = diagnosticRefusal()
  if (refusal) return { refusal }
  try {
    const env = inputs.env ?? process.env
    const config = inputs.configuration ? inputs.configuration() : loadConfiguration(env)
    const provider = record(record(record(config)?.providers)?.openai)
    const raw = provider?.apiKey
    const setting = "providers.openai.apiKey"
    if (typeof raw === "string" && raw.startsWith("!")) return { refusal: setting + " cannot run a command" }
    const reference = typeof raw === "string" && raw.match(/^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/)
    const key = reference ? env[(reference[1] ?? reference[2])!] : raw
    if (typeof key !== "string" || !key.trim()) return { refusal: "missing " + setting }
    if (!/^[\x21-\x7e]+$/.test(key) || (!reference && key.includes("$"))) return { refusal: "invalid " + setting }
    const url = endpoint(provider?.baseUrl)
    if (!url) return { refusal: "providers.openai.baseUrl must use encrypted HTTP or a literal loopback address" }
    const request = inputs.request ?? (url.protocol === "https:" ? httpsRequest : httpRequest)

    return {
      async ask(name, body, signal) {
        try {
          signal.throwIfAborted()
          const response = await new Promise<IncomingMessage>((resolve, reject) => {
            const req = request(url, {
              method: "POST", agent: false, rejectUnauthorized: true, signal,
              headers: { authorization: "Bearer " + key, "content-type": "application/json",
                "content-length": Buffer.byteLength(body) },
            }, resolve)
            req.on("error", reject)
            req.once("upgrade", (_response, socket) => {
              socket.destroy()
              reject(new Error("Unexpected protocol upgrade"))
            })
            req.end(body)
          })
          if (response.statusCode !== 200) {
            response.destroy()
            return { verdict: "invalid evidence" }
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
          return decode(JSON.parse(text), name)
        } catch {
          return { verdict: "invalid evidence" }
        }
      },
    }
  } catch {
    return { refusal: "cannot read local Pi models.json for providers.openai.apiKey and providers.openai.baseUrl" }
  }
}
