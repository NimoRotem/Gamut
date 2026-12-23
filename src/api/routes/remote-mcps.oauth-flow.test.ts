// @libsql-must-pass
import * as dnsPromises from 'node:dns/promises'
import { Hono, type MiddlewareHandler } from 'hono'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as schema from '@shared/lib/db/schema'
import type { AppDatabase } from '@shared/lib/db/drivers/types'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'

// MCP sign-ins of the desktop app on a cloud workspace, through the real route,
// OAuth code, pending flow store and database. Only the session and the
// provider's servers are stand-ins.

let testDb: AppDatabase
let handle: TestDatabase
const session = vi.hoisted(() => ({ user: 'alice' as string | null }))
/** The authorization server's registration endpoint: missing, refusing every client, or open. */
const provider = vi.hoisted(() => ({ registration: 'none' as 'none' | 'refuses' | 'open', redirects: [] as (string | null)[] }))

vi.mock('node:dns/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns/promises')>()
  return { ...actual, lookup: vi.fn() }
})
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))
vi.mock('../middleware/auth', () => {
  const pass = (): MiddlewareHandler => async (_c, next) => next()
  const authenticated: MiddlewareHandler = async (c, next) => {
    if (!session.user) return c.json({ error: 'Unauthorized' }, 401)
    c.set('user' as never, { id: session.user } as never)
    return next()
  }
  return { Authenticated: () => authenticated, UsersMcpServer: pass, IsAdmin: pass, Or: pass }
})
vi.mock('@shared/lib/mcp/discover-tools', async (importOriginal) => ({
  ...await importOriginal<typeof import('@shared/lib/mcp/discover-tools')>(),
  discoverTools: vi.fn(async () => []),
}))
vi.mock('@shared/lib/services/connection-sync-service', () => ({
  findAgentsAssignedRemoteMcp: vi.fn(async () => []),
  resumeMcpReauthWaits: vi.fn(async () => {}),
  syncAgentsAssignedRemoteMcp: vi.fn(async () => true),
  syncRemoteMcpAgents: vi.fn(async () => true),
}))
vi.mock('@shared/lib/analytics/server-analytics', () => ({ trackServerEvent: vi.fn() }))

const ISSUER = 'https://auth.example.com'
const json = (body: unknown, status = 200) => Response.json(body, { status })

vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit): Promise<Response> => {
  const url = String(input)
  if (url === `${ISSUER}/.well-known/oauth-authorization-server`) {
    return json({
      issuer: ISSUER,
      code_challenge_methods_supported: ['S256'],
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      ...(provider.registration === 'none' ? {} : { registration_endpoint: `${ISSUER}/register` }),
    })
  }
  if (url === `${ISSUER}/register`) {
    return provider.registration === 'open' ? json({ client_id: 'dyn-client' }, 201) : json({ error: 'access_denied' }, 403)
  }
  if (url === `${ISSUER}/token`) {
    provider.redirects.push(new URLSearchParams(String(init?.body)).get('redirect_uri'))
    return json({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 })
  }
  if (url.includes('/.well-known/oauth-protected-resource')) {
    const { origin, pathname } = new URL(url)
    return json({ resource: `${origin}${pathname.replace('/.well-known/oauth-protected-resource', '')}`, authorization_servers: [ISSUER] })
  }
  if (init?.method === 'POST') return new Response(null, { status: 401 })
  return new Response('', { status: 200 })
}))

import { appState } from '@shared/lib/app-state'
import remoteMcps from './remote-mcps'

const PUBLIC_ORIGIN = 'https://acme.example.com'
const HTTPS_CALLBACK = `${PUBLIC_ORIGIN}/api/remote-mcps/oauth-callback`
const APP_CALLBACK = 'superagent://mcp-oauth-callback'
const META = 'https://mcp.facebook.com/ads'
const CUSTOM = 'https://mcp.example.com/mcp'

const app = new Hono().route('/api/remote-mcps', remoteMcps)
// The load balancer ends TLS, so the workspace sees its own requests as http.
const request = (path: string, init?: RequestInit) => app.request(`http://acme.example.com/api/remote-mcps${path}`, init)

/** Starts a sign-in. Returns its state and the redirect the authorization request names. */
async function start(body: Record<string, unknown>) {
  const res = await request('/initiate-oauth', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ electron: true, protocol: 'superagent', ...body }),
  })
  expect(res.status).toBe(200)
  const { redirectUrl, state } = await res.json() as { redirectUrl: string; state: string }
  return { state, redirect: new URL(redirectUrl).searchParams.get('redirect_uri') }
}

