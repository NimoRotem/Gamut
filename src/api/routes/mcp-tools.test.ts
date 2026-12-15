// @libsql-must-pass
/**
 * The plain HTTP tool routes end to end: the real MCP proxy, policies, reviews
 * and log on a migrated database, against a real MCP server (the SDK's) that
 * keeps sessions. Only the network between the proxy and that server is
 * replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { z } from 'zod'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { seedAgents } from '@shared/lib/db/testing/seed-agents'
import { agentRemoteMcps, mcpAuditLog, mcpToolPolicies, remoteMcpServers } from '@shared/lib/db/schema'

let handle: TestDatabase
let upstream: (request: Request) => Promise<Response>

vi.mock('@shared/lib/db', () => ({ get db() { return handle.db } }))
vi.mock('@shared/lib/proxy/token-store', () => ({
  validateProxyToken: async (token: string) => (token.startsWith('token-') ? token.slice(6) : null),
}))
vi.mock('@shared/lib/services/user-settings-service', () => ({
  getUserSettings: async () => ({ defaultApiPolicy: 'review', defaultMcpPolicy: 'review' }),
}))
vi.mock('@shared/lib/mcp/mcp-safe-fetch', () => ({
  mcpSafeFetch: (url: string, init?: RequestInit) => upstream(new Request(url, init)),
}))

import mcpProxy from './mcp-proxy'
import mcpTools from './mcp-tools'
import { agentRegistry } from '@shared/lib/agent-actor/registry'
import { userInputRequestManager } from '@shared/lib/agent-actor/testing/routers/request-manager'
import { invalidateRuleCache } from '@shared/lib/proxy/rules/store'

/** An MCP server that keeps sessions, with a count of what reached it. */
function sessionServer(unknownSessionStatus = 404) {
  const transports = new Map<string, WebStandardStreamableHTTPServerTransport>()
  const seen = { initialize: 0, authorization: new Set<string | null>(), ran: [] as string[] }

  function build(): McpServer {
    const server = new McpServer({ name: 'tracker', version: '1.0.0' })
    const tool = (name: string, run: (args: { id?: string }) => unknown) =>
      server.registerTool(name, { description: `${name} tool`, inputSchema: { id: z.string().optional() } }, async (args) => {
        seen.ran.push(name)
        return run(args) as { content: [] }
      })
    const text = (value: string) => ({ type: 'text', text: value })
    server.registerTool('get_issue', {
      description: 'Get an issue',
      inputSchema: { id: z.string() },
      outputSchema: { id: z.string(), title: z.string() },
    }, async ({ id }) => {
      seen.ran.push('get_issue')
      // Later calls answer sooner, so answers on the shared session arrive out of order.
      await new Promise((resolve) => setTimeout(resolve, 20 - Math.min(20, Number(id) || 0)))
      return { content: [{ type: 'text', text: 'see structured' }], structuredContent: { id, title: `Issue ${id}` } }
    })
    tool('json_text', () => ({ content: [text('{"items":[1,2]}')] }))
    tool('echo_args', () => ({ content: [text('{"id":1234567890123456789}')], structuredContent: undefined }))
    tool('number_text', () => ({ content: [text('12')] }))
    tool('several_blocks', () => ({ content: [text('a'), text('b')] }))
    tool('fails', () => ({ content: [text('No such project')], isError: true }))
    tool('delete_issue', () => ({ content: [text('deleted')] }))
    return server
  }

  return {
    seen,
    /** What a restart does: every session is gone. */
    forgetSessions: () => transports.clear(),
    async handle(request: Request): Promise<Response> {
      seen.authorization.add(request.headers.get('authorization'))
      const sessionId = request.headers.get('mcp-session-id')
      const known = sessionId ? transports.get(sessionId) : undefined
      if (known) return known.handleRequest(request)
      const body = await request.clone().json() as { method?: string }
      if (sessionId || body.method !== 'initialize') {
        return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'No valid session' } }, { status: unknownSessionStatus })
      }
      seen.initialize++
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: (id) => { transports.set(id, transport) },
      })
      await build().connect(transport)
      return transport.handleRequest(request)
    },
  }
}

const app = new Hono()
app.route('/api/mcp-proxy', mcpTools)
app.route('/api/mcp-proxy', mcpProxy)

const request = (path: string, init: RequestInit = {}, agent = 'agent-a') =>
  app.request(`/api/mcp-proxy/${path}`, { ...init, headers: { Authorization: `Bearer token-${agent}` } })
const call = (tool: string, args?: unknown, base = 'agent-a') =>
  request(`${base}/tracker/tools/${tool}`, { method: 'POST', body: args === undefined ? undefined : JSON.stringify(args) })

async function setPolicy(toolName: string, decision: 'allow' | 'review' | 'block') {
  const now = new Date()
  await handle.db.insert(mcpToolPolicies).values({ id: `policy-${toolName}`, mcpId: 'tracker', toolName, decision, createdAt: now, updatedAt: now })
}

const pendingReviews = () => userInputRequestManager.getAgentScopedRequests('agent-a')

