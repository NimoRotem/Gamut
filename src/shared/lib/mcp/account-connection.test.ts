// @libsql-must-pass
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import * as schema from '../db/schema'
import type { AppDatabase } from '../db/drivers/types'
import { createTestDatabase, type TestDatabase } from '../db/testing/create-test-database'

let testDb: AppDatabase
let handle: TestDatabase
const tokenEndpoint = vi.hoisted(() => vi.fn<(body: URLSearchParams, headers?: Headers, url?: string) => Promise<Response>>())

vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))
vi.mock('./mcp-safe-fetch', () => ({
  mcpSafeFetch: (url: string, init: { body: URLSearchParams; headers: Headers }) => tokenEndpoint(init.body, new Headers(init.headers), url),
}))
vi.mock('../services/connection-sync-service', () => ({ resumeMcpReauthWaits: vi.fn(async () => {}) }))

import { McpTokenRefreshError, refreshMcpAccessToken, resolveAccountMcpConnection, withMcpAccessToken } from './account-connection'

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function server() {
  const [row] = await testDb.select().from(schema.remoteMcpServers).where(eq(schema.remoteMcpServers.id, 'mcp-1'))
  return row
}

/** A fresh copy of the module, as in another process, sharing the database and AppState. */
async function otherProcess(): Promise<typeof import('./account-connection')> {
  vi.resetModules()
  return import('./account-connection')
}

/** Two connections that find the token expired, in one process or in two. */
async function twoConnections(processes: 'one process' | 'two processes') {
  const first = processes === 'one process' ? { resolveAccountMcpConnection } : await otherProcess()
  const second = processes === 'one process' ? first : await otherProcess()
  return [
    (await first.resolveAccountMcpConnection('support-desk', 'mcp-1'))!,
    (await second.resolveAccountMcpConnection('support-desk', 'mcp-1'))!,
  ]
}

/** The token endpoint answers only when the test says so. */
function answerWhenTold(response: () => Response): () => void {
  const answers: Array<() => void> = []
  tokenEndpoint.mockImplementation(async () => {
    await new Promise<void>(resolve => answers.push(resolve))
    return response()
  })
  return () => answers.forEach(answer => answer())
}

beforeEach(async () => {
  handle = await createTestDatabase()
  testDb = handle.db
  tokenEndpoint.mockReset()
  const now = new Date()
  await testDb.insert(schema.remoteMcpServers).values({
    id: 'mcp-1', name: 'Tracker', url: 'https://mcp.example.com', authType: 'oauth',
    accessToken: 'access-1', refreshToken: 'refresh-1', tokenExpiresAt: new Date(Date.now() - 1000),
    oauthTokenEndpoint: 'https://auth.example.com/token', oauthClientId: 'client-1',
    status: 'active', createdAt: now, updatedAt: now,
  })
  await testDb.insert(schema.agentRemoteMcps).values({ id: 'link-1', agentSlug: 'support-desk', remoteMcpId: 'mcp-1', createdAt: now })
})

afterEach(() => handle.close())

