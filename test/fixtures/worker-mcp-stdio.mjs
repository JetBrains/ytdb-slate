import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { createInterface } from "node:readline"
import { reply } from "./worker-mcp-wire.ts"

const { SLATE_TEST_STARTS, SLATE_TEST_EXITS, SLATE_TEST_TOKEN, SLATE_TEST_ENV, SLATE_TEST_CALLS } = process.env
appendFileSync(SLATE_TEST_STARTS, JSON.stringify({
  executable: process.execPath, args: process.argv.slice(1), cwd: process.cwd(),
  token: SLATE_TEST_TOKEN, env: SLATE_TEST_ENV, pid: process.pid,
}) + "\n")
process.on("exit", () => appendFileSync(SLATE_TEST_EXITS, process.pid + "\n"))
process.on("SIGTERM", () => process.exit(0))

const control = process.env.SLATE_TEST_CONTROL
const lists = new Map()
const send = message => process.stdout.write(JSON.stringify(message) + "\n")
let listCount = 0
let refresh = 0
function update() {
  if (!existsSync(control)) return
  const state = JSON.parse(readFileSync(control, "utf8"))
  if ((state.refresh ?? 0) > refresh) {
    refresh = state.refresh
    send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })
  }
  for (const [index, id] of lists) {
    const result = state.lists[index - 1]
    if (!result) continue
    lists.delete(index)
    send({ jsonrpc: "2.0", id, result: {
      tools: result.tools.map(item => {
        const [name, demoted] = typeof item === "string" ? [item, false] : item
        return { name, description: "Fixture tool", inputSchema: {
          type: "object", properties: demoted ? { "invalid<": { type: "string" } } : {},
        } }
      }),
      nextCursor: result.nextCursor,
    } })
  }
}
if (control) setInterval(update, 5).unref()

for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line)
  if (request.method === "tools/call" && SLATE_TEST_CALLS) {
    appendFileSync(SLATE_TEST_CALLS, JSON.stringify(request.params.name) + "\n")
  }
  const { SLATE_TEST_WIRE, SLATE_TEST_HOLD } = process.env
  if (SLATE_TEST_WIRE) appendFileSync(SLATE_TEST_WIRE, JSON.stringify({
    label: process.argv[2], method: request.method, name: request.params?.name,
  }) + "\n")
  if (request.method === SLATE_TEST_HOLD) continue
  if (control && request.method === "tools/list") {
    lists.set(++listCount, request.id)
    update()
    continue
  }
  const marker = process.env.SLATE_TEST_REPLACEMENT
  const response = reply(request, process.env.SLATE_TEST_EXTRA_TOOLS === "true", marker !== undefined && existsSync(marker), process.env.SLATE_TEST_RESOURCES === "true")
  if (response) process.stdout.write(JSON.stringify(response) + "\n")
}
