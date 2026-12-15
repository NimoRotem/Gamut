// @libsql-must-pass
import * as dnsPromises from 'node:dns/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import * as schema from '../db/schema'
import type { AppDatabase } from '../db/drivers/types'
import { createTestDatabase, type TestDatabase } from '../db/testing/create-test-database'

let testDb: AppDatabase
let handle: TestDatabase

vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))
vi.mock('node:dns/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns/promises')>()
  return { ...actual, lookup: vi.fn() }
})

const ISSUER = 'https://auth.example.com'
const LOOPBACK = 'http://localhost:47891/api/remote-mcps/oauth-callback'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

/** The authorization server's metadata and registration answer, set per test. */
let authServer: { metadata: Record<string, unknown>; register: () => Response }
const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit): Promise<Response> => {
  switch (String(input)) {
    case 'https://mcp.example.com/mcp':
      return new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Bearer resource_metadata="https://mcp.example.com/.well-known/res"' } })
    case 'https://mcp.example.com/.well-known/res':
      return json({ resource: 'https://mcp.example.com', authorization_servers: [ISSUER] })
    case `${ISSUER}/.well-known/oauth-authorization-server`:
      return json(authServer.metadata)
    case `${ISSUER}/register`:
      return authServer.register()
    case `${ISSUER}/token`: {
      const code = new URLSearchParams(String(init?.body)).get('code')
      return json({ access_token: `access-${code}`, refresh_token: `refresh-${code}`, expires_in: 3600 })
    }
    case `${ISSUER}/revoke`:
      return new Response(null, { status: 200 })
    default:
      return new Response('not found', { status: 404 })
  }
})
vi.stubGlobal('fetch', fetchMock)

import { completeOAuthFlow, initiateOAuthFlow } from './oauth'
import { replaceOAuthGrant } from './oauth-grant'

const OLD_GRANT = {
  authType: 'oauth' as const,
  accessToken: 'access-old', refreshToken: 'refresh-old',
  oauthTokenEndpoint: 'https://old-auth.example.com/token', oauthClientId: 'old-client', oauthClientSecret: 'old-secret',
  oauthResource: 'https://mcp.example.com', oauthTokenAuthMethod: 'client_secret_post' as const,
  oauthRevocationEndpoint: 'https://old-auth.example.com/revoke', oauthRevocationAuthMethod: 'client_secret_post' as const,
  oauthIssuer: 'https://old-auth.example.com',
}

async function server() {
  const [row] = await testDb.select().from(schema.remoteMcpServers).where(eq(schema.remoteMcpServers.id, 'mcp-1'))
  return row
}

async function setServer(values: Partial<typeof schema.remoteMcpServers.$inferInsert>) {
  await testDb.update(schema.remoteMcpServers).set(values).where(eq(schema.remoteMcpServers.id, 'mcp-1'))
}

async function reconnect(): Promise<string> {
  const started = await initiateOAuthFlow('mcp-1', 'https://mcp.example.com/mcp', [LOOPBACK])
  return started!.state
}

/** The token requests sent, with how the client authenticated on each. */
function tokenRequests() {
  return fetchMock.mock.calls
    .filter(([url]) => String(url) === `${ISSUER}/token`)
    .map(([, init]) => ({ body: new URLSearchParams(String(init?.body)), headers: new Headers(init?.headers) }))
}

function revoked(): string[] {
  return fetchMock.mock.calls
    .filter(([url]) => String(url) === `${ISSUER}/revoke`)
    .map(([, init]) => new URLSearchParams(String(init?.body)).get('token')!)
}

beforeEach(async () => {
  handle = await createTestDatabase()
  testDb = handle.db
  fetchMock.mockClear()
  ;(dnsPromises.lookup as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ address: '93.184.216.34', family: 4 })
  authServer = {
    metadata: {
      issuer: ISSUER,
      code_challenge_methods_supported: ['S256'],
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      registration_endpoint: `${ISSUER}/register`,
      revocation_endpoint: `${ISSUER}/revoke`,
    },
    register: () => json({ client_id: 'new-client', client_secret: 'new-secret' }, 201),
  }
  const now = new Date()
  await testDb.insert(schema.remoteMcpServers).values({
    id: 'mcp-1', name: 'Tracker', url: 'https://mcp.example.com/mcp', status: 'auth_required', createdAt: now, updatedAt: now, ...OLD_GRANT,
  })
})

afterEach(() => handle.close())