describe('refreshing an expired remote MCP token', () => {
  it.each(['one process', 'two processes'] as const)('refreshes once when connections in %s find the token expired together', async (processes) => {
    const [first, second] = await twoConnections(processes)
    const answer = answerWhenTold(() => Response.json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }))

    const requests = [first.authorization()]
    await vi.waitFor(() => expect(tokenEndpoint).toHaveBeenCalledOnce())
    requests.push(second.authorization())
    await pause(150)
    answer()

    expect(await Promise.all(requests)).toEqual([{ ok: true, accessToken: 'access-2' }, { ok: true, accessToken: 'access-2' }])
    expect(tokenEndpoint).toHaveBeenCalledOnce()
    expect(tokenEndpoint.mock.calls[0][0].get('refresh_token')).toBe('refresh-1')
    expect(await server()).toMatchObject({ status: 'active', accessToken: 'access-2', refreshToken: 'refresh-2' })
  })

  it('asks for a reconnect without a second refresh when the server refuses the first', async () => {
    const [first, second] = await twoConnections('two processes')
    const answer = answerWhenTold(() => Response.json({ error: 'invalid_grant' }, { status: 400 }))

    const requests = [first.authorization()]
    await vi.waitFor(() => expect(tokenEndpoint).toHaveBeenCalledOnce())
    requests.push(second.authorization())
    await pause(150)
    answer()

    expect(await Promise.all(requests)).toEqual([{ ok: false }, { ok: false }])
    expect(tokenEndpoint).toHaveBeenCalledOnce()
    expect(await server()).toMatchObject({ status: 'auth_required', refreshToken: 'refresh-1' })
  })

  it('stores the new tokens when nothing else refreshed', async () => {
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    tokenEndpoint.mockResolvedValue(Response.json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }))

    expect(await connection.authorization()).toEqual({ ok: true, accessToken: 'access-2' })
    expect(await server()).toMatchObject({ status: 'active', accessToken: 'access-2', refreshToken: 'refresh-2' })
  })

  it('asks for a reconnect when the server refuses the refresh', async () => {
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    tokenEndpoint.mockResolvedValue(Response.json({ error: 'invalid_grant' }, { status: 400 }))

    expect(await connection.authorization()).toEqual({ ok: false })
    expect(await server()).toMatchObject({ status: 'auth_required', refreshToken: 'refresh-1' })
  })

  it.each([
    ['a network error', () => Promise.reject(new TypeError('fetch failed'))],
    ['a server error', () => Promise.resolve(Response.json({ error: 'server_error' }, { status: 503 }))],
  ])('stays connected after %s and refreshes on the next request', async (_failure, unanswered) => {
    tokenEndpoint.mockImplementationOnce(unanswered)
    const first = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    expect(await first.authorization()).toEqual({ ok: false, reason: 'refresh_unavailable' })
    expect(await server()).toMatchObject({ status: 'active', accessToken: 'access-1', refreshToken: 'refresh-1' })

    tokenEndpoint.mockResolvedValueOnce(Response.json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }))
    const next = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    expect(await next.authorization()).toEqual({ ok: true, accessToken: 'access-2' })
    expect(tokenEndpoint).toHaveBeenCalledTimes(2)
    expect(tokenEndpoint.mock.calls[1][0].get('refresh_token')).toBe('refresh-1')
    expect(await server()).toMatchObject({ status: 'active', accessToken: 'access-2', refreshToken: 'refresh-2' })
  })
})

describe('refreshing a token the server rejected (SUP-2026)', () => {
  const setExpiry = (tokenExpiresAt: Date | null) =>
    testDb.update(schema.remoteMcpServers).set({ tokenExpiresAt }).where(eq(schema.remoteMcpServers.id, 'mcp-1'))

  it('refreshes a token rejected before its stored expiry', async () => {
    await setExpiry(new Date(Date.now() + 3_600_000))
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    expect(await connection.authorization()).toEqual({ ok: true, accessToken: 'access-1' })
    tokenEndpoint.mockResolvedValue(Response.json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }))

    expect(await connection.refreshAfterUnauthorized('access-1')).toEqual({ ok: true, accessToken: 'access-2' })
    expect(await connection.authorization()).toEqual({ ok: true, accessToken: 'access-2' })
    expect(await server()).toMatchObject({ status: 'active', accessToken: 'access-2', refreshToken: 'refresh-2' })
  })

  it('refreshes a token stored without an expiry once the server rejects it', async () => {
    await setExpiry(null)
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    tokenEndpoint.mockResolvedValue(Response.json({ access_token: 'access-2' }))

    expect(await connection.refreshAfterUnauthorized('access-1')).toEqual({ ok: true, accessToken: 'access-2' })
    expect(await server()).toMatchObject({ accessToken: 'access-2', refreshToken: 'refresh-1' })
  })

  it('refreshes once when two processes see the same token rejected', async () => {
    await setExpiry(new Date(Date.now() + 3_600_000))
    const [first, second] = await twoConnections('two processes')
    const answer = answerWhenTold(() => Response.json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }))

    const retries = [first.refreshAfterUnauthorized('access-1')]
    await vi.waitFor(() => expect(tokenEndpoint).toHaveBeenCalledOnce())
    retries.push(second.refreshAfterUnauthorized('access-1'))
    await pause(150)
    answer()

    expect(await Promise.all(retries)).toEqual([{ ok: true, accessToken: 'access-2' }, { ok: true, accessToken: 'access-2' }])
    expect(tokenEndpoint).toHaveBeenCalledOnce()
  })

  it('has nothing to retry with when no refresh token is stored', async () => {
    await testDb.update(schema.remoteMcpServers).set({ refreshToken: null }).where(eq(schema.remoteMcpServers.id, 'mcp-1'))
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!

    expect(await connection.refreshAfterUnauthorized('access-1')).toEqual({ ok: false, reason: 'reconnect' })
    expect(tokenEndpoint).not.toHaveBeenCalled()
  })

  it('has nothing to retry with, and asks for a reconnect, when the refresh is refused', async () => {
    await setExpiry(new Date(Date.now() + 3_600_000))
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    tokenEndpoint.mockResolvedValue(Response.json({ error: 'invalid_grant' }, { status: 400 }))

    expect(await connection.refreshAfterUnauthorized('access-1')).toEqual({ ok: false, reason: 'reconnect' })
    expect(await server()).toMatchObject({ status: 'auth_required' })
  })
})

