export function reply({ id, method, params }: { id?: number | string; method: string; params?: { protocolVersion?: string } }) {
  if (id === undefined) return undefined
  const results = {
    initialize: { protocolVersion: params?.protocolVersion, serverInfo: { name: "fixture", version: "1" },
      capabilities: { tools: {} } },
    "tools/list": { tools: ["probe", "other"].map(name => ({
      name, description: "Fixture tool", inputSchema: { type: "object", properties: {} },
    })) },
  }
  if (method === "initialize" || method === "tools/list") return { jsonrpc: "2.0", id, result: results[method] }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }
}