let server: ReturnType<typeof sessionServer>

beforeEach(async () => {
  handle = await createTestDatabase()
  await seedAgents(handle.db, 'agent-a', 'agent-b')
  invalidateRuleCache()
  userInputRequestManager.reset()
  const now = new Date()
  await handle.db.insert(remoteMcpServers).values({
    id: 'tracker', name: 'Tracker', url: 'https://tracker.example.com/mcp', authType: 'bearer', accessToken: 'upstream-secret',
    toolsJson: JSON.stringify([{ name: 'get_issue' }, { name: 'delete_issue' }]), status: 'active', createdAt: now, updatedAt: now,
  })
  await handle.db.insert(agentRemoteMcps).values({ id: 'link', agentSlug: 'agent-a', remoteMcpId: 'tracker', createdAt: now })
  server = sessionServer()
  upstream = (req) => server.handle(req)
})

afterEach(async () => {
  userInputRequestManager.reset()
  // The sessions are the agent's; the next test's server knows none of them.
  for (const slug of ['agent-a', 'agent-b']) await agentRegistry.evict(slug)
  await handle.close()
})

describe('finding a tool', () => {
  it('lists the servers of the agent the token is for, without credentials', async () => {
    const res = await request('agent-a')
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(JSON.parse(text)).toEqual({ servers: [{ id: 'tracker', name: 'Tracker', status: 'active', tools: ['get_issue', 'delete_issue'] }] })
    expect(text).not.toContain('upstream-secret')
    expect(await (await request('agent-b', {}, 'agent-b')).json()).toEqual({ servers: [] })
  })

  it('lists the live tools with input and output schemas, whatever the policy', async () => {
    const { tools } = await (await request('agent-a/tracker/tools')).json() as { tools: Array<Record<string, unknown>> }
    expect(tools).toHaveLength(7)
    expect(tools.find((tool) => tool.name === 'get_issue')).toMatchObject({
      inputSchema: { properties: { id: { type: 'string' } }, required: ['id'] },
      outputSchema: { properties: { title: { type: 'string' } } },
    })
    expect(pendingReviews()).toHaveLength(0)
  })

  it('follows the pages of a long tool list', async () => {
    upstream = async (req) => {
      const body = await req.json() as { id?: string; method: string; params?: { cursor?: string } }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
      const result = body.method === 'initialize' ? { protocolVersion: '2025-06-18' }
        : body.params?.cursor ? { tools: [{ name: 'second' }] } : { tools: [{ name: 'first' }], nextCursor: 'page-2' }
      return Response.json({ jsonrpc: '2.0', id: body.id, result })
    }
    expect(await (await request('agent-a/tracker/tools')).json()).toEqual({ tools: [{ name: 'first' }, { name: 'second' }] })
  })

  it.each([
    ['no token', 'agent-a', undefined, 401],
    ['an unknown token', 'agent-a', 'Bearer nope', 401],
    ["another agent's token", 'agent-a', 'Bearer token-agent-b', 403],
    ['a server of another agent', 'agent-b', 'Bearer token-agent-b', 404],
  ])('refuses %s', async (_case, agent, authorization, status) => {
    const res = await app.request(`/api/mcp-proxy/${agent}/tracker/tools/get_issue`, {
      method: 'POST', headers: authorization ? { Authorization: authorization } : {}, body: '{"id":"1"}',
    })
    expect(res.status).toBe(status)
    expect(await res.json()).toHaveProperty('error')
    expect(server.seen.initialize).toBe(0)
  })
})