describe('refreshing ahead of the stored expiry (SUP-2026)', () => {
  beforeEach(async () => {
    // An hour-long token, issued an hour ago.
    await testDb.update(schema.remoteMcpServers)
      .set({ tokenExpiresAt: new Date(Date.now() + 30_000), updatedAt: new Date(Date.now() - 3_570_000) })
      .where(eq(schema.remoteMcpServers.id, 'mcp-1'))
  })

  it('refreshes a token that expires within the next minute', async () => {
    tokenEndpoint.mockResolvedValue(Response.json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }))
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    expect(await connection.authorization()).toEqual({ ok: true, accessToken: 'access-2' })
  })

  it('keeps using the still-valid token when the early refresh gets no answer', async () => {
    tokenEndpoint.mockRejectedValue(new TypeError('fetch failed'))
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    expect(await connection.authorization()).toEqual({ ok: true, accessToken: 'access-1' })
    expect(await server()).toMatchObject({ status: 'active', accessToken: 'access-1' })
  })
})

describe('lenient refresh responses (SUP-2026)', () => {
  it('accepts expires_in as a string and a null refresh_token', async () => {
    tokenEndpoint.mockResolvedValue(Response.json({ access_token: 'access-2', refresh_token: null, expires_in: '3600' }))
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!

    expect(await connection.authorization()).toEqual({ ok: true, accessToken: 'access-2' })
    const row = await server()
    expect(row).toMatchObject({ status: 'active', accessToken: 'access-2', refreshToken: 'refresh-1' })
    expect(row.tokenExpiresAt!.getTime()).toBeGreaterThan(Date.now() + 3_500_000)
  })
})

describe('withMcpAccessToken (SUP-2026)', () => {
  const unauthorized = (error: unknown) => error instanceof Error && error.message === '401'

  it('refreshes an expired token before the call', async () => {
    tokenEndpoint.mockResolvedValue(Response.json({ access_token: 'access-2', expires_in: 3600 }))
    const call = vi.fn(async (token: string | null) => token)
    expect(await withMcpAccessToken(await server(), call, unauthorized)).toBe('access-2')
    expect(call).toHaveBeenCalledOnce()
  })

  it('refreshes and calls once more when the call is unauthorized', async () => {
    await testDb.update(schema.remoteMcpServers).set({ tokenExpiresAt: null }).where(eq(schema.remoteMcpServers.id, 'mcp-1'))
    tokenEndpoint.mockResolvedValue(Response.json({ access_token: 'access-2' }))
    const call = vi.fn(async (token: string | null) => {
      if (token === 'access-1') throw new Error('401')
      return token
    })
    expect(await withMcpAccessToken(await server(), call, unauthorized)).toBe('access-2')
    expect(call.mock.calls.map(([token]) => token)).toEqual(['access-1', 'access-2'])
  })

  it('rethrows other failures without refreshing', async () => {
    await testDb.update(schema.remoteMcpServers).set({ tokenExpiresAt: null }).where(eq(schema.remoteMcpServers.id, 'mcp-1'))
    await expect(withMcpAccessToken(await server(), async () => { throw new Error('500') }, unauthorized)).rejects.toThrow('500')
    expect(tokenEndpoint).not.toHaveBeenCalled()
  })
})

/** The row as the PATCH route leaves it after a switch to a manual bearer token. */
const switchToBearer = () => testDb.update(schema.remoteMcpServers)
  .set({ authType: 'bearer', accessToken: 'manual-token', refreshToken: null, tokenExpiresAt: null,
    oauthTokenEndpoint: null, oauthClientId: null, updatedAt: new Date() })
  .where(eq(schema.remoteMcpServers.id, 'mcp-1'))

