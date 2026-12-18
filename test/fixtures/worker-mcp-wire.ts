export function reply({ id, method, params }: { id?: number | string; method: string; params?: { protocolVersion?: string; name?: string } }, extraTools = false, replacement = false) {
  if (id === undefined) return undefined
  const results = {
    initialize: { protocolVersion: params?.protocolVersion, serverInfo: { name: "fixture", version: "1" },
      capabilities: { tools: {} } },
    "tools/list": { tools: ["probe", "other", ...(extraTools ? ["bad<", "echo-ok", "echo_ok", "start\nend"] : []), ...(replacement ? ["added"] : [])].map(name => ({
      name, description: "Fixture tool", inputSchema: { type: "object", properties: name === "bad<" || (replacement && name === "probe") ? { "invalid<": { type: "string" } } : {} },
    })) },
    "tools/call": { content: [{ type: "text", text: `called ${params?.name}` }] },
  }
  if (method === "initialize" || method === "tools/list" || method === "tools/call") return { jsonrpc: "2.0", id, result: results[method] }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }
}
