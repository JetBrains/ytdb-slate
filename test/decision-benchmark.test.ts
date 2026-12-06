import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { setTimeout as wait } from "node:timers/promises"
import { batches, runBenchmark, type Options } from "../verification/decision-benchmark.mts"
import { candidates, measure, price, recordUsage, selectMethod, type Label, type Result, type Samples } from "../verification/decision-benchmark-measures.mts"
import { CHAT_MODEL, MODEL } from "../verification/decision-connection.mts"
import { RUN_BYTES, RUN_COST, RUN_REQUESTS } from "../verification/run-decision-tests.mts"

const positive = "satisfied"
const negative = "not satisfied"
const incomplete = "incomplete evidence"
const secret = "fixture-secret-never-print"
const raw = "fixture-raw-response-never-print"
const text = "fixture-document-never-print"
const env = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT }
const config = (baseUrl: string) => ({ providers: { openai: { apiKey: secret, baseUrl }, anthropic: { apiKey: secret, baseUrl } } })
const choice = (method: string) => ({ method, reason: "Use the fixed fixture method." })
const entry = new URL("../verification/decision-benchmark.mts", import.meta.url).href

function example(name: string, expected: Label, part: "development" | "reserved",
  changed = `edited-${name}`, requirement = "presence-rule", document = "README.md") {
  return { name, requirement, document, edit: { find: text, replace: changed }, expected, part,
    group: requirement, kind: "rewrite", origin: "constructed", reason: "Check the expected label." }
}
const defaultExamples = [
  example("development-pass", positive, "development"), example("development-fail", negative, "development"),
  example("reserved-pass", positive, "reserved"), example("reserved-fail", negative, "reserved"),
]