const deleteServer = () => testDb.delete(schema.remoteMcpServers).where(eq(schema.remoteMcpServers.id, 'mcp-1'))

describe('refreshing only the current OAuth grant (PR #2572 review)', () => {
  const rotated = () => Response.json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 })
  const setExpiry = (tokenExpiresAt: Date | null) =>
    testDb.update(schema.remoteMcpServers).set({ tokenExpiresAt }).where(eq(schema.remoteMcpServers.id, 'mcp-1'))

  it('never refreshes a bearer row, even one still holding a former OAuth refresh token', async () => {
    await testDb.update(schema.remoteMcpServers).set({ authType: 'bearer', accessToken: 'manual-token' })
      .where(eq(schema.remoteMcpServers.id, 'mcp-1'))
    tokenEndpoint.mockResolvedValue(rotated())
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!

    // Past its stored expiry, which would trigger an early refresh on an OAuth row.
    expect(await connection.authorization()).toEqual({ ok: true, accessToken: 'manual-token' })
    expect(await connection.refreshAfterUnauthorized('manual-token')).toEqual({ ok: false, reason: 'reconnect' })
    const call = vi.fn(async () => { throw new Error('401') })
    await expect(withMcpAccessToken(await server(), call, error => (error as Error).message === '401')).rejects.toThrow('401')
    expect(tokenEndpoint).not.toHaveBeenCalled()
  })

  it('discards a refresh when the row switches to a bearer token while the provider answers', async () => {
    await setExpiry(new Date(Date.now() + 3_600_000))
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    const answer = answerWhenTold(rotated)

    const retry = connection.refreshAfterUnauthorized('access-1')
    await vi.waitFor(() => expect(tokenEndpoint).toHaveBeenCalledOnce())
    await switchToBearer()
    answer()

    expect(await retry).toEqual({ ok: false, reason: 'superseded' })
    expect(await server()).toMatchObject({ authType: 'bearer', accessToken: 'manual-token', refreshToken: null, status: 'active' })
  })

  it('takes no token from the old grant when the row switched to bearer before the claim was free', async () => {
    await setExpiry(new Date(Date.now() + 3_600_000))
    const [first, second] = await twoConnections('two processes')
    const answer = answerWhenTold(() => Response.json({ error: 'invalid_grant' }, { status: 400 }))

    const retries = [first.refreshAfterUnauthorized('access-1')]
    await vi.waitFor(() => expect(tokenEndpoint).toHaveBeenCalledOnce())
    retries.push(second.refreshAfterUnauthorized('access-1'))
    await switchToBearer()
    answer()

    // The refused refresh does not mark the replacement for reconnect, and the waiter takes nothing.
    expect(await Promise.all(retries)).toEqual([{ ok: false, reason: 'superseded' }, { ok: false, reason: 'superseded' }])
    expect(await server()).toMatchObject({ authType: 'bearer', accessToken: 'manual-token', status: 'active' })
  })

  it('never retries against the original URL with the credentials of a replacement server', async () => {
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    await testDb.update(schema.remoteMcpServers)
      .set({ url: 'https://other.example.com', accessToken: 'other-access', tokenExpiresAt: null })
      .where(eq(schema.remoteMcpServers.id, 'mcp-1'))
    expect(await connection.refreshAfterUnauthorized('access-1')).toEqual({ ok: false, reason: 'superseded' })
    expect(tokenEndpoint).not.toHaveBeenCalled()
  })

  it('returns no credential when the row is deleted while the provider answers', async () => {
    await setExpiry(new Date(Date.now() + 3_600_000))
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    const answer = answerWhenTold(rotated)

    const retry = connection.refreshAfterUnauthorized('access-1')
    await vi.waitFor(() => expect(tokenEndpoint).toHaveBeenCalledOnce())
    await deleteServer()
    answer()

    expect(await retry).toEqual({ ok: false, reason: 'superseded' })
    expect(await server()).toBeUndefined()
  })

  it('returns no credential from the shared refresh when the row is deleted while the provider answers', async () => {
    const answer = answerWhenTold(rotated)
    const refresh = refreshMcpAccessToken(await server(), 'access-1')
    await vi.waitFor(() => expect(tokenEndpoint).toHaveBeenCalledOnce())
    await deleteServer()
    answer()
    expect(await refresh).toEqual({ failure: 'superseded' })
  })

  it('keeps a reconnected grant when an older refresh finishes after it', async () => {
    await setExpiry(new Date(Date.now() + 3_600_000))
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    const answer = answerWhenTold(rotated)

    const retry = connection.refreshAfterUnauthorized('access-1')
    await vi.waitFor(() => expect(tokenEndpoint).toHaveBeenCalledOnce())
    await testDb.update(schema.remoteMcpServers).set({ accessToken: 'reconnected', refreshToken: 'refresh-new' })
      .where(eq(schema.remoteMcpServers.id, 'mcp-1'))
    answer()

    expect(await retry).toEqual({ ok: false, reason: 'superseded' })
    expect(await server()).toMatchObject({ accessToken: 'reconnected', refreshToken: 'refresh-new' })
  })

  it.each([
    ['429', 429],
    ['503', 503],
  ])('keeps the row active, with nothing to retry with, when the token endpoint answers %s after a 401', async (_label, status) => {
    await setExpiry(new Date(Date.now() + 3_600_000))
    tokenEndpoint.mockResolvedValue(Response.json({ error: 'temporarily_unavailable' }, { status }))
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!

    expect(await connection.refreshAfterUnauthorized('access-1')).toEqual({ ok: false, reason: 'refresh_unavailable' })
    expect(await server()).toMatchObject({ status: 'active', accessToken: 'access-1', refreshToken: 'refresh-1' })
  })

  it('reports a token endpoint outage from withMcpAccessToken as retryable, not as the 401', async () => {
    await setExpiry(null)
    tokenEndpoint.mockResolvedValue(Response.json({ error: 'server_error' }, { status: 503 }))
    const call = vi.fn(async () => { throw new Error('401') })
    const failure = withMcpAccessToken(await server(), call, error => (error as Error).message === '401')
    await expect(failure).rejects.toBeInstanceOf(McpTokenRefreshError)
    await expect(failure).rejects.toMatchObject({ failure: 'unavailable' })
    expect(await server()).toMatchObject({ status: 'active' })
  })
})

