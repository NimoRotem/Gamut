import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as dnsPromises from 'node:dns/promises'

vi.mock('node:dns/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns/promises')>()
  return { ...actual, lookup: vi.fn() }
})

vi.mock('@shared/lib/db', () => ({ db: {} }))

const mockFetch = vi.fn()
vi.stubGlobal('fetch', mockFetch)

const lookupMock = dnsPromises.lookup as unknown as ReturnType<typeof vi.fn>

import { checkAuthServerMetadata, checkProtectedResourceMetadata, discoverOAuthMetadata } from './oauth'

const MCP_URL = 'https://mcp.example.com/mcp'
const PRM_URL = 'https://mcp.example.com/.well-known/res'
const A = 'https://a.example.com'
const B = 'https://b.example.com'

const goodMetadata = (issuer: string) => ({
  issuer,
  authorization_endpoint: `${issuer}/authorize`,
  token_endpoint: `${issuer}/token`,
  code_challenge_methods_supported: ['S256'],
})

/** Probe 401 pointing at the PRM (or at `prmUrl`), then answer by URL. */
function serve(prm: unknown, byUrl: Record<string, unknown>, prmUrl = PRM_URL) {
  mockFetch.mockImplementation(async (input: string | URL) => {
    const url = String(input)
    if (url === MCP_URL) {
      return new Response(null, { status: 401, headers: { 'WWW-Authenticate': `Bearer resource_metadata="${prmUrl}"` } })
    }
    if (url === prmUrl) return Response.json(prm)
    if (url in byUrl) return Response.json(byUrl[url])
    return new Response(null, { status: 404 })
  })
}

const asWellKnown = (issuer: string) => `${issuer}/.well-known/oauth-authorization-server`
const fetched = () => mockFetch.mock.calls.map(([url]) => String(url))
let warn: ReturnType<typeof vi.spyOn>
let error: ReturnType<typeof vi.spyOn>
const logged = () => [...warn.mock.calls, ...error.mock.calls].map((args) => args.map(String).join(' '))

beforeEach(() => {
  vi.clearAllMocks()
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  error = vi.spyOn(console, 'error').mockImplementation(() => {})
  lookupMock.mockImplementation(async (host: string) => (
    host === 'internal.example.com' ? { address: '10.0.0.5', family: 4 } : { address: '93.184.216.34', family: 4 }
  ))
})
afterEach(() => vi.restoreAllMocks())

describe('authorization server failover (SUP-2030)', () => {
  it.each([
    ['has no metadata', undefined, 'auth_server_metadata_unavailable'],
    ['names another issuer', { ...goodMetadata(A), issuer: 'https://elsewhere.example.com' }, 'issuer_mismatch'],
    ['names no issuer', { ...goodMetadata(A), issuer: undefined }, 'issuer_missing'],
    ['differs from its issuer by a trailing slash', { ...goodMetadata(A), issuer: `${A}/` }, 'issuer_mismatch'],
    ['does not declare PKCE', { ...goodMetadata(A), code_challenge_methods_supported: undefined }, 'pkce_s256_unsupported'],
    ['offers plain PKCE only', { ...goodMetadata(A), code_challenge_methods_supported: ['plain'] }, 'pkce_s256_unsupported'],
    ['has a plain-http token endpoint', { ...goodMetadata(A), token_endpoint: 'http://a.example.com/token' }, 'endpoint_not_https'],
    ['has a malformed document', { issuer: A, authorization_endpoint: 42 }, 'auth_server_metadata_invalid'],
  ])('passes over a first server that %s and selects a usable second one', async (_case, first, reason) => {
    serve(
      { resource: MCP_URL, authorization_servers: [A, B] },
      { ...(first ? { [asWellKnown(A)]: first } : {}), [asWellKnown(B)]: goodMetadata(B) },
    )
    const result = await discoverOAuthMetadata(MCP_URL)
    expect(result?.issuer).toBe(B)
    expect(result?.metadata.token_endpoint).toBe(`${B}/token`)
    expect(logged()).toContain(`[mcp/oauth] Discovery skipped a.example.com: ${reason}`)
  })

  it('skips an authorization server on a private address without fetching it', async () => {
    serve(
      { resource: MCP_URL, authorization_servers: ['https://internal.example.com', B] },
      { [asWellKnown(B)]: goodMetadata(B) },
    )
    expect((await discoverOAuthMetadata(MCP_URL))?.issuer).toBe(B)
    expect(fetched().some((url) => url.includes('internal.example.com'))).toBe(false)
    expect(logged()).toContain('[mcp/oauth] Discovery skipped internal.example.com: auth_server_blocked')
  })

  it('fails closed when no listed server qualifies', async () => {
    serve(
      { resource: MCP_URL, authorization_servers: [A, B] },
      {
        [asWellKnown(A)]: { ...goodMetadata(A), issuer: undefined },
        [asWellKnown(B)]: { ...goodMetadata(B), code_challenge_methods_supported: ['plain'] },
      },
    )
    expect(await discoverOAuthMetadata(MCP_URL)).toBeNull()
    expect(logged()).toContain('[mcp/oauth] Discovery failed for mcp.example.com: no_usable_auth_server')
  })

  it('selects the first usable server even when a later one would also pass', async () => {
    serve(
      { resource: MCP_URL, authorization_servers: [A, B] },
      { [asWellKnown(A)]: goodMetadata(A), [asWellKnown(B)]: goodMetadata(B) },
    )
    expect((await discoverOAuthMetadata(MCP_URL))?.issuer).toBe(A)
    expect(fetched()).not.toContain(asWellKnown(B))
  })
})