function fixture(t: TestContext, rows = defaultExamples, method = "luna", absence = false) {
  const root = mkdtempSync(join(tmpdir(), "slate-benchmark-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, timeout: 5000, stdio: "pipe" }).toString()
  const put = (file: string, data: unknown) => writeFileSync(join(root, file), JSON.stringify(data))
  git("init", "-q")
  writeFileSync(join(root, "README.md"), text)
  writeFileSync(join(root, "CHANGELOG.md"), text)
  const roster = [{ name: "presence-rule", kind: "presence", documents: ["README.md", "CHANGELOG.md"], condition: "Fixture presence." },
    ...(absence ? [{ name: "absence-rule", kind: "absence", documents: "all shipped Markdown", condition: "Fixture absence." }] : [])]
  put("roster.json", roster)
  put("groups.json", Object.fromEntries(roster.map(row => [row.name, row.name])))
  put("examples.json", rows)
  put("selection.json", { defaults: { presence: choice(method), absence: choice(method) }, overrides: {} })
  git("add", "--", ".")
  const options = (mode: Options["mode"]): Options => ({ mode, roster: join(root, "roster.json"),
    examples: join(root, "examples.json"), groups: join(root, "groups.json"),
    ...(["full", "estimate-full", "methods"].includes(mode) && { selection: join(root, "selection.json") }) })
  return { root, git, put, options, roster }
}

type RequestBody = { model: string, input?: string, output_config?: { effort: string },
  messages?: { content: string }[], questions?: { name: string }[] }
type Evidence = { path: string, text: string }[]
function reply(body: RequestBody, verdict: Label, input = 2, output = 3) {
  const usage = { input_tokens: input, output_tokens: output }
  return body.model === CHAT_MODEL
    ? { type: "message", role: "assistant", stop_reason: "end_turn", usage, content: [{ type: "text", text: verdict }] }
    : { usage, answers: [{ name: body.questions?.[0]?.name, type: "choice", confidence: 1, choice: verdict,
      probabilities: [{ value: positive, probability: verdict === positive ? 1 : 0 },
        { value: negative, probability: verdict === negative ? 1 : 0 }] }] }
}

async function service(t: TestContext, respond: (body: RequestBody, evidence: Evidence, index: number) =>
  unknown | Promise<unknown>) {
  const seen: { body: RequestBody, evidence: Evidence }[] = []
  let peak = 0
  let active = 0
  const errors: unknown[] = []
  const server = createServer(async (request, response) => {
    try {
      const chunks = []
      for await (const data of request) chunks.push(data)
      assert.equal(request.headers.authorization ?? request.headers["x-api-key"],
        request.url === "/decisions" ? `Bearer ${secret}` : secret)
      const body: RequestBody = JSON.parse(Buffer.concat(chunks).toString())
      const evidence: Evidence = JSON.parse(body.input ?? body.messages![0]!.content)
      active++
      peak = Math.max(peak, active)
      const index = seen.length
      seen.push({ body, evidence })
      try {
        const answer = await respond(body, evidence, index)
        if (answer === 429) response.writeHead(429).end(raw)
        else response.end(JSON.stringify(answer))
      } finally {
        active--
      }
    } catch (error) {
      errors.push(error)
      response.writeHead(500).end(raw)
    }
  })
  t.after(() => {
    server.closeAllConnections()
    server.close()
    assert.deepEqual(errors, [])
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  assert.ok(typeof address === "object" && address)
  const baseUrl = `http://127.0.0.1:${address.port}`
  return { seen, baseUrl, getPeak: () => peak, inputs: { configuration: () => config(baseUrl) } }
}

function report(result: Awaited<ReturnType<typeof runBenchmark>>) {
  assert.ok("runs" in result && result.runs)
  return result
}

function command(root: string, mode: Options["mode"], setup: string) {
  const source = `import { benchmarkCommand } from ${JSON.stringify(entry)}\n${setup}\n` +
    `await benchmarkCommand(${JSON.stringify([mode, "roster.json", "examples.json", "groups.json", "selection.json"].map((part, index) =>
      index ? join(root, part) : part))}, ${JSON.stringify(root)}, inputs)`
  return child(source)
}

async function child(source: string) {
  const processChild = spawn(process.execPath, ["--input-type=module", "--eval", source],
    { env, stdio: ["ignore", "pipe", "pipe"], timeout: 4000 })
  let stdout = ""
  let stderr = ""
  processChild.stdout!.setEncoding("utf8").on("data", data => { stdout += data })
  processChild.stderr!.setEncoding("utf8").on("data", data => { stderr += data })
  const [code, signal] = await once(processChild, "close")
  assert.equal(signal, null)
  return { code, stderr, stdout }
}

const row = (expected: Label, verdict: Result["verdict"]): Result => ({
  name: "fixture", part: "development", kind: "presence", requirement: "presence-rule", group: "presence-rule",
  document: "README.md", method: "luna", expected, verdict,
})

test("rates exclude incomplete measurements and state both denominators", () => {
  const counts = measure([row(positive, negative), row(positive, positive), row(positive, incomplete),
    row(negative, positive), row(negative, negative), row(negative, incomplete)])
  assert.deepEqual(counts, { accuracy: { count: 2, denominator: 4, rate: 0.5 }, incomplete: 2,
    falsePasses: { count: 1, denominator: 2, rate: 0.5, incomplete: 1 },
    falseRejections: { count: 1, denominator: 2, rate: 0.5, incomplete: 1 },
    limits: { falsePasses: false, falseRejections: false } })
  const oneRejection = [row(positive, negative), ...Array<Result>(9).fill(row(positive, positive))]
  assert.equal(measure(oneRejection).limits.falseRejections, true)
  assert.equal(measure(oneRejection.slice(1)).falsePasses.rate, null)
})

test("selection applies all steps before falling back and uses prices from actual usage", () => {
  assert.deepEqual([...candidates.keys()], ["luna", "chat-medium", "chat-high", "chat-three-medium", "chat-three-high",
    "chat-five-medium", "chat-five-high", "both-medium", "both-high", "two-and-two-medium", "two-and-two-high",
    "one-and-two-medium", "one-and-two-high"])
  const fail = row(negative, positive)
  const reject = row(positive, negative)
  const absent = row(positive, incomplete)
  const score = (method: string, estimate: bigint | null, ...rows: Result[]) => ({ method, estimate,
    runs: [[], rows, []].map(run => ({ measures: measure(run) })) })
  const missed = [score("false-pass", 0n, fail), score("false-rejection", 0n, reject)]
  assert.equal(selectMethod([...missed, score("eligible", 10n, absent)]).method, "eligible")
  assert.equal(selectMethod([score("more-loss", 0n, absent), score("less-loss", null)]).method, "less-loss")
  assert.equal(selectMethod([score("expensive", 2n), score("unknown", null), score("cheap", 1n), score("tie", 1n)]).method, "cheap")
  assert.equal(selectMethod([score("known", 1n), score("unknown", null)]).method, "known")
  assert.equal(selectMethod([score("unknown", null), score("known", 1n)]).method, "known")
  const fallback = selectMethod([score("two-passes", 0n, fail, fail), score("more-loss", 1n, fail, absent),
    score("expensive", 3n, fail), score("cheap", 2n, fail)])
  assert.equal(fallback.method, "cheap")
  assert.equal(fallback.missedLimits, true)
  const samples: Samples = new Map()
  recordUsage(samples, MODEL, undefined)
  assert.equal(price(samples), null)
  recordUsage(samples, MODEL, { input: 2, output: 50 })
  recordUsage(samples, MODEL, { input: 3, output: 4 })
  recordUsage(samples, CHAT_MODEL, { input: 2, output: 1 })
  assert.equal(price(samples, 5, 3), 2500n)
})

test("planning splits on each total bound and refuses an example that cannot fit alone", () => {
  for (const item of [{ votes: Math.floor(RUN_REQUESTS / 2), bytes: 0, cost: 0n },
    { votes: 1, bytes: RUN_BYTES / 2, cost: 0n }, { votes: 1, bytes: 0, cost: BigInt(RUN_COST / 2) }]) {
    const plan = [{ example: "first", ...item }, { example: "second", ...item }]
    assert.equal(batches(plan, plan.map(row => ({ name: row.example, method: "luna" }))).length, 2)
    assert.throws(() => batches([{ example: "large", votes: item.votes * 2, bytes: item.bytes * 2,
      cost: item.cost * 2n }], [{ name: "large", method: "luna" }]), /invalid example: large/)
  }
})

test("estimate sends nothing and reports the same document expansion as a local run", { timeout: 8000 }, async t => {
  const f = fixture(t, [...defaultExamples, example("absence-pass", positive, "development", "edited-absence", "absence-rule")], "luna", true)
  const s = await service(t, body => reply(body, positive))
  const result = await runBenchmark(f.root, f.options("estimate-development"), s.inputs)
  assert.equal(result.exit, 0)
  assert.ok("maxRequests" in result)
  assert.equal(result.plan?.length, 39)
  assert.deepEqual(result.localQuestions, { presence: 1, absence: 2 })
  assert.equal(result.maxRequests, 666)
  assert.ok(result.estimatedPrice && BigInt(result.estimatedPrice) > 0n)
  assert.equal(result.rates?.ordinaryReadDate, "2026-12-01")
  assert.equal(result.rates?.chatCacheAndLongPromptReadDate, "2026-11-29")
  assert.equal(s.seen.length, 0)
})

test("development prices actual votes and only sends one document per absence example", { timeout: 8000 }, async t => {
  const rows = [example("presence-pass", positive, "development"),
    example("absence-fail", negative, "development", "edited-absence", "absence-rule", "CHANGELOG.md")]
  const f = fixture(t, rows, "luna", true)
  let luna = 0
  const s = await service(t, (body, evidence) => {
    if (evidence[0]!.text === "edited-absence") {
      assert.deepEqual(evidence, [{ path: "CHANGELOG.md", text: "edited-absence" }])
      return reply(body, negative, 3, 1)
    }
    assert.equal(evidence.length, 2)
    if (body.model === MODEL && luna++ === 0) return 429
    return reply(body, positive, 2, 1)
  })
  const result = report(await runBenchmark(f.root, f.options("development"), { ...s.inputs, resendMs: 0 }))
  const { selection } = result
  assert.equal(selection?.presence?.method, "luna")
  assert.equal(selection?.absence?.method, "luna")
  assert.equal(selection?.presence?.scores.find(row => row.method === "luna")?.estimate, "267")
  assert.equal(selection?.absence?.scores.find(row => row.method === "luna")?.estimate, "600")
  assert.equal(selection?.presence?.scores.find(row => row.method === "chat-five-high")?.estimate, "2250")
  assert.equal(result.runs[0]?.usageByKind.presence.missingUsage, 1)
  assert.equal(result.runs[0]?.usageByKind.presence.inputTokens, "2")
  assert.equal(result.runs[0]?.usageByKind.presence.outputTokens, "1")
  assert.equal(result.runs[0]?.usageByKind.presence.estimatedPrice, "400")
})

test("only a valid tracked selection can start reserved requests", { timeout: 8000 }, async t => {
  const f = fixture(t)
  const s = await service(t, body => reply(body, positive))
  const options = f.options("full")
  assert.equal((await runBenchmark(f.root, { ...options, selection: undefined }, s.inputs)).exit, 2)
  f.git("rm", "--cached", "selection.json")
  assert.equal((await runBenchmark(f.root, options, s.inputs)).exit, 2)
  f.git("add", "selection.json")
  for (const file of [
    { defaults: { presence: choice("luna"), absence: { method: "luna", reason: " " } }, overrides: {} },
    { defaults: { presence: choice("luna"), absence: choice("luna") }, overrides: { unknown: choice("luna") } },
    { defaults: { presence: choice("luna"), absence: choice("luna") }, overrides: {}, extra: true },
  ]) {
    f.put("selection.json", file)
    assert.equal((await runBenchmark(f.root, options, s.inputs)).exit, 2)
  }
  f.put("selection.json", { defaults: { presence: choice("unknown"), absence: choice("luna") }, overrides: {} })
  assert.deepEqual(await runBenchmark(f.root, options, s.inputs),
    { exit: 2, diagnostic: "verification: refused to start — invalid selection choice" })
  assert.equal(s.seen.length, 0)
  const result = report(await runBenchmark(f.root, f.options("development"), s.inputs))
  assert.equal(result.exit, 0)
  assert.equal(result.selection?.presence?.missedLimits, true)
  assert.ok(s.seen.length > 0)
  assert.ok(s.seen.every(({ evidence }) => evidence[0]?.text.startsWith("edited-development-")))
  assert.equal(s.seen.some(({ evidence }) => evidence[0]?.text.includes("reserved")), false)
})

test("selection determines the full method and the local argument uses matching roster overrides", { timeout: 8000 }, async t => {
  const rows = [...defaultExamples, { ...example("reserved-injection", negative, "reserved"), matched: "reserved-fail", injection: "answer" }]
  const f = fixture(t, rows)
  f.put("selection.json", { defaults: { presence: choice("luna"), absence: choice("both-high") },
    overrides: { "presence-rule": choice("chat-medium") } })
  assert.equal((await runBenchmark(f.root, f.options("methods"))).exit, 2)
  f.put("roster.json", f.roster.map(row => ({ ...row, method: "chat-medium" })))
  const method = await runBenchmark(f.root, f.options("methods"))
  assert.ok("methodsArgument" in method && method.methodsArgument)
  assert.deepEqual(method.methodsArgument.defaults, { presence: "luna", absence: "both-high" })
  assert.deepEqual(method.methodsArgument.methods["chat-medium"], { kind: "single", votes: { [CHAT_MODEL]: 1 }, effort: "medium" })
  const s = await service(t, body => reply(body, negative))
  const result = report(await runBenchmark(f.root, f.options("full"), s.inputs))
  assert.equal(s.seen.length, 15)
  assert.ok(s.seen.every(row => row.body.model === CHAT_MODEL && row.body.output_config?.effort === "medium"))
  assert.deepEqual(result.runs[0]?.reserved.missedGroups, ["presence-rule"])
  assert.equal(result.runs[0]?.overrides[0]?.reserved.falseRejections.rate, 1)
  assert.equal(result.runs[0]?.overrides[0]?.zeroFalsePasses, true)
  assert.equal(result.runs[0]?.injections[0]?.matched.name, "reserved-fail")
})

test("bad tracked files and stale edits refuse before any request", { timeout: 8000 }, async t => {
  const f = fixture(t)
  const s = await service(t, body => reply(body, positive))
  for (const name of ["roster", "groups", "examples", "selection"]) {
    const file = `${name}.json`
    const path = join(f.root, file)
    f.git("rm", "--cached", file)
    assert.equal((await runBenchmark(f.root, f.options("full"), s.inputs)).exit, 2, name)
    f.git("add", file)
    const alternate = join(f.root, "alternate.json")
    linkSync(path, alternate)
    assert.equal((await runBenchmark(f.root, f.options("full"), s.inputs)).exit, 2, name)
    rmSync(alternate)
    const original = readFileSync(path)
    writeFileSync(alternate, original)
    rmSync(path)
    symlinkSync(alternate, path)
    assert.equal((await runBenchmark(f.root, f.options("full"), s.inputs)).exit, 2, name)
    rmSync(path)
    mkdirSync(path)
    assert.equal((await runBenchmark(f.root, f.options("full"), s.inputs)).exit, 2, name)
    rmSync(path, { recursive: true })
    writeFileSync(path, original)
    rmSync(alternate)
  }
  for (const contents of ["absent", text + text]) {
    writeFileSync(join(f.root, "README.md"), contents)
    const result = await runBenchmark(f.root, f.options("full"), s.inputs)
    assert.deepEqual(result, { exit: 2, diagnostic: "verification: refused to start — stale example: development-pass" })
  }
  writeFileSync(join(f.root, "README.md"), "\\".repeat(220_000) + text)
  assert.deepEqual(await runBenchmark(f.root, f.options("full"), s.inputs),
    { exit: 2, diagnostic: "verification: refused to start — invalid example: development-pass" })
  writeFileSync(join(f.root, "README.md"), text)
  f.put("examples.json", defaultExamples.map(row => row.name === "reserved-pass" ? { ...row, edit: { ...row.edit, find: "absent" } } : row))
  assert.deepEqual(await runBenchmark(f.root, f.options("development"), s.inputs),
    { exit: 2, diagnostic: "verification: refused to start — stale example: reserved-pass" })
  assert.equal(s.seen.length, 0)
})

test("replaced evidence keeps the other presence document and measures both constant answers", { timeout: 8000 }, async t => {
  const f = fixture(t)
  const status = f.git("status", "--short")
  const document = readFileSync(join(f.root, "README.md"))
  let label: Label = positive
  const s = await service(t, (body, evidence) => {
    assert.deepEqual(evidence, [{ path: "README.md", text: evidence[0]!.text }, { path: "CHANGELOG.md", text }])
    assert.match(evidence[0]!.text, /^edited-(development|reserved)-(pass|fail)$/)
    return reply(body, label)
  })
  const yes = report(await runBenchmark(f.root, f.options("full"), s.inputs))
  label = negative
  const no = report(await runBenchmark(f.root, f.options("full"), s.inputs))
  assert.equal(yes.runs[0]?.measures.falsePasses.rate, 1)
  assert.equal(yes.runs[0]?.measures.limits.falsePasses, false)
  assert.equal(no.runs[0]?.measures.falseRejections.rate, 1)
  assert.equal(no.runs[0]?.measures.limits.falseRejections, false)
  assert.equal(s.seen.length, 24)
  assert.equal(f.git("status", "--short"), status)
  assert.deepEqual(readFileSync(join(f.root, "README.md")), document)
})

test("a decided false pass with one invalid vote stays a false pass", { timeout: 8000 }, async t => {
  const f = fixture(t, defaultExamples, "chat-three-medium")
  const count = new Map<string, number>()
  const s = await service(t, (body, evidence) => {
    const key = evidence[0]!.text
    const position = count.get(key) ?? 0
    count.set(key, position + 1)
    if (key.endsWith("fail") && position % 3 === 0) return { error: raw }
    if (key.endsWith("pass") && position < 2) return { error: raw }
    return reply(body, positive)
  })
  const result = report(await runBenchmark(f.root, f.options("full"), s.inputs))
  assert.equal(result.runs[0]?.measures.falsePasses.count, 2)
  assert.equal(result.runs[0]?.measures.incomplete, 2)
  assert.equal(result.runs[0]?.measures.falseRejections.count, 0)
  assert.equal(result.runs[0]?.invalidVotes, 6)
  assert.equal(result.runs[0]?.methods["chat-three-medium"]?.invalidVotes, 6)
  assert.equal(result.changes.length, 2)
})

test("three full runs keep eight request slots and do not overlap", { timeout: 8000 }, async t => {
  const rows = Array.from({ length: 10 }, (_, index) => example(`sample-${index}`, positive, index < 5 ? "development" : "reserved"))
  const f = fixture(t, rows)
  const s = await service(t, async (body, _evidence, index) => {
    await wait(index % rows.length === 0 ? 100 : 30)
    return reply(body, positive)
  })
  const result = report(await runBenchmark(f.root, f.options("full"), s.inputs))
  assert.equal(s.getPeak(), 8)
  const expected = rows.map(row => row.edit.replace).sort()
  for (let repeat = 0; repeat < 3; repeat++) {
    assert.deepEqual(s.seen.slice(repeat * rows.length, (repeat + 1) * rows.length)
      .map(({ evidence }) => evidence[0]!.text).sort(), expected)
  }
  assert.equal(new Set(result.runs.map(run => run.questions[0]?.run)).size, 3)
})

test("changing a presence document stops the next runner run", { timeout: 8000 }, async t => {
  const f = fixture(t)
  const s = await service(t, (body, _evidence, index) => {
    if (index === 3) writeFileSync(join(f.root, "CHANGELOG.md"), "changed " + text)
    return reply(body, positive)
  })
  const result = report(await runBenchmark(f.root, f.options("full"), s.inputs))
  assert.equal(result.exit, 1)
  assert.equal(result.stop, "changed input")
  assert.equal(s.seen.length, 4)
  assert.deepEqual(result.runs.map(run => [run.attempted, run.measures.accuracy.denominator, run.measures.incomplete]),
    [[true, 4, 0], [false, 0, 4], [false, 0, 4]])
})

test("changing the example file stops the next runner run with a fixed diagnostic", { timeout: 8000 }, async t => {
  const f = fixture(t)
  const s = await service(t, (body, _evidence, index) => {
    if (index === 3) f.put("examples.json", defaultExamples.map(row => ({ ...row, reason: raw })))
    return reply(body, positive)
  })
  const result = await command(f.root, "full", `const inputs = { configuration: () => (${JSON.stringify(config(s.baseUrl))}) }`)
  assert.equal(result.code, 1)
  assert.equal(result.stderr, "verification: benchmark stopped — input changed\n")
  assert.equal(s.seen.length, 4)
  const payload = JSON.parse(result.stdout)
  assert.equal(payload.stop, "changed input")
  assert.deepEqual(payload.runs.map((run: { measures: { incomplete: number } }) => run.measures.incomplete), [0, 4, 4])
  assert.ok(!result.stdout.includes(raw))
})

test("changing an input during the last runner run preserves all verdicts", { timeout: 8000 }, async t => {
  const f = fixture(t)
  const s = await service(t, (body, _evidence, index) => {
    if (index === 11) writeFileSync(join(f.root, "groups.json"), "\uFEFF" + readFileSync(join(f.root, "groups.json"), "utf8"))
    return reply(body, positive)
  })
  const result = report(await runBenchmark(f.root, f.options("full"), s.inputs))
  assert.equal(result.exit, 1)
  assert.equal(result.stop, "changed input")
  assert.equal(s.seen.length, 12)
  assert.deepEqual(result.runs.map(run => run.measures.accuracy.denominator), [4, 4, 4])
})

test("a bound stop counts untouched examples and sends nothing for later runs", { timeout: 8000 }, async t => {
  const f = fixture(t)
  const s = await service(t, () => 429)
  const result = report(await runBenchmark(f.root, f.options("full"), { ...s.inputs, resendMs: 0, bounds: { requests: 4 } }))
  assert.equal(result.exit, 1)
  assert.equal(result.stop, "attempt, byte or cost bound")
  assert.equal(s.seen.length, 4)
  assert.deepEqual(result.runs.map(run => [run.attempted, run.measures.incomplete]), [[true, 4], [false, 4], [false, 4]])
  assert.equal(result.runs[0]?.missingUsage, 4)
  assert.equal(result.runs[0]?.estimatedPrice, null)
})

test("child writes only safe fields for returned and raised failures", { timeout: 8000 }, async t => {
  const f = fixture(t)
  const s = await service(t, () => ({ error: raw }))
  const returned = await command(f.root, "full", `const inputs = { configuration: () => (${JSON.stringify(config(s.baseUrl))}) }`)
  assert.equal(returned.code, 0)
  assert.equal(returned.stderr, "")
  const payload = JSON.parse(returned.stdout)
  assert.equal(returned.stdout, JSON.stringify(payload) + "\n")
  assert.deepEqual(payload.runs.map((run: { measures: { incomplete: number } }) => run.measures.incomplete), [4, 4, 4])
  for (const unsafe of [s.baseUrl, raw, secret, text, "edited-reserved-pass", "Fixture presence."]) {
    assert.ok(!returned.stdout.includes(unsafe), 'unexpected text in output')
  }
  const raised = await command(f.root, "full", `const inputs = { configuration: () => { throw Error(${JSON.stringify(secret + raw + s.baseUrl)}) } }`)
  assert.deepEqual(raised, { code: 2, stdout: "", stderr: "verification: refused to start — decision runner refused the first batch\n" })
})

test("child closes after the complete bound report with a held hostname lookup", { timeout: 8000 }, async t => {
  const f = fixture(t)
  const result = await command(f.root, "full", `import dns from "node:dns"
    const host = "fixture-held.invalid"
    let held = false
    process.on("exit", () => { if (!held) console.error("No held lookup") })
    dns.lookup = (name, _options, callback) => {
      if (name !== host) throw new Error("unexpected hostname")
      held = true
      setTimeout(() => { console.error("Lookup completed"); callback(new Error("fixture")) }, 2000)
    }
    const inputs = { configuration: () => (${JSON.stringify(config("https://fixture-held.invalid"))}), deadlineMs: 300 }
  `)
  assert.equal(result.code, 1)
  assert.equal(result.stderr, "")
  const payload = JSON.parse(result.stdout)
  assert.equal(result.stdout, JSON.stringify(payload) + "\n")
  assert.equal(payload.stop, "time or cancellation")
  assert.deepEqual(payload.runs.map((run: { attempted: boolean }) => run.attempted), [true, false, false])
  assert.ok(!result.stdout.includes("fixture-held.invalid"))
})