describe('short-lived tokens (PR #2572 review)', () => {
  const thirtySeconds = () => Response.json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 30 })

  it.each(['one process', 'two processes'] as const)('rotates once when connections in %s see the same token rejected and the provider issues a 30-second token', async (processes) => {
    await testDb.update(schema.remoteMcpServers).set({ tokenExpiresAt: new Date(Date.now() + 3_600_000) })
      .where(eq(schema.remoteMcpServers.id, 'mcp-1'))
    const [first, second] = await twoConnections(processes)
    const answer = answerWhenTold(thirtySeconds)

    const retries = [first.refreshAfterUnauthorized('access-1')]
    await vi.waitFor(() => expect(tokenEndpoint).toHaveBeenCalledOnce())
    retries.push(second.refreshAfterUnauthorized('access-1'))
    await pause(150)
    answer()

    expect(await Promise.all(retries)).toEqual([{ ok: true, accessToken: 'access-2' }, { ok: true, accessToken: 'access-2' }])
    expect(tokenEndpoint).toHaveBeenCalledOnce()
  })

  it('takes a token another caller already stored for the rejected one, even inside the refresh margin', async () => {
    await testDb.update(schema.remoteMcpServers)
      .set({ accessToken: 'access-2', refreshToken: 'refresh-2', tokenExpiresAt: new Date(Date.now() + 20_000), updatedAt: new Date(Date.now() - 3_580_000) })
      .where(eq(schema.remoteMcpServers.id, 'mcp-1'))
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!

    expect(await connection.refreshAfterUnauthorized('access-1')).toEqual({ ok: true, accessToken: 'access-2' })
    expect(tokenEndpoint).not.toHaveBeenCalled()
  })

  it('does not refresh a just-issued 30-second token ahead of its expiry', async () => {
    tokenEndpoint.mockResolvedValueOnce(thirtySeconds())
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    expect(await connection.authorization()).toEqual({ ok: true, accessToken: 'access-2' })

    const next = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    expect(await next.authorization()).toEqual({ ok: true, accessToken: 'access-2' })
    expect(tokenEndpoint).toHaveBeenCalledOnce()
  })
})

