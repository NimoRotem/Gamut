// @libsql-must-pass
import * as dnsPromises from 'node:dns/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import * as schema from '../db/schema'
import type { AppDatabase } from '../db/drivers/types'
import { createTestDatabase, type TestDatabase } from '../db/testing/create-test-database'

// A mock MCP server and authorization server, against a real database: what a
// connection was granted must survive a reconnect whose fresh probe advertises less.

let testDb: AppDatabase
let handle: TestDatabase
const provider = vi.hoisted(() => ({
  issuer: 'https://auth.example.com',
  resourceScopes: [] as string[],
  tokenScope: undefined as string | undefined,
}))

vi.mock('node:dns/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns/promises')>()
  return { ...actual, lookup: vi.fn() }
})
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))
vi.mock('../services/connection-sync-service', () => ({ resumeMcpReauthWaits: vi.fn(async () => {}) }))

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

vi.stubGlobal('fetch', vi.fn(async (input: string | URL): Promise<Response> => {
  const url = String(input)
  const issuer = provider.issuer
  switch (url) {
    case 'https://mcp.example.com/mcp':
      return new Response(null, {
        status: 401,
        headers: { 'WWW-Authenticate': 'Bearer resource_metadata="https://mcp.example.com/.well-known/res"' },
      })
    case 'https://mcp.example.com/.well-known/res':
      return json({ resource: 'https://mcp.example.com', authorization_servers: [issuer], scopes_supported: provider.resourceScopes })
    case `${issuer}/.well-known/oauth-authorization-server`:
      return json({
        issuer,
        code_challenge_methods_supported: ['S256'],
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`,
      })
    case `${issuer}/register`:
      return json({ client_id: 'dyn-client' }, 201)
    case `${issuer}/token`:
      return json({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600, ...(provider.tokenScope ? { scope: provider.tokenScope } : {}) })
    default:
      return new Response('not found', { status: 404 })
  }
}))

import { completeOAuthFlow, initiateNewServerOAuth, initiateOAuthFlow } from './oauth'
import { resolveAccountMcpConnection } from './account-connection'

const REDIRECT = ['http://localhost:47891/api/remote-mcps/oauth-callback']

async function finish(started: { authorizationUrl: string; state: string } | null): Promise<{ scope: string | null; mcpId: string }> {
  const scope = new URL(started!.authorizationUrl).searchParams.get('scope')
  const done = await completeOAuthFlow(started!.state, 'code', provider.issuer)
  expect(done.success).toBe(true)
  return { scope, mcpId: done.mcpId! }
}

/** Authorizes a new server advertising `scopes`, assigned to the agent. */
async function connect(scopes: string[]): Promise<string> {
  provider.resourceScopes = scopes
  const { mcpId } = await finish(await initiateNewServerOAuth('https://mcp.example.com/mcp', 'Files', REDIRECT, false))
  await testDb.insert(schema.agentRemoteMcps).values({ id: 'link-1', agentSlug: 'support-desk', remoteMcpId: mcpId, createdAt: new Date() })
  return mcpId
}

async function reconnectScope(mcpId: string, scopes: string[]): Promise<string | null> {
  provider.resourceScopes = scopes
  return (await finish(await initiateOAuthFlow(mcpId, 'https://mcp.example.com/mcp', REDIRECT))).scope
}

async function row(mcpId: string) {
  const [found] = await testDb.select().from(schema.remoteMcpServers).where(eq(schema.remoteMcpServers.id, mcpId))
  return found
}

beforeEach(async () => {
  handle = await createTestDatabase()
  testDb = handle.db
  ;(dnsPromises.lookup as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ address: '93.184.216.34', family: 4 })
  provider.issuer = 'https://auth.example.com'
  provider.tokenScope = undefined
})
afterEach(() => handle.close())

describe('scopes carried across a step-up reconnect (SUP-2028)', () => {
  it('records what was requested as granted when the token response names no scope', async () => {
    const mcpId = await connect(['read', 'export'])
    expect(await row(mcpId)).toMatchObject({
      oauthRequestedScope: 'read export', oauthGrantedScope: 'read export', oauthIssuer: 'https://auth.example.com',
    })
  })

  it('keeps previously granted scopes when a fresh probe advertises fewer', async () => {
    const mcpId = await connect(['read', 'export'])
    const connection = (await resolveAccountMcpConnection('support-desk', mcpId))!
    expect(await connection.requireScope('read')).toBe(false)
    expect(await connection.requireScope('write')).toBe(true)

    expect((await reconnectScope(mcpId, ['read']))?.split(' ').sort()).toEqual(['export', 'read', 'write'])
    expect(await connection.requireScope('write')).toBe(false)
    expect((await reconnectScope(mcpId, ['read']))?.split(' ').sort()).toEqual(['export', 'read', 'write'])
  })

  it('records the scope the token response names, and asks for what it left out', async () => {
    provider.tokenScope = 'read'
    const mcpId = await connect(['read', 'export'])
    expect(await row(mcpId)).toMatchObject({ oauthRequestedScope: 'read export', oauthGrantedScope: 'read' })
    const connection = (await resolveAccountMcpConnection('support-desk', mcpId))!
    expect(await connection.requireScope('export')).toBe(true)
  })

  it('does not carry another authorization server\'s grant into the reconnect', async () => {
    const mcpId = await connect(['read', 'export'])
    expect(await (await resolveAccountMcpConnection('support-desk', mcpId))!.requireScope('export write')).toBe(true)
    provider.issuer = 'https://login.example.org'
    expect((await reconnectScope(mcpId, ['read']))?.split(' ').sort()).toEqual(['read', 'write'])
  })
})
