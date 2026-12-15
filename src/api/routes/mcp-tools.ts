/**
 * An agent's remote MCP tools as plain HTTP routes, for code that speaks no
 * MCP: scripts the agent runs, its dashboards and its widgets.
 *
 *   GET  /:agentSlug                        the agent's MCP servers
 *   GET  /:agentSlug/:mcpId/tools           a server's tools, with their schemas
 *   POST /:agentSlug/:mcpId/tools/:tool     call a tool; the body is its arguments
 *
 * Each also exists under /:agentSlug/s/:sessionId, as on the account proxy: a
 * card the call raises then shows in that session only.
 *
 * A call is sent through the MCP proxy route in process, so policy, review,
 * proxy rules, credentials, reconnecting and the log are the proxy's. These
 * routes only translate. They live under /api/mcp-proxy because the cloud
 * gateways let that prefix wait for a review; others are cut off at 30s.
 */
import { Hono, type Context } from 'hono'
import crypto from 'crypto'
import { validateProxyToken } from '@shared/lib/proxy/token-store'
import { agents } from '@shared/lib/agent-actor'
import { listAgentMcpConnections } from '@shared/lib/container/connection-runtime-projections'
import { resolveMcpConnection } from '@shared/lib/mcp/connections'
import { isJsonObject, parseExactJson, readJsonRpcResponse, rpcErrorToHttp, toolResultToHttp } from '@shared/lib/mcp/tool-http'
import mcpProxy, { CALLER_SESSION_HEADER } from './mcp-proxy'

// The first version with structured results. Later ones let a server end the
// stream before the answer and have the client come back for it.
const PROTOCOL_VERSION = '2025-06-18'

// A server whose cursor never ends must not hold the request forever.
const MAX_TOOL_PAGES = 100

const mcpTools = new Hono()

/** The agent the token is for, or the response that refuses the request. */
async function authorizeAgent(c: Context): Promise<string | Response> {
  const header = c.req.header('Authorization')
  if (!header?.startsWith('Bearer ')) return c.json({ error: 'Missing or invalid Authorization header' }, 401)
  const agentSlug = await validateProxyToken(header.slice(7))
  if (!agentSlug) return c.json({ error: 'Invalid proxy token' }, 401)
  if (agentSlug !== c.req.param('agentSlug')) return c.json({ error: 'Token does not match agent' }, 403)
  return agentSlug
}

