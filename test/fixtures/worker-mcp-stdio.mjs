import { appendFileSync, existsSync } from "node:fs"
import { createInterface } from "node:readline"
import { reply } from "./worker-mcp-wire.ts"

const { SLATE_TEST_STARTS, SLATE_TEST_EXITS, SLATE_TEST_TOKEN, SLATE_TEST_ENV, SLATE_TEST_CALLS } = process.env
appendFileSync(SLATE_TEST_STARTS, JSON.stringify({
  executable: process.execPath, args: process.argv.slice(1), cwd: process.cwd(),
  token: SLATE_TEST_TOKEN, env: SLATE_TEST_ENV, pid: process.pid,
}) + "\n")
process.on("exit", () => appendFileSync(SLATE_TEST_EXITS, process.pid + "\n"))
process.on("SIGTERM", () => process.exit(0))

for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line)
  if (request.method === "tools/call" && SLATE_TEST_CALLS) {
    appendFileSync(SLATE_TEST_CALLS, JSON.stringify(request.params.name) + "\n")
  }
  const marker = process.env.SLATE_TEST_REPLACEMENT
  const response = reply(request, process.env.SLATE_TEST_EXTRA_TOOLS === "true", marker !== undefined && existsSync(marker))
  if (response) process.stdout.write(JSON.stringify(response) + "\n")
}
