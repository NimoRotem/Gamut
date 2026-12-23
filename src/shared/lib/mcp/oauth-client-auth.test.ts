import { describe, it, expect, vi, beforeEach } from 'vitest'
import * as dnsPromises from 'node:dns/promises'

const mockInsertValues = vi.fn()
const mockSet = vi.fn()
const mockDbFrom = vi.fn()

vi.mock('node:dns/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns/promises')>()
  return { ...actual, lookup: vi.fn() }
})

vi.mock('@shared/lib/db', () => ({
  db: {
    select: () => ({ from: mockDbFrom }),
    insert: () => ({ values: mockInsertValues }),
    update: () => ({ set: mockSet }),
  },
}))

vi.mock('@shared/lib/db/schema', () => ({
  remoteMcpServers: { id: 'id', oauthClientId: 'oauth_client_id' },
}))

vi.mock('drizzle-orm', () => ({
  eq: (col: string, val: string) => ({ col, val }),
  and: (...conditions: unknown[]) => ({ and: conditions }),
}))

const mockFetch = vi.fn()
vi.stubGlobal('fetch', mockFetch)

const lookupMock = dnsPromises.lookup as unknown as ReturnType<typeof vi.fn>

import { applyTokenClientAuth, chooseClientAuthMethod } from './oauth-client-auth'
import { completeOAuthFlow, initiateNewServerOAuth } from './oauth'
import { revokeMcpTokens } from './oauth-revocation'

const basic = (id: string, secret: string) => `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`

describe('chooseClientAuthMethod', () => {
  it.each([
    ['prefers Basic when the server supports it', { clientId: 'c', clientSecret: 's' }, ['client_secret_post', 'client_secret_basic'], 'client_secret_basic'],
    ['uses the body when that is all the server supports', { clientId: 'c', clientSecret: 's' }, ['client_secret_post'], 'client_secret_post'],
    ['defaults a confidential client to Basic when neither the server nor the registration names a method (RFC 8414 §2)', { clientId: 'c', clientSecret: 's' }, undefined, 'client_secret_basic'],
    ['keeps a public client public when the server names no method', { clientId: 'c' }, undefined, 'none'],
    ['uses the registered body method when the server lists none', { clientId: 'c', clientSecret: 's', registeredMethod: 'client_secret_post' }, undefined, 'client_secret_post'],
    ['uses the registered method when the server lists none', { clientId: 'c', clientSecret: 's', registeredMethod: 'client_secret_basic' }, undefined, 'client_secret_basic'],
    ['sends no secret for a public client', { clientId: 'c' }, ['client_secret_basic', 'none'], 'none'],
    ['keeps the method the client registered with when the server supports it', { clientId: 'c', clientSecret: 's', registeredMethod: 'client_secret_post' }, ['client_secret_basic', 'client_secret_post'], 'client_secret_post'],
    ['falls back from methods Gamut does not implement', { clientId: 'c', clientSecret: 's', registeredMethod: 'private_key_jwt' }, ['private_key_jwt'], 'client_secret_post'],
  ] as const)('%s', (_name, client, supported, expected) => {
    expect(chooseClientAuthMethod(client, supported ? [...supported] : undefined)).toBe(expected)
  })
})

describe('applyTokenClientAuth', () => {
  it('sends Basic credentials, form-encoded first, and no client_id or secret in the body', () => {
    const headers = new Headers()
    const body = new URLSearchParams()
    applyTokenClientAuth('client_secret_basic', { clientId: 'my client', clientSecret: 'p@ss:word' }, headers, body)
    expect(headers.get('Authorization')).toBe(basic('my+client', 'p%40ss%3Aword'))
    expect(body.has('client_id')).toBe(false)
    expect(body.has('client_secret')).toBe(false)
  })

  it('puts the secret in the body for client_secret_post', () => {
    const headers = new Headers()
    const body = new URLSearchParams()
    applyTokenClientAuth('client_secret_post', { clientId: 'c', clientSecret: 's' }, headers, body)
    expect(headers.has('Authorization')).toBe(false)
    expect(Object.fromEntries(body)).toEqual({ client_id: 'c', client_secret: 's' })
  })

  it('sends only the client_id for a public client', () => {
    const body = new URLSearchParams()
    applyTokenClientAuth('none', { clientId: 'c', clientSecret: 's' }, new Headers(), body)
    expect(Object.fromEntries(body)).toEqual({ client_id: 'c' })
  })

  it('keeps the old behaviour for connections saved without a method', () => {
    const body = new URLSearchParams()
    applyTokenClientAuth(null, { clientId: 'c', clientSecret: 's' }, new Headers(), body)
    expect(Object.fromEntries(body)).toEqual({ client_id: 'c', client_secret: 's' })
  })
})