/** The app's own request that finishes a sign-in, after the relay. */
const finish = async (state: string, answer = 'code=abc') => (await request(`/oauth-callback?${answer}&state=${state}&desktop_relay=1`)).text()

const servers = () => testDb.select().from(schema.remoteMcpServers)

beforeEach(async () => {
  vi.stubEnv('AUTH_MODE', 'true')
  vi.stubEnv('TRUSTED_ORIGINS', PUBLIC_ORIGIN)
  handle = await createTestDatabase()
  testDb = handle.db
  await testDb.insert(schema.user).values(['alice', 'bob'].map((id) => ({ id, name: id, email: `${id}@example.test` })))
  vi.mocked(dnsPromises.lookup).mockResolvedValue({ address: '93.184.216.34', family: 4 } as never)
  session.user = 'alice'
  provider.registration = 'none'
  provider.redirects = []
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await handle.close()
})

describe('redirect of a saved manual client', () => {
  it.each(['none', 'refuses'] as const)('is the https callback on connect and on reconnect (registration: %s)', async (registration) => {
    provider.registration = registration
    const connect = await start({ name: 'Meta', url: META, clientId: 'my-client' })
    expect(await finish(connect.state)).toContain('OAuth successful')
    const [{ id }] = await servers()

    const reconnect = await start({ mcpId: id })
    expect(await finish(reconnect.state)).toContain('OAuth successful')

    expect([connect.redirect, reconnect.redirect]).toEqual([HTTPS_CALLBACK, HTTPS_CALLBACK])
    expect(provider.redirects).toEqual([HTTPS_CALLBACK, HTTPS_CALLBACK])
  })

  it('leaves a server that registers clients on the app scheme', async () => {
    provider.registration = 'open'
    expect((await start({ name: 'Custom', url: CUSTOM })).redirect).toBe(APP_CALLBACK)
  })
})

describe('the member who started a sign-in', () => {
  it('is the only one who can finish a new connection', async () => {
    const { state } = await start({ name: 'Custom', url: CUSTOM, clientId: 'my-client' })

    session.user = 'bob'
    expect(await finish(state)).toContain('"success":false')
    expect(await finish(state, 'error=access_denied')).toContain('"success":false')
    expect(await servers()).toEqual([])
    expect(provider.redirects).toEqual([])

    session.user = 'alice'
    expect(await finish(state)).toContain('OAuth successful')
    expect(await servers()).toMatchObject([{ userId: 'alice' }])
  })

  it('is the only one who can finish a reconnect', async () => {
    await finish((await start({ name: 'Custom', url: CUSTOM, clientId: 'my-client' })).state)
    const [{ id }] = await servers()
    await testDb.update(schema.remoteMcpServers).set({ accessToken: 'before' }).where(eq(schema.remoteMcpServers.id, id))
    const { state } = await start({ mcpId: id })

    session.user = 'bob'
    expect(await finish(state)).toContain('"success":false')
    expect(await servers()).toMatchObject([{ accessToken: 'before' }])

    session.user = 'alice'
    expect(await finish(state)).toContain('OAuth successful')
    expect(await servers()).toMatchObject([{ accessToken: 'access' }])
  })
})

it('tells the waiting window when the sign-in cannot be read, and leaves it for another try', async () => {
  const { state } = await start({ name: 'Custom', url: CUSTOM, clientId: 'my-client', electron: false })
  vi.spyOn(appState(), 'get').mockRejectedValueOnce(new Error('storage blip'))

  const page = await request(`/oauth-callback?code=abc&state=${state}`)
  expect(page.status).toBe(200)
  const html = await page.text()
  expect(html).toContain('window.opener?.postMessage')
  expect(html).toContain('"success":false')
  expect(provider.redirects).toEqual([])

  expect(await (await request(`/oauth-callback?code=abc&state=${state}`)).text()).toContain('OAuth successful')
})

it('builds the callback from a public origin with a trailing slash', async () => {
  vi.stubEnv('TRUSTED_ORIGINS', `${PUBLIC_ORIGIN}/`)
  const shown = await (await request('/oauth-redirect-uris?electron=1')).json() as { preferred: string }
  expect(shown.preferred).toBe(HTTPS_CALLBACK)
  expect((await start({ name: 'Meta', url: META, clientId: 'my-client' })).redirect).toBe(HTTPS_CALLBACK)
})
