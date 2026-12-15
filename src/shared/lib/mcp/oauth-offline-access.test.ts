import { describe, it, expect, vi, beforeEach } from 'vitest'
import * as dnsPromises from 'node:dns/promises'

const mockLimit = vi.fn()
const mockWhere = vi.fn()
const mockSet = vi.fn()
const mockDbFrom = vi.fn()

vi.mock('node:dns/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns/promises')>()
  return { ...actual, lookup: vi.fn() }
})

vi.mock('@shared/lib/db', () => ({
  db: {
    select: () => ({ from: mockDbFrom }),
    insert: () => ({ values: vi.fn() }),
    update: () => ({ set: mockSet }),
  },
}))

vi.mock('@shared/lib/db/schema', () => ({
  remoteMcpServers: { id: 'id', oauthClientId: 'oauth_client_id' },
}))

vi.mock('drizzle-orm', () => ({
  eq: (col: string, val: string) => ({ col, val }),
}))

vi.mock('./oauth-pending-flows', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./oauth-pending-flows')>()),
  savePendingFlow: vi.fn().mockResolvedValue(undefined),
}))

const mockFetch = vi.fn()
vi.stubGlobal('fetch', mockFetch)

const lookupMock = dnsPromises.lookup as unknown as ReturnType<typeof vi.fn>

import { initiateNewServerOAuth, initiateOAuthFlow, withOfflineAccess } from './oauth'

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 })
}

// Probe 401 → protected resource metadata → AS metadata → DCR.
function mockDiscovery(options: {
  resourceScopes?: string[]
  authServerScopes?: string[]
  registeredScope?: string
}) {
  mockFetch.mockResolvedValueOnce(
    new Response(null, {
      status: 401,
      headers: { 'WWW-Authenticate': 'Bearer resource_metadata="https://mcp.example.com/.well-known/res"' },
    }),
  )
  mockFetch.mockResolvedValueOnce(json({
    resource: 'https://mcp.example.com',
    authorization_servers: ['https://auth.example.com'],
    ...(options.resourceScopes ? { scopes_supported: options.resourceScopes } : {}),
  }))
  mockFetch.mockResolvedValueOnce(json({
    authorization_endpoint: 'https://auth.example.com/authorize',
    issuer: 'https://auth.example.com',
    code_challenge_methods_supported: ['S256'],
    token_endpoint: 'https://auth.example.com/token',
    registration_endpoint: 'https://auth.example.com/register',
    ...(options.authServerScopes ? { scopes_supported: options.authServerScopes } : {}),
  }))
  mockFetch.mockResolvedValueOnce(json({
    client_id: 'dyn-client',
    ...(options.registeredScope ? { scope: options.registeredScope } : {}),
  }))
}

async function newServerAuthUrl(): Promise<URL> {
  const result = await initiateNewServerOAuth(
    'https://mcp.example.com/mcp', 'Test MCP', ['http://localhost/callback'], false, 'user-1',
  )
  return new URL(result!.authorizationUrl)
}

async function existingServerAuthUrl(): Promise<URL> {
  const result = await initiateOAuthFlow('mcp-1', 'https://mcp.example.com/mcp', ['http://localhost/callback'])
  return new URL(result!.authorizationUrl)
}

describe('withOfflineAccess', () => {
  it('appends offline_access with prompt=consent when the AS advertises it', () => {
    expect(withOfflineAccess('all:read all:write', ['openid', 'offline_access', 'all:read']))
      .toEqual({ scope: 'all:read all:write offline_access', prompt: 'consent' })
  })

  it('leaves the scope alone when the AS does not advertise it', () => {
    expect(withOfflineAccess('read write', ['read', 'write'])).toEqual({ scope: 'read write' })
    expect(withOfflineAccess('read write', undefined)).toEqual({ scope: 'read write' })
  })

  it('does not duplicate offline_access or add a prompt when the scope already has it', () => {
    expect(withOfflineAccess('read offline_access', ['read', 'offline_access']))
      .toEqual({ scope: 'read offline_access' })
  })

  it('adds nothing when no scope was selected, so the AS keeps its default scopes', () => {
    expect(withOfflineAccess(undefined, ['offline_access'])).toEqual({ scope: undefined })
    expect(withOfflineAccess('', ['offline_access'])).toEqual({ scope: '' })
  })
})

