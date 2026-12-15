// @libsql-must-pass
import * as dnsPromises from 'node:dns/promises'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { perTestDatabase } from '@shared/lib/db/testing/per-test-database'
import { remoteMcpServers } from '@shared/lib/db/schema'

const database = perTestDatabase()
vi.mock('@shared/lib/db', () => ({ get db() { return database.db } }))
vi.mock('node:dns/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns/promises')>()
  return { ...actual, lookup: vi.fn() }
})

import { completeOAuthFlow, initiateOAuthFlow, McpOAuthSetupError, validateAndConsumeOAuthErrorResponse } from './oauth'

const MCP_URL = 'https://mcp.example.com/mcp'
const A = 'https://a.example.com'
const B = 'https://b.example.com'
const LOOPBACK = 'http://localhost:47891/api/remote-mcps/oauth-callback'

/** A connection authorized through issuer A. */
const boundToA = {
  id: 'mcp-1',
  name: 'Probe',
  url: MCP_URL,
  authType: 'oauth' as const,
  accessToken: 'a-access',
  refreshToken: 'a-refresh',
  oauthTokenEndpoint: `${A}/token`,
  oauthClientId: 'a-client',
  oauthClientSecret: 'a-secret',
  oauthResource: MCP_URL,
  oauthRevocationEndpoint: `${A}/revoke`,
  oauthTokenAuthMethod: 'client_secret_post' as const,
  oauthIssuer: A,
  status: 'auth_required' as const,
  createdAt: new Date(1_000),
  updatedAt: new Date(1_000),
}

function metadata(issuer: string, extra: Record<string, unknown> = {}) {
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    revocation_endpoint: `${issuer}/revoke`,
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
    ...extra,
  }
}

const token = vi.fn<(issuer: string, body: URLSearchParams) => Response>()

/** The MCP server lists A then B; `servers` says what each answers. */
function serve(servers: { a?: Record<string, unknown> | 'down'; b?: Record<string, unknown> | 'down'; bRegistration?: number }) {
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    if (url === MCP_URL) {
      return new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Bearer resource_metadata="https://mcp.example.com/.well-known/res"' } })
    }
    if (url === 'https://mcp.example.com/.well-known/res') return Response.json({ resource: MCP_URL, authorization_servers: [A, B] })
    for (const [issuer, answer] of [[A, servers.a], [B, servers.b]] as const) {
      if (url === `${issuer}/.well-known/oauth-authorization-server`) {
        return answer && answer !== 'down' ? Response.json(answer) : new Response(null, { status: 503 })
      }
      if (url === `${issuer}/token`) return token(issuer, new URLSearchParams(String(init?.body)))
    }
    if (url === `${B}/register`) {
      return servers.bRegistration === 201 ? Response.json({ client_id: 'b-client' }, { status: 201 }) : new Response('no', { status: servers.bRegistration ?? 403 })
    }
    return new Response(null, { status: 404 })
  }))
}

async function row() {
  const [found] = await database.db.select().from(remoteMcpServers).where(eq(remoteMcpServers.id, 'mcp-1')).limit(1)
  return found
}

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  ;(dnsPromises.lookup as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ address: '93.184.216.34', family: 4 })
  token.mockReset().mockImplementation((issuer) => Response.json({ access_token: `${issuer}-access`, refresh_token: `${issuer}-refresh`, expires_in: 3600 }))
  await database.db.insert(remoteMcpServers).values(boundToA)
})

