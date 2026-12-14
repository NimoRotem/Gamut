// @libsql-must-pass
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import type { MiddlewareHandler } from 'hono'
import { eq } from 'drizzle-orm'
import * as schema from '@shared/lib/db/schema'
import type { AppDatabase } from '@shared/lib/db/drivers/types'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'

let testDb: AppDatabase
let handle: TestDatabase
const mocks = vi.hoisted(() => ({
  completeOAuthFlow: vi.fn(),
  revokeMcpTokens: vi.fn(async () => {}),
  safeFetch: vi.fn(),
  syncRemoteMcpAgents: vi.fn(async () => true),
  resumeMcpReauthWaits: vi.fn(async () => {}),
}))

vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))
vi.mock('../middleware/auth', () => {
  const passthrough: MiddlewareHandler = async (_c, next) => next()
  return { Authenticated: () => passthrough, UsersMcpServer: () => passthrough, IsAdmin: () => passthrough, Or: () => passthrough }
})
vi.mock('@shared/lib/mcp/oauth', () => ({
  McpOAuthSetupError: class McpOAuthSetupError extends Error {},
  initiateOAuthFlow: vi.fn(),
  initiateNewServerOAuth: vi.fn(),
  completeOAuthFlow: mocks.completeOAuthFlow,
  validateAndConsumeOAuthErrorResponse: vi.fn(),
  discoverOAuthMetadata: vi.fn(),
}))
vi.mock('@shared/lib/mcp/oauth-revocation', () => ({ revokeMcpTokens: mocks.revokeMcpTokens }))
vi.mock('@shared/lib/mcp/mcp-safe-fetch', () => ({ mcpSafeFetch: mocks.safeFetch }))
vi.mock('@shared/lib/services/connection-sync-service', () => ({
  findAgentsAssignedRemoteMcp: vi.fn(async () => ['support-desk']),
  syncAgentsAssignedRemoteMcp: vi.fn(async () => true),
  syncRemoteMcpAgents: mocks.syncRemoteMcpAgents,
  resumeMcpReauthWaits: mocks.resumeMcpReauthWaits,
}))

import remoteMcps from './remote-mcps'

const goodTools = [{ name: 'search', inputSchema: { type: 'object' } }]

/** A classic server whose first tools/list page has a cursor and whose second answers 503. */
function secondPageFails() {
  mocks.safeFetch.mockImplementation(async (_url: string, init: RequestInit) => {
    if (init.method === 'DELETE') return new Response(null, { status: 200 })
    const { method, params } = JSON.parse(String(init.body)) as { method: string; params?: { cursor?: string } }
    if (method === 'server/discover') return new Response('not found', { status: 404 })
    if (method === 'initialize') {
      return Response.json({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18' } }, { headers: { 'Mcp-Session-Id': 'sess-1' } })
    }
    if (method === 'notifications/initialized') return new Response(null, { status: 202 })
    if (params?.cursor === 'page-2') return new Response('unavailable', { status: 503 })
    return Response.json({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'fresh', inputSchema: { type: 'object' } }], nextCursor: 'page-2' } })
  })
}

async function callback(): Promise<string> {
  const app = new Hono().route('/api/remote-mcps', remoteMcps)
  const res = await app.request('http://localhost/api/remote-mcps/oauth-callback?code=abc&state=xyz')
  expect(res.status).toBe(200)
  return res.text()
}

beforeEach(async () => {
  handle = await createTestDatabase()
  testDb = handle.db
  vi.clearAllMocks()
  const now = new Date()
  await testDb.insert(schema.remoteMcpServers).values({
    id: 'mcp-1', name: 'Tracker', url: 'https://mcp.example.com', authType: 'oauth',
    accessToken: 'access-2', toolsJson: JSON.stringify(goodTools), status: 'active', createdAt: now, updatedAt: now,
  })
  await testDb.insert(schema.agentRemoteMcps).values({ id: 'link-1', agentSlug: 'support-desk', remoteMcpId: 'mcp-1', createdAt: now })
  await testDb.insert(schema.mcpToolPolicies).values({ id: 'policy-1', mcpId: 'mcp-1', toolName: '*', decision: 'block', createdAt: now, updatedAt: now })
})

afterEach(() => handle.close())

describe('OAuth callback when tool discovery fails on a later page', () => {
  it('keeps a reconnected server, its last good tools, its assignment and its policy', async () => {
    mocks.completeOAuthFlow.mockResolvedValue({ success: true, mcpId: 'mcp-1', created: false })
    secondPageFails()

    const html = await callback()

    expect(html).toContain('"success":false')
    expect(html).toContain('Tools list failed: 503')
    expect(html).toContain('refresh its tools to try again')
    const [server] = await testDb.select().from(schema.remoteMcpServers).where(eq(schema.remoteMcpServers.id, 'mcp-1'))
    expect(server.toolsJson).toBe(JSON.stringify(goodTools))
    expect(await testDb.select().from(schema.agentRemoteMcps)).toHaveLength(1)
    expect(await testDb.select().from(schema.mcpToolPolicies)).toMatchObject([{ toolName: '*', decision: 'block' }])
    expect(mocks.syncRemoteMcpAgents).not.toHaveBeenCalled()
    expect(mocks.resumeMcpReauthWaits).not.toHaveBeenCalled()
    expect(mocks.revokeMcpTokens).not.toHaveBeenCalled()
  })

  it('removes a server the sign-in just created and revokes its grant', async () => {
    mocks.completeOAuthFlow.mockResolvedValue({ success: true, mcpId: 'mcp-1', created: true })
    secondPageFails()

    const html = await callback()

    expect(html).toContain('Connected but failed to discover tools: Tools list failed: 503')
    expect(await testDb.select().from(schema.remoteMcpServers)).toEqual([])
    expect(mocks.revokeMcpTokens).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'mcp-1', accessToken: 'access-2' }))
  })
})