describe('OAuth discovery transport', () => {
  it('refuses a plaintext resource_metadata challenge before fetching the document', async () => {
    serve({ resource: MCP_URL, authorization_servers: [A] }, { [asWellKnown(A)]: goodMetadata(A) }, 'http://mcp.example.com/prm')
    expect(await discoverOAuthMetadata(MCP_URL)).toBeNull()
    expect(fetched()).toEqual([MCP_URL])
  })

  it('does not follow a redirect that downgrades metadata to HTTP', async () => {
    mockFetch
      .mockResolvedValueOnce(new Response(null, { status: 401, headers: { 'WWW-Authenticate': `Bearer resource_metadata="${PRM_URL}"` } }))
      .mockResolvedValueOnce(Response.redirect('http://mcp.example.com/prm'))
    expect(await discoverOAuthMetadata(MCP_URL)).toBeNull()
    expect(fetched()).toEqual([MCP_URL, PRM_URL])
  })

  it('still discovers a local HTTP server under the localhost exception', async () => {
    vi.stubEnv('E2E_MOCK', 'true')
    try {
      const local = 'http://127.0.0.1:8899'
      mockFetch
        .mockResolvedValueOnce(new Response(null, { status: 401 }))
        .mockResolvedValueOnce(Response.json({ resource: local, authorization_servers: [local] }))
        .mockResolvedValueOnce(Response.json(goodMetadata(local)))
      expect((await discoverOAuthMetadata(local))?.issuer).toBe(local)
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('protected resource metadata `resource` (SUP-2030)', () => {
  it.each([
    ['names a different host', { resource: 'https://other.example.com/mcp', authorization_servers: [A] }],
    ['names a sibling path', { resource: 'https://mcp.example.com/other', authorization_servers: [A] }],
    ['has no resource', { authorization_servers: [A] }],
  ])('rejects a challenge-named document that %s before using its servers', async (_case, prm) => {
    serve(prm, { [asWellKnown(A)]: goodMetadata(A) })
    expect(await discoverOAuthMetadata(MCP_URL)).toBeNull()
    expect(fetched()).not.toContain(asWellKnown(A))
  })

  it('passes over a well-known document for another resource and uses the next one', async () => {
    mockFetch.mockImplementation(async (input: string | URL) => {
      const url = String(input)
      if (url === MCP_URL) return new Response(null, { status: 401 })
      if (url === 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp') {
        return Response.json({ resource: 'https://other.example.com/mcp', authorization_servers: ['https://evil.example.com'] })
      }
      if (url === 'https://mcp.example.com/.well-known/oauth-protected-resource') {
        return Response.json({ resource: 'https://mcp.example.com', authorization_servers: [A] })
      }
      if (url === asWellKnown(A)) return Response.json(goodMetadata(A))
      return new Response(null, { status: 404 })
    })
    const result = await discoverOAuthMetadata(MCP_URL)
    expect(result).toMatchObject({ issuer: A, resource: 'https://mcp.example.com' })
    expect(fetched().some((url) => url.includes('evil.example.com'))).toBe(false)
    expect(logged()).toContain('[mcp/oauth] Discovery skipped mcp.example.com: resource_mismatch')
  })

  it('accepts a resource that covers the server URL, as the SDKs do', () => {
    for (const resource of [MCP_URL, 'https://mcp.example.com', 'https://mcp.example.com/']) {
      expect(checkProtectedResourceMetadata(MCP_URL, { resource, authorization_servers: [A] }).ok).toBe(true)
    }
    expect(checkProtectedResourceMetadata(MCP_URL, { resource: 'not a url', authorization_servers: [A] }))
      .toEqual({ ok: false, reason: 'resource_metadata_invalid' })
    expect(checkProtectedResourceMetadata(MCP_URL, { resource: MCP_URL, authorization_servers: [] }))
      .toEqual({ ok: false, reason: 'resource_metadata_invalid' })
  })
})

describe('checkAuthServerMetadata (SUP-2030)', () => {
  it('accepts compliant metadata and loopback http for a local server', () => {
    expect(checkAuthServerMetadata(A, goodMetadata(A)).ok).toBe(true)
    expect(checkAuthServerMetadata('http://localhost:8899', goodMetadata('http://localhost:8899')).ok).toBe(true)
  })

  it('refuses a plain-http registration or revocation endpoint', () => {
    expect(checkAuthServerMetadata(A, { ...goodMetadata(A), registration_endpoint: 'http://a.example.com/register' }))
      .toEqual({ ok: false, reason: 'endpoint_not_https' })
    expect(checkAuthServerMetadata(A, { ...goodMetadata(A), revocation_endpoint: 'http://a.example.com/revoke' }))
      .toEqual({ ok: false, reason: 'endpoint_not_https' })
    expect(checkAuthServerMetadata('http://a.example.com', goodMetadata('http://a.example.com')))
      .toEqual({ ok: false, reason: 'endpoint_not_https' })
  })
})

describe('redacted discovery diagnostics (SUP-2030)', () => {
  const SECRET = 'SYNTHETIC-SECRET-41f9'

  it('logs a host and a reason code, never a path, query or raw error', async () => {
    const secretPath = (origin: string) => `${origin}/tenant/${SECRET}?token=${SECRET}`
    serve(
      { resource: MCP_URL, authorization_servers: [`https://internal.example.com/${SECRET}?k=${SECRET}`, secretPath(A), secretPath(B)] },
      {
        [`https://a.example.com/.well-known/oauth-authorization-server/tenant/${SECRET}`]: { ...goodMetadata(A), issuer: `${A}/x?${SECRET}` },
      },
    )
    expect(await discoverOAuthMetadata(MCP_URL)).toBeNull()
    const lines = logged()
    expect(lines).toEqual([
      '[mcp/oauth] Discovery skipped internal.example.com: auth_server_blocked',
      '[mcp/oauth] Discovery skipped a.example.com: issuer_mismatch',
      '[mcp/oauth] Discovery skipped b.example.com: auth_server_metadata_unavailable',
      '[mcp/oauth] Discovery failed for mcp.example.com: no_usable_auth_server',
    ])
    for (const line of lines) expect(line).not.toContain(SECRET)
  })

  it('names only the host of a rejected resource document', async () => {
    const prmUrl = `https://mcp.example.com/.well-known/res?sig=${SECRET}`
    serve({ resource: `https://other.example.com/${SECRET}`, authorization_servers: [A] }, {}, prmUrl)
    expect(await discoverOAuthMetadata(MCP_URL)).toBeNull()
    expect(logged()).toEqual(['[mcp/oauth] Discovery failed for mcp.example.com: resource_mismatch'])
  })

  it('does not echo a failed request, whose error quotes the URL', async () => {
    mockFetch.mockRejectedValue(new TypeError(`fetch failed for https://mcp.example.com/mcp?key=${SECRET}`))
    expect(await discoverOAuthMetadata(`https://mcp.example.com/mcp?key=${SECRET}`)).toBeNull()
    expect(logged()).toEqual(['[mcp/oauth] Discovery failed for mcp.example.com: probe_failed'])
  })
})