describe('calling a tool', () => {
  beforeEach(() => setPolicy('*', 'allow'))

  it.each([
    ['get_issue', { id: '7' }, { id: '7', title: 'Issue 7' }],
    ['json_text', undefined, { items: [1, 2] }],
    ['number_text', {}, '12'],
    ['several_blocks', {}, null],
  ])('%s answers with its value as data', async (tool, args, data) => {
    const res = await call(tool, args)
    expect(res.status).toBe(200)
    const body = await res.json() as { data: unknown; content: unknown[] }
    expect(body.data).toEqual(data)
    expect(body.content).toHaveLength(tool === 'several_blocks' ? 2 : 1)
    // The host signs in; the agent's own token never leaves it.
    expect([...server.seen.authorization]).toEqual(['Bearer upstream-secret'])
  })

  it('reports a failed tool as an HTTP error', async () => {
    const res = await call('fails')
    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ error: 'tool_error', message: 'No such project' })
  })

  it('passes integers too large for a JavaScript number through unrounded, both ways', async () => {
    const bodies: string[] = []
    upstream = async (req) => {
      bodies.push(await req.clone().text())
      return server.handle(req)
    }
    const res = await request('agent-a/tracker/tools/echo_args', { method: 'POST', body: '{"cursor": 9007199254740993}' })
    expect(bodies.at(-1)).toContain('"arguments":{"cursor":9007199254740993}')
    expect(await res.text()).toContain('"data":{"id":1234567890123456789}')
  })

  it.each(['[1]', '"text"', 'null', '12345678901234567890', '{broken'])('refuses a body that is not one JSON object: %s', async (body) => {
    const res = await request('agent-a/tracker/tools/json_text', { method: 'POST', body })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: 'invalid_body' })
    expect(server.seen.ran).toEqual([])
  })

  it('answers a wrong method itself instead of forwarding the path', async () => {
    const res = await request('agent-a/tracker/tools/json_text')
    expect(res.status).toBe(405)
    expect(res.headers.get('allow')).toBe('POST')
    expect((await request('agent-a/tracker/tools', { method: 'POST' })).headers.get('allow')).toBe('GET')
    expect(server.seen.authorization.size).toBe(0)
  })

  it('opens one upstream session for many calls at once, each with its own answer', async () => {
    const ids = Array.from({ length: 20 }, (_, i) => String(i))
    const bodies = await Promise.all(ids.map(async (id) => (await call('get_issue', { id })).json() as Promise<{ data: { id: string } }>))
    expect(bodies.map((body) => body.data.id)).toEqual(ids)
    expect(server.seen.initialize).toBe(1)
  })

  it.each([404, 400])('opens a new session when the server answers %i for one it forgot, and runs the tool once', async (status) => {
    server = sessionServer(status)
    expect((await call('json_text')).status).toBe(200)
    server.forgetSessions()
    server.seen.ran.length = 0
    expect((await call('json_text')).status).toBe(200)
    expect(server.seen.ran).toEqual(['json_text'])
    expect(server.seen.initialize).toBe(2)
  })

  it("keeps a server error's status and Retry-After, in the routes' own shape", async () => {
    expect((await call('json_text')).status).toBe(200)
    upstream = async () => new Response('slow down', { status: 429, headers: { 'Retry-After': '7' } })
    const res = await call('json_text')
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('7')
    expect(await res.json()).toEqual({ error: 'mcp_error', message: 'slow down' })
  })
})

describe('policy', () => {
  it("names the session in the path as the caller, so the card shows there; a dashboard's call has none", async () => {
    const reviews = agentRegistry.get('agent-a').inputs.reviews
    const raised = vi.spyOn(reviews, 'request')
    for (const [base, callerSessionId] of [['agent-a/s/session-1', 'session-1'], ['agent-a', undefined]] as const) {
      const pending = call('delete_issue', {}, base)
      await vi.waitFor(() => expect(pendingReviews()).toHaveLength(1))
      expect(raised).toHaveBeenLastCalledWith(expect.objectContaining({ callerSessionId }), expect.anything())
      await reviews.submit(pendingReviews()[0].id, 'deny')
      expect((await pending).status).toBe(403)
    }
  })

  it('answers a misspelled tool name at once, with no review', async () => {
    const res = await call('mcp__tracker__get_issue')
    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({ error: 'unknown_tool', message: expect.stringContaining('Tracker has no tool named "mcp__tracker__get_issue"') })
    expect(pendingReviews()).toHaveLength(0)
  })

  it('reviews a tool the server gained since its list was stored', async () => {
    const pending = call('json_text')
    await vi.waitFor(() => expect(pendingReviews()).toHaveLength(1))
    await agentRegistry.get('agent-a').inputs.reviews.submit(pendingReviews()[0].id, 'allow')
    expect((await pending).status).toBe(200)
  })

  it('refuses a blocked tool before anything reaches the server', async () => {
    await setPolicy('*', 'allow')
    await setPolicy('delete_issue', 'block')
    const res = await call('delete_issue')
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ error: 'blocked_by_policy', tool: 'delete_issue' })
    expect(server.seen.initialize).toBe(0)
  })

  it.each([
    ['allow', 200, ['delete_issue']],
    ['deny', 403, []],
  ] as const)('holds a call that needs review until the user answers: %s', async (decision, status, ran) => {
    const pending = call('delete_issue', { id: '1' })
    await vi.waitFor(() => expect(pendingReviews()).toHaveLength(1))
    expect(server.seen.initialize).toBe(0)
    const [review] = pendingReviews()
    expect(review.payload).toMatchObject({ targetPath: 'tools/call: delete_issue' })
    await agentRegistry.get('agent-a').inputs.reviews.submit(review.id, decision)
    expect((await pending).status).toBe(status)
    expect(server.seen.ran).toEqual(ran)
  })
})

it('logs what made each call', async () => {
  await setPolicy('*', 'allow')
  await call('json_text')
  await call('json_text', {}, 'agent-a/s/session-1')
  const rpc = (headers: Record<string, string>) => app.request('/api/mcp-proxy/agent-a/tracker', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-agent-a', 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'json_text' } }),
  })
  await rpc({ 'x-superagent-session-id': 'session-1' })
  await rpc({})
  // Without the lookups of a tool the stored list does not have.
  const rows = (await handle.db.select().from(mcpAuditLog)).filter((row) => row.matchedTool)
  expect(rows.map((row) => [row.matchedTool, row.calledFrom])).toEqual([
    ['json_text', 'artifact'], ['json_text', 'script'], ['json_text', 'tool'], ['json_text', null],
  ])
})