describe('issuer binding on failover (SUP-2030)', () => {
  it('never offers A\'s client to B when A is down and B cannot register clients', async () => {
    serve({ a: 'down', b: metadata(B) })

    await expect(initiateOAuthFlow('mcp-1', MCP_URL, [LOOPBACK])).rejects.toThrow(McpOAuthSetupError)

    expect(await row()).toEqual(expect.objectContaining(boundToA))
  })

  it('does not fall back to A\'s client when registration at B fails', async () => {
    serve({ a: 'down', b: metadata(B, { registration_endpoint: `${B}/register` }), bRegistration: 500 })

    await expect(initiateOAuthFlow('mcp-1', MCP_URL, [LOOPBACK])).rejects.toThrow(McpOAuthSetupError)

    expect(await row()).toEqual(expect.objectContaining(boundToA))
  })

  it('leaves credentials untouched until consent and after a cancelled reconnect', async () => {
    serve({ a: 'down', b: metadata(B, { registration_endpoint: `${B}/register` }), bRegistration: 201 })

    const started = await initiateOAuthFlow('mcp-1', MCP_URL, [LOOPBACK])
    const authUrl = new URL(started!.authorizationUrl)
    expect(authUrl.origin).toBe(B)
    expect(authUrl.searchParams.get('client_id')).toBe('b-client')
    expect(await row()).toEqual(expect.objectContaining(boundToA))

    // The user cancels at B: an access_denied error response ends the flow.
    expect((await validateAndConsumeOAuthErrorResponse(started!.state, B)).valid).toBe(true)
    expect(await completeOAuthFlow(started!.state, 'late-code', B)).toMatchObject({ success: false })
    expect(token).not.toHaveBeenCalled()
    expect(await row()).toEqual(expect.objectContaining(boundToA))
  })

  it('writes B\'s whole grant on success, with nothing left from A', async () => {
    serve({ a: 'down', b: metadata(B, { registration_endpoint: `${B}/register` }), bRegistration: 201 })
    const started = await initiateOAuthFlow('mcp-1', MCP_URL, [LOOPBACK])

    expect(await completeOAuthFlow(started!.state, 'code', B)).toMatchObject({ success: true, mcpId: 'mcp-1' })

    expect(token).toHaveBeenCalledOnce()
    expect(token.mock.calls[0][0]).toBe(B)
    expect(await row()).toMatchObject({
      oauthIssuer: B,
      oauthTokenEndpoint: `${B}/token`,
      oauthRevocationEndpoint: `${B}/revoke`,
      oauthClientId: 'b-client',
      oauthClientSecret: null,
      oauthTokenAuthMethod: 'none',
      accessToken: `${B}-access`,
      refreshToken: `${B}-refresh`,
      status: 'active',
    })
  })

  it('reuses the stored client with its own issuer when registration fails there', async () => {
    serve({ a: metadata(A, { registration_endpoint: `${A}/register` }), b: metadata(B) })

    const started = await initiateOAuthFlow('mcp-1', MCP_URL, [LOOPBACK])

    const authUrl = new URL(started!.authorizationUrl)
    expect(authUrl.origin).toBe(A)
    expect(authUrl.searchParams.get('client_id')).toBe('a-client')
  })

  it('drops a stale grant when the connection was re-bound while the user was signing in', async () => {
    serve({ a: 'down', b: metadata(B, { registration_endpoint: `${B}/register` }), bRegistration: 201 })
    const stale = await initiateOAuthFlow('mcp-1', MCP_URL, [LOOPBACK])
    // Change the binding without starting another flow, isolating the issuer/client guard.
    await database.db.update(remoteMcpServers).set({ oauthIssuer: B, oauthClientId: 'b-client-2', accessToken: `${B}-access` })
      .where(eq(remoteMcpServers.id, 'mcp-1'))

    const result = await completeOAuthFlow(stale!.state, 'code-stale', B)

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('changed while you were signing in') })
    expect(await row()).toMatchObject({ oauthClientId: 'b-client-2', accessToken: `${B}-access` })
  })

  it('reports failure, not success, when the connection was deleted during sign-in', async () => {
    serve({ a: metadata(A), b: metadata(B) })
    const started = await initiateOAuthFlow('mcp-1', MCP_URL, [LOOPBACK])
    await database.db.delete(remoteMcpServers).where(eq(remoteMcpServers.id, 'mcp-1'))

    expect(await completeOAuthFlow(started!.state, 'code', A)).toMatchObject({ success: false })
    expect(await row()).toBeUndefined()
  })
})