describe('reconnecting saves the whole grant together (SUP-2027)', () => {
  it('leaves the active grant untouched until the callback, then writes the new issuer\'s grant at once', async () => {
    const state = await reconnect()
    expect(await server()).toMatchObject(OLD_GRANT)

    expect(await completeOAuthFlow(state, 'code-1', ISSUER)).toMatchObject({ success: true, mcpId: 'mcp-1' })
    expect(await server()).toMatchObject({
      authType: 'oauth', status: 'active',
      accessToken: 'access-code-1', refreshToken: 'refresh-code-1',
      oauthTokenEndpoint: `${ISSUER}/token`, oauthClientId: 'new-client', oauthClientSecret: 'new-secret',
      oauthTokenAuthMethod: 'client_secret_basic',
      oauthRevocationEndpoint: `${ISSUER}/revoke`, oauthRevocationAuthMethod: 'client_secret_basic',
      oauthIssuer: ISSUER, oauthPendingFlowId: null,
    })
  })

  it('keeps the grant of the latest flow when an earlier one finishes last, and revokes the earlier one\'s tokens', async () => {
    const earlier = await reconnect()
    const later = await reconnect()

    expect(await completeOAuthFlow(later, 'code-later', ISSUER)).toMatchObject({ success: true })
    expect(await completeOAuthFlow(earlier, 'code-earlier', ISSUER)).toMatchObject({ success: false, error: expect.stringMatching(/newer sign-in/) })

    expect(await server()).toMatchObject({ accessToken: 'access-code-later', refreshToken: 'refresh-code-later' })
    await vi.waitFor(() => expect(revoked()).toEqual(['refresh-code-earlier', 'access-code-earlier']))
  })

  it('writes nothing for a server deleted while its sign-in was open', async () => {
    const state = await reconnect()
    await testDb.delete(schema.remoteMcpServers).where(eq(schema.remoteMcpServers.id, 'mcp-1'))

    expect(await completeOAuthFlow(state, 'code-1', ISSUER)).toMatchObject({ success: false })
    expect(await testDb.select().from(schema.remoteMcpServers)).toEqual([])
    await vi.waitFor(() => expect(revoked()).toEqual(['refresh-code-1', 'access-code-1']))
  })
})

describe('a stored client keeps its method on reconnect (SUP-2027)', () => {
  beforeEach(() => {
    authServer.metadata.token_endpoint_auth_methods_supported = ['client_secret_basic', 'client_secret_post']
  })

  async function reconnectWithStoredClient() {
    const state = await reconnect()
    expect(await completeOAuthFlow(state, 'code-1', ISSUER)).toMatchObject({ success: true })
    const [request] = tokenRequests()
    return { secretInBody: request.body.get('client_secret'), basic: request.headers.get('Authorization'), saved: await server() }
  }

  it.each([
    ['the server offers no registration', () => { delete authServer.metadata.registration_endpoint }],
    ['registration fails', () => { authServer.register = () => json({ error: 'temporarily_unavailable' }, 503) }],
  ])('keeps a saved POST registration when %s', async (_name, arrange) => {
    arrange()
    await setServer({ oauthIssuer: ISSUER })

    const { secretInBody, basic, saved } = await reconnectWithStoredClient()
    expect(secretInBody).toBe('old-secret')
    expect(basic).toBeNull()
    expect(saved).toMatchObject({ oauthClientId: 'old-client', oauthTokenAuthMethod: 'client_secret_post' })
  })

  it('keeps sending the secret in the body for a client saved before methods were recorded', async () => {
    delete authServer.metadata.registration_endpoint
    await setServer({ oauthIssuer: null, oauthTokenEndpoint: `${ISSUER}/token`, oauthTokenAuthMethod: null })

    expect((await reconnectWithStoredClient()).secretInBody).toBe('old-secret')
  })

  it('rejects a client saved for another issuer before sending its secret', async () => {
    delete authServer.metadata.registration_endpoint
    await expect(reconnect()).rejects.toThrow('different authorization server')
    expect(tokenRequests()).toHaveLength(0)
  })
})

describe('replaceOAuthGrant (SUP-2027)', () => {
  const MANUAL = { authType: 'bearer' as const, accessToken: 'manual-token' }

  beforeEach(async () => {
    await setServer({ status: 'active', oauthRevocationEndpoint: `${ISSUER}/revoke`, oauthRevocationAuthMethod: 'none' })
  })

  it('clears the grant\'s tokens and endpoints, clears the client registration, and revokes only the OAuth pair', async () => {
    await replaceOAuthGrant('mcp-1', MANUAL, await server())

    expect(await server()).toMatchObject({
      ...MANUAL, refreshToken: null, tokenExpiresAt: null,
      oauthTokenEndpoint: null, oauthResource: null, oauthRevocationEndpoint: null, oauthRevocationAuthMethod: null,
      oauthClientId: null, oauthClientSecret: null, oauthTokenAuthMethod: null, oauthIssuer: null,
    })
    await vi.waitFor(() => expect(revoked()).toEqual(['refresh-old', 'access-old']))
  })

  it('keeps the client but invalidates a pending sign-in when a new token replaces the grant', async () => {
    const state = await reconnect()
    await replaceOAuthGrant('mcp-1', { accessToken: 'manual-token' }, await server())
    expect(await completeOAuthFlow(state, 'late-code', ISSUER)).toMatchObject({ success: false })
    expect(await server()).toMatchObject({
      accessToken: 'manual-token', refreshToken: null, tokenExpiresAt: null, oauthPendingFlowId: null,
      oauthClientId: 'old-client', oauthClientSecret: 'old-secret', oauthIssuer: OLD_GRANT.oauthIssuer,
    })
  })

  it('revokes the pair a refresh stored after the grant was read', async () => {
    const read = await server()
    await setServer({ accessToken: 'access-refreshed', refreshToken: 'refresh-refreshed' })

    await replaceOAuthGrant('mcp-1', MANUAL, read)

    expect(await server()).toMatchObject({ ...MANUAL, refreshToken: null })
    await vi.waitFor(() => expect(revoked()).toEqual(['refresh-refreshed', 'access-refreshed']))
  })

  it('never sends the manual token to the old provider when the server is deleted later', async () => {
    const { revokeMcpTokens } = await import('./oauth-revocation')
    await replaceOAuthGrant('mcp-1', MANUAL, await server())
    await vi.waitFor(() => expect(revoked()).toHaveLength(2))

    await revokeMcpTokens(await server())
    expect(revoked()).not.toContain('manual-token')
  })
})
