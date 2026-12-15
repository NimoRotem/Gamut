/**
 * Where code in this container reaches the agent's remote MCP tools over plain
 * HTTP (docs/mcp-from-code.md). Built here rather than sent by the host: a
 * cloud VM rewrites SUPERAGENT_HOST_API_URL to an address it can reach, and
 * only the variables it knows by name.
 */
export function mcpProxyBaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const { SUPERAGENT_HOST_API_URL: hostApiUrl, SUPERAGENT_AGENT_SLUG: agentSlug } = env
  if (!hostApiUrl || !agentSlug) return undefined
  return `${hostApiUrl.replace(/\/+$/, '')}/mcp-proxy/${encodeURIComponent(agentSlug)}`
}

// Set once at load, for every process this server starts: dashboards and
// widgets inherit it as it is, a session gets its own form (claude-code.ts).
const baseUrl = mcpProxyBaseUrl()
if (baseUrl) process.env.MCP_PROXY_BASE_URL = baseUrl