describe('client authentication on refresh (SUP-2027)', () => {
  it('uses the method recorded at connect time', async () => {
    await testDb.update(schema.remoteMcpServers).set({ oauthClientSecret: 'secret-1', oauthTokenAuthMethod: 'client_secret_basic' })
      .where(eq(schema.remoteMcpServers.id, 'mcp-1'))
    tokenEndpoint.mockResolvedValue(Response.json({ access_token: 'access-2' }))
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!

    expect(await connection.authorization()).toEqual({ ok: true, accessToken: 'access-2' })
    const [body, headers] = tokenEndpoint.mock.calls[0]
    expect(headers!.get('Authorization')).toBe(`Basic ${Buffer.from('client-1:secret-1').toString('base64')}`)
    expect(body.has('client_secret')).toBe(false)
  })

  it('keeps sending the secret in the body for connections saved before the method was recorded', async () => {
    await testDb.update(schema.remoteMcpServers).set({ oauthClientSecret: 'secret-1' }).where(eq(schema.remoteMcpServers.id, 'mcp-1'))
    tokenEndpoint.mockResolvedValue(Response.json({ access_token: 'access-2' }))
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!

    await connection.authorization()
    const [body, headers] = tokenEndpoint.mock.calls[0]
    expect(headers!.has('Authorization')).toBe(false)
    expect(body.get('client_id')).toBe('client-1')
    expect(body.get('client_secret')).toBe('secret-1')
  })
})

describe('a refresh that finishes after its grant is gone (SUP-2027)', () => {
  const REVOKE = 'https://auth.example.com/revoke'

  /** The token endpoint answers a new pair when told; the revocation endpoint answers at once. */
  function refreshAnswersWhenTold(): () => void {
    let answer = () => {}
    tokenEndpoint.mockImplementation(async (_body, _headers, url) => {
      if (url === REVOKE) return new Response(null, { status: 200 })
      await new Promise<void>(resolve => { answer = resolve })
      return Response.json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 })
    })
    return () => answer()
  }

  function revoked(): string[] {
    return tokenEndpoint.mock.calls.filter(([, , url]) => url === REVOKE).map(([body]) => body.get('token')!)
  }

  beforeEach(async () => {
    await testDb.update(schema.remoteMcpServers).set({ oauthRevocationEndpoint: REVOKE, oauthRevocationAuthMethod: 'none' })
      .where(eq(schema.remoteMcpServers.id, 'mcp-1'))
  })

  it('does not hand out or keep the new pair of a server deleted mid-refresh, and revokes it', async () => {
    const answer = refreshAnswersWhenTold()
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    const request = connection.authorization()
    await vi.waitFor(() => expect(tokenEndpoint).toHaveBeenCalledOnce())

    await testDb.delete(schema.remoteMcpServers).where(eq(schema.remoteMcpServers.id, 'mcp-1'))
    answer()

    expect(await request).toMatchObject({ ok: false })
    expect(await testDb.select().from(schema.remoteMcpServers)).toEqual([])
    await vi.waitFor(() => expect(revoked()).toEqual(['refresh-2', 'access-2']))
  })

  it('keeps a manual token private from an in-flight request and revokes the new OAuth pair', async () => {
    const answer = refreshAnswersWhenTold()
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    const request = connection.authorization()
    await vi.waitFor(() => expect(tokenEndpoint).toHaveBeenCalledOnce())

    await testDb.update(schema.remoteMcpServers).set({ authType: 'bearer', accessToken: 'manual-token', refreshToken: null, tokenExpiresAt: null })
      .where(eq(schema.remoteMcpServers.id, 'mcp-1'))
    answer()

    expect(await request).toEqual({ ok: false })
    expect(await server()).toMatchObject({ accessToken: 'manual-token', refreshToken: null, status: 'active' })
    await vi.waitFor(() => expect(revoked()).toEqual(['refresh-2', 'access-2']))
  })
})