describe('token exchange client authentication (SUP-2027)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    lookupMock.mockResolvedValue({ address: '93.184.216.34', family: 4 })
    mockInsertValues.mockResolvedValue(undefined)
  })

  async function startPreRegisteredClient(authServer: Record<string, unknown>) {
    mockFetch.mockResolvedValueOnce(new Response(null, {
      status: 401,
      headers: { 'WWW-Authenticate': 'Bearer resource_metadata="https://mcp.example.com/.well-known/res"' },
    }))
    mockFetch.mockResolvedValueOnce(Response.json({
      resource: 'https://mcp.example.com', authorization_servers: ['https://auth.example.com'],
    }))
    mockFetch.mockResolvedValueOnce(Response.json({
      authorization_endpoint: 'https://auth.example.com/authorize',
      issuer: 'https://auth.example.com',
      code_challenge_methods_supported: ['S256'],
      token_endpoint: 'https://auth.example.com/token',
      ...authServer,
    }))
    return initiateNewServerOAuth(
      'https://mcp.example.com/mcp', 'Test', ['http://localhost/callback'], false, undefined,
      undefined, 'static-client', 'static-secret',
    )
  }

  async function connectPreRegisteredClient(authServer: Record<string, unknown>) {
    const initiated = await startPreRegisteredClient(authServer)
    mockFetch.mockResolvedValueOnce(Response.json({ access_token: 'access-1', refresh_token: 'refresh-1' }))
    expect(await completeOAuthFlow(initiated!.state, 'code-1')).toMatchObject({ success: true })
    const [, init] = mockFetch.mock.calls.at(-1)!
    return { headers: new Headers(init.headers), body: init.body as URLSearchParams, saved: mockInsertValues.mock.calls[0][0] }
  }

  it('uses Basic auth when the server lists it, and records it with the revocation endpoint', async () => {
    const { headers, body, saved } = await connectPreRegisteredClient({
      token_endpoint_auth_methods_supported: ['client_secret_basic'],
      revocation_endpoint: 'https://auth.example.com/revoke',
    })
    expect(headers.get('Authorization')).toBe(basic('static-client', 'static-secret'))
    expect(body.has('client_secret')).toBe(false)
    expect(saved).toMatchObject({ oauthTokenAuthMethod: 'client_secret_basic', oauthRevocationEndpoint: 'https://auth.example.com/revoke' })
  })

  it('sends the secret in the body when the server only takes client_secret_post', async () => {
    const { headers, body, saved } = await connectPreRegisteredClient({ token_endpoint_auth_methods_supported: ['client_secret_post'] })
    expect(headers.has('Authorization')).toBe(false)
    expect(body.get('client_secret')).toBe('static-secret')
    expect(saved).toMatchObject({ oauthTokenAuthMethod: 'client_secret_post', oauthRevocationEndpoint: null })
  })

  it('uses Basic for a confidential client when the server lists no methods', async () => {
    const { headers, body, saved } = await connectPreRegisteredClient({})
    expect(headers.get('Authorization')).toBe(basic('static-client', 'static-secret'))
    expect(body.has('client_secret')).toBe(false)
    expect(saved).toMatchObject({ oauthTokenAuthMethod: 'client_secret_basic' })
  })

  it('chooses the revocation method from the revocation endpoint\'s own list', async () => {
    const { saved } = await connectPreRegisteredClient({
      token_endpoint_auth_methods_supported: ['client_secret_post'],
      revocation_endpoint: 'https://auth.example.com/revoke',
      revocation_endpoint_auth_methods_supported: ['client_secret_basic'],
    })
    expect(saved).toMatchObject({ oauthTokenAuthMethod: 'client_secret_post', oauthRevocationAuthMethod: 'client_secret_basic' })
  })

  it('defaults the revocation method to Basic when the revocation endpoint lists none', async () => {
    const { saved } = await connectPreRegisteredClient({
      token_endpoint_auth_methods_supported: ['client_secret_post'],
      revocation_endpoint: 'https://auth.example.com/revoke',
    })
    expect(saved).toMatchObject({ oauthRevocationAuthMethod: 'client_secret_basic' })
  })

  it('rejects a remote HTTP revocation endpoint before starting a flow', async () => {
    expect(await startPreRegisteredClient({ revocation_endpoint: 'http://auth.example.com/revoke' })).toBeNull()
    expect(mockInsertValues).not.toHaveBeenCalled()
  })

  it.each([
    ['localhost', 'https://localhost/revoke'],
    ['a private address', 'https://10.0.0.5/revoke'],
  ])('does not keep a revocation endpoint on %s', async (_name, endpoint) => {
    const { saved } = await connectPreRegisteredClient({ revocation_endpoint: endpoint })
    expect(saved).toMatchObject({ oauthRevocationEndpoint: null, oauthRevocationAuthMethod: null })
  })
})