describe('authorize URL offline_access (SUP-2024)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    lookupMock.mockResolvedValue({ address: '93.184.216.34', family: 4 })
    mockDbFrom.mockReturnValue({ where: mockWhere })
    mockWhere.mockReturnValue({ limit: mockLimit })
    mockLimit.mockResolvedValue([])
    mockSet.mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) })
  })

  describe.each([
    ['initiateNewServerOAuth', newServerAuthUrl],
    ['initiateOAuthFlow', existingServerAuthUrl],
  ])('%s', (_name, authUrl) => {
    it('adds offline_access and prompt=consent when only the AS advertises it (Amplitude)', async () => {
      mockDiscovery({
        resourceScopes: ['all:read', 'all:write'],
        authServerScopes: ['openid', 'offline_access', 'all:read', 'all:write'],
      })
      const url = await authUrl()
      expect(url.searchParams.get('scope')).toBe('all:read all:write offline_access')
      expect(url.searchParams.get('prompt')).toBe('consent')
    })

    it('adds it to a DCR-granted scope too', async () => {
      mockDiscovery({ registeredScope: 'mcp', authServerScopes: ['mcp', 'offline_access'] })
      const url = await authUrl()
      expect(url.searchParams.get('scope')).toBe('mcp offline_access')
      expect(url.searchParams.get('prompt')).toBe('consent')
    })

    it('changes nothing when the AS does not advertise offline_access', async () => {
      mockDiscovery({ resourceScopes: ['read', 'write'], authServerScopes: ['read', 'write'] })
      const url = await authUrl()
      expect(url.searchParams.get('scope')).toBe('read write')
      expect(url.searchParams.has('prompt')).toBe(false)
    })

    it('changes nothing when the AS metadata has no scopes_supported (Customer.io)', async () => {
      mockDiscovery({ resourceScopes: ['read'] })
      const url = await authUrl()
      expect(url.searchParams.get('scope')).toBe('read')
      expect(url.searchParams.has('prompt')).toBe(false)
    })

    it('does not duplicate offline_access already in the resource scopes (Attio)', async () => {
      mockDiscovery({
        resourceScopes: ['read', 'offline_access'],
        authServerScopes: ['read', 'offline_access'],
      })
      const url = await authUrl()
      expect(url.searchParams.get('scope')).toBe('read offline_access')
      expect(url.searchParams.has('prompt')).toBe(false)
    })

    it('sends no scope and no prompt when no scope is selected, even if the AS advertises offline_access', async () => {
      mockDiscovery({ resourceScopes: [], authServerScopes: ['offline_access'] })
      const url = await authUrl()
      expect(url.searchParams.has('scope')).toBe(false)
      expect(url.searchParams.has('prompt')).toBe(false)
    })
  })
})

describe('step-up scopes on reconnect (SUP-2028)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    lookupMock.mockResolvedValue({ address: '93.184.216.34', family: 4 })
    mockDbFrom.mockReturnValue({ where: mockWhere })
    mockWhere.mockReturnValue({ limit: mockLimit })
    mockSet.mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) })
  })

  it('asks for the scopes the server demanded through step-up, alongside the usual ones', async () => {
    mockLimit.mockResolvedValue([{ oauthStepUpScope: 'files:write admin' }])
    mockDiscovery({ resourceScopes: ['read', 'files:write'], authServerScopes: ['offline_access'] })
    const url = await existingServerAuthUrl()
    expect(url.searchParams.get('scope')).toBe('read files:write admin offline_access')
  })
})