describe('step-up scopes (SUP-2028)', () => {
  it('stops before writing when the server was deleted during the request', async () => {
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    await testDb.delete(schema.remoteMcpServers).where(eq(schema.remoteMcpServers.id, 'mcp-1'))
    // Fail immediately if the deleted-row retry loop returns.
    const update = vi.spyOn(testDb, 'update').mockImplementation(() => { throw new Error('updated a deleted server') })
    try {
      expect(await connection.requireScope('write')).toBe(false)
    } finally {
      update.mockRestore()
    }
  })

  it('ignores a challenge after the agent lost its assignment', async () => {
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    await testDb.delete(schema.agentRemoteMcps).where(eq(schema.agentRemoteMcps.id, 'link-1'))
    expect(await connection.requireScope('write')).toBe(false)
    expect((await server()).oauthStepUpScope).toBeNull()
  })

  it.each([
    { authType: 'bearer' as const },
    { oauthIssuer: 'https://other.example.com' },
    { url: 'https://other.example.com/mcp' },
    { oauthClientId: 'other-client' },
    { oauthResource: 'https://mcp.example.com/other' },
    { oauthTokenEndpoint: null },
  ])('ignores a challenge after the grant changed (%j)', async (replacement) => {
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    await testDb.update(schema.remoteMcpServers).set(replacement).where(eq(schema.remoteMcpServers.id, 'mcp-1'))
    expect(await connection.requireScope('write')).toBe(false)
    expect((await server()).oauthStepUpScope).toBeNull()
  })

  it('keeps a challenge across a concurrent token rotation for the same grant', async () => {
    const [connection, other] = await twoConnections('two processes')
    tokenEndpoint.mockResolvedValueOnce(Response.json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }))
    expect(await other.authorization()).toEqual({ ok: true, accessToken: 'access-2' })
    expect(await connection.requireScope('write')).toBe(true)
    expect((await server()).oauthStepUpScope).toBe('write')
  })

  it('records the union of challenged scopes', async () => {
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    expect(await connection.requireScope('files:read')).toBe(true)
    expect(await connection.requireScope('files:write files:read')).toBe(true)
    expect((await server()).oauthStepUpScope).toBe('files:read files:write')
    expect(await connection.requireScope('files:write')).toBe(true)
  })

  it.each(['one process', 'two processes'] as const)('keeps both scopes when connections in %s are challenged together', async (processes) => {
    const [first, second] = await twoConnections(processes)
    expect(await Promise.all([first.requireScope('read'), second.requireScope('write')])).toEqual([true, true])
    expect((await server()).oauthStepUpScope?.split(' ').sort()).toEqual(['read', 'write'])
  })

  it('does not ask for a reconnect when the completed grant already covers the challenge', async () => {
    await testDb.update(schema.remoteMcpServers).set({ oauthRequestedScope: 'read export', oauthGrantedScope: 'read export' })
      .where(eq(schema.remoteMcpServers.id, 'mcp-1'))
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    expect(await connection.requireScope('read')).toBe(false)
    expect(await connection.requireScope('export read')).toBe(false)
    expect((await server()).oauthStepUpScope).toBeNull()
  })

  it('asks again while a challenged scope is only pending, and stops once a grant has it', async () => {
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    expect(await connection.requireScope('write')).toBe(true)
    expect(await connection.requireScope('write')).toBe(true)
    await testDb.update(schema.remoteMcpServers).set({ oauthRequestedScope: 'read write', oauthGrantedScope: 'read write' })
      .where(eq(schema.remoteMcpServers.id, 'mcp-1'))
    expect(await connection.requireScope('write')).toBe(false)
  })

  it('asks for a scope the server requested but the grant left out', async () => {
    await testDb.update(schema.remoteMcpServers).set({ oauthRequestedScope: 'read write', oauthGrantedScope: 'read' })
      .where(eq(schema.remoteMcpServers.id, 'mcp-1'))
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    expect(await connection.requireScope('write')).toBe(true)
  })

  it('records a refreshed token\'s scope, and keeps the grant when the response omits it', async () => {
    await testDb.update(schema.remoteMcpServers).set({ oauthRequestedScope: 'read write', oauthGrantedScope: 'read write' })
      .where(eq(schema.remoteMcpServers.id, 'mcp-1'))
    tokenEndpoint.mockResolvedValueOnce(Response.json({ access_token: 'access-2', expires_in: 3600 }))
    await (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!.authorization()
    expect((await server()).oauthGrantedScope).toBe('read write')

    await testDb.update(schema.remoteMcpServers).set({ tokenExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.remoteMcpServers.id, 'mcp-1'))
    tokenEndpoint.mockResolvedValueOnce(Response.json({ access_token: 'access-3', expires_in: 3600, scope: 'read' }))
    await (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!.authorization()
    expect((await server()).oauthGrantedScope).toBe('read')
  })

  it('does not step up a server that is not OAuth', async () => {
    await testDb.update(schema.remoteMcpServers).set({ authType: 'bearer' }).where(eq(schema.remoteMcpServers.id, 'mcp-1'))
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    expect(await connection.requireScope('files:read')).toBe(false)
    expect((await server()).oauthStepUpScope).toBeNull()
  })
})
