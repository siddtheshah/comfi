// ComFi Local MCP WebMCP Bridge
// Connects document.modelContext (WebMCP) to the locally running comfi-mcp HTTP server.

const LOCAL_MCP_BASE = 'http://127.0.0.1:3847'

async function callLocalMcpTool(name, args) {
  const response = await fetch(`${LOCAL_MCP_BASE}/tools/${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(args ?? {}),
  })
  const payload = await response.json()
  if (!response.ok) {
    throw new Error(payload.error || `ComFi MCP tool '${name}' failed with HTTP ${response.status}.`)
  }
  return payload.structuredContent ?? payload
}

async function registerComfiWebMcpTools() {
  const healthRes = await fetch(`${LOCAL_MCP_BASE}/health`)
  if (!healthRes.ok) return

  const { tools } = await fetch(`${LOCAL_MCP_BASE}/tools`).then(r => r.json())
  if (!Array.isArray(tools)) return

  window.__comfiLocalMcp = {
    endpoint: LOCAL_MCP_BASE,
    tools,
    callTool: callLocalMcpTool,
  }

  const modelContext = document.modelContext || navigator.modelContext
  if (!modelContext || typeof modelContext.registerTool !== 'function') return

  for (const tool of tools) {
    await modelContext.registerTool({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      async execute(input) {
        return await callLocalMcpTool(tool.name, input)
      },
    })
  }
}

void registerComfiWebMcpTools()