/** Send one JSON-RPC request through the MCP proxy: its result, or the response that reports the failure. */
async function callMcp(
  c: Context,
  agentSlug: string,
  method: 'tools/list' | 'tools/call',
  params: Record<string, unknown>,
): Promise<{ result: unknown } | Response> {
  const mcpId = c.req.param('mcpId') ?? ''
  const callerSessionId = c.req.param('sessionId')
  const actor = await agents.require(agentSlug)
  const id = crypto.randomUUID()
  const response = await mcpProxy.fetch(
    new Request(`http://mcp-proxy/${encodeURIComponent(agentSlug)}/${encodeURIComponent(mcpId)}`, {
      method: 'POST',
      signal: c.req.raw.signal,
      headers: {
        Authorization: c.req.header('Authorization') ?? '',
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Session-Id': await actor.mcpSessions.shared(mcpId, PROTOCOL_VERSION),
        'MCP-Protocol-Version': PROTOCOL_VERSION,
        ...(callerSessionId ? { [CALLER_SESSION_HEADER]: callerSessionId } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    }),
    { calledFrom: callerSessionId ? 'script' : 'artifact' },
  )

  if (!response.ok) return failedResponse(c, response)
  const answer = await readJsonRpcResponse(response, id)
  if (!answer) {
    return c.json({ error: 'mcp_error', message: 'The MCP server closed the response without answering the call.' }, 502)
  }
  if (answer.error) {
    const { status, body } = rpcErrorToHttp(answer.error)
    return c.json(body, status)
  }
  return { result: answer.result }
}

/** The proxy's own refusals pass as they are; an MCP server's error gets the same shape and keeps its status. */
async function failedResponse(c: Context, response: Response): Promise<Response> {
  const text = await response.text()
  const headers = new Headers({ 'Content-Type': 'application/json' })
  const retryAfter = response.headers.get('retry-after')
  if (retryAfter) headers.set('Retry-After', retryAfter)
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    body = null
  }
  const error = (body as { error?: unknown } | null)?.error
  if (typeof error === 'string') return new Response(text, { status: response.status, headers })
  const rpcMessage = (error as { message?: unknown } | undefined)?.message
  return new Response(JSON.stringify({
    error: 'mcp_error',
    message: typeof rpcMessage === 'string' ? rpcMessage : text.slice(0, 1000) || `The MCP server answered ${response.status}.`,
  }), { status: response.status, headers })
}

async function listServers(c: Context): Promise<Response> {
  const agentSlug = await authorizeAgent(c)
  if (agentSlug instanceof Response) return agentSlug
  const connections = await listAgentMcpConnections(agentSlug, '')
  return c.json({
    servers: connections.map(({ id, name, status, tools }) => ({ id, name, status, tools: tools.map((tool) => tool.name) })),
  })
}

/** Every tool the server lists now, page by page. */
async function fetchTools(c: Context, agentSlug: string): Promise<unknown[] | Response> {
  const tools: unknown[] = []
  let cursor: string | undefined
  for (let page = 0; page < MAX_TOOL_PAGES; page++) {
    const answer = await callMcp(c, agentSlug, 'tools/list', cursor ? { cursor } : {})
    if (answer instanceof Response) return answer
    const result = answer.result as { tools?: unknown; nextCursor?: unknown } | null | undefined
    if (Array.isArray(result?.tools)) tools.push(...result.tools)
    if (typeof result?.nextCursor !== 'string' || !result.nextCursor) break
    cursor = result.nextCursor
  }
  return tools
}

async function listTools(c: Context): Promise<Response> {
  const agentSlug = await authorizeAgent(c)
  if (agentSlug instanceof Response) return agentSlug
  const tools = await fetchTools(c, agentSlug)
  return tools instanceof Response ? tools : c.json({ tools })
}

/**
 * The response for a tool the server does not have, or null. No policy names
 * such a tool, so the proxy would hold a misspelled name for the user to
 * review. The stored list answers for a tool it has; only the server can say
 * that there is none.
 */
async function unknownTool(c: Context, agentSlug: string, tool: string): Promise<Response | null> {
  const resolved = await resolveMcpConnection(agentSlug, c.req.param('mcpId') ?? '')
  // An unassigned server is the proxy's to refuse.
  if (!resolved.ok || resolved.connection.descriptor.tools.some(({ name }) => name === tool)) return null
  const tools = await fetchTools(c, agentSlug)
  if (tools instanceof Response) return tools
  if (tools.some((listed) => (listed as { name?: unknown } | null)?.name === tool)) return null
  return c.json({
    error: 'unknown_tool',
    message: `${resolved.connection.descriptor.name} has no tool named "${tool}". List its tools, and use a name as it is listed, without the mcp__<server>__ prefix.`,
  }, 404)
}

async function callTool(c: Context): Promise<Response> {
  const agentSlug = await authorizeAgent(c)
  if (agentSlug instanceof Response) return agentSlug
  const text = await c.req.text()
  let args: unknown
  try {
    args = text.trim() ? parseExactJson(text) : {}
  } catch {
    args = null
  }
  if (!isJsonObject(args)) {
    return c.json({ error: 'invalid_body', message: 'Send the tool\'s arguments as one JSON object.' }, 400)
  }
  const tool = c.req.param('tool') ?? ''
  const unknown = await unknownTool(c, agentSlug, tool)
  if (unknown) return unknown
  const answer = await callMcp(c, agentSlug, 'tools/call', { name: tool, arguments: args })
  if (answer instanceof Response) return answer
  const { status, body } = toolResultToHttp(answer.result)
  return c.json(body, status)
}

// Without these a wrong method would fall through to the MCP proxy, which
// forwards the path to the server.
const onlyMethod = (method: string) => (c: Context) =>
  c.json({ error: 'method_not_allowed', message: `Use ${method} for this path.` }, 405, { Allow: method })

// The session form first: the other would read `s` as the MCP id.
for (const base of ['/:agentSlug/s/:sessionId', '/:agentSlug']) {
  mcpTools.get(base, listServers)
  mcpTools.get(`${base}/:mcpId/tools`, listTools)
  mcpTools.all(`${base}/:mcpId/tools`, onlyMethod('GET'))
  mcpTools.post(`${base}/:mcpId/tools/:tool`, callTool)
  mcpTools.all(`${base}/:mcpId/tools/:tool`, onlyMethod('POST'))
}

export default mcpTools