describe('revokeMcpTokens (SUP-2027)', () => {
  const row = {
    id: 'mcp-1', authType: 'oauth' as const, accessToken: 'access-1', refreshToken: 'refresh-1',
    oauthRevocationEndpoint: 'https://auth.example.com/revoke', oauthRevocationAuthMethod: 'none' as const,
    oauthClientId: 'c', oauthClientSecret: null,
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.unstubAllEnvs()
    lookupMock.mockResolvedValue({ address: '93.184.216.34', family: 4 })
  })

  it('revokes the refresh token, then the access token', async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 200 }))
    await revokeMcpTokens(row)
    const sent = mockFetch.mock.calls.map(([url, init]) => [url, Object.fromEntries(init.body as URLSearchParams)])
    expect(sent).toEqual([
      ['https://auth.example.com/revoke', { token: 'refresh-1', token_type_hint: 'refresh_token', client_id: 'c' }],
      ['https://auth.example.com/revoke', { token: 'access-1', token_type_hint: 'access_token', client_id: 'c' }],
    ])
  })

  it('authenticates with the revocation method, not the token endpoint\'s', async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 200 }))
    await revokeMcpTokens({ ...row, oauthClientSecret: 's', oauthRevocationAuthMethod: 'client_secret_basic' })
    const [, init] = mockFetch.mock.calls[0]
    expect(new Headers(init.headers).get('Authorization')).toBe(basic('c', 's'))
    expect((init.body as URLSearchParams).has('client_secret')).toBe(false)
  })

  it('does nothing without a revocation endpoint', async () => {
    await revokeMcpTokens({ ...row, oauthRevocationEndpoint: null })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it.each(['bearer', 'none'] as const)('never sends a %s connection\'s token', async (authType) => {
    await revokeMcpTokens({ ...row, authType })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it.each([
    ['an http endpoint', 'http://auth.example.com/revoke'],
    ['a localhost endpoint', 'https://localhost/revoke'],
  ])('sends nothing to %s', async (_name, endpoint) => {
    await revokeMcpTokens({ ...row, oauthRevocationEndpoint: endpoint })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('sends nothing to a host that resolves to loopback, even where the desktop allows local MCP servers', async () => {
    vi.stubEnv('E2E_MOCK', 'true')
    lookupMock.mockResolvedValue({ address: '127.0.0.1', family: 4 })
    await revokeMcpTokens(row)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('does not follow a redirect with the token', async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 307, headers: { Location: 'https://elsewhere.example.com/revoke' } }))
    await revokeMcpTokens(row)
    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual(['https://auth.example.com/revoke', 'https://auth.example.com/revoke'])
  })

  it('never throws when the server refuses or cannot be reached', async () => {
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 400 })).mockRejectedValueOnce(new TypeError('fetch failed'))
    await expect(revokeMcpTokens(row)).resolves.toBeUndefined()
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })
})
