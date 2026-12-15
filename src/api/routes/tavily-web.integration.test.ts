// @libsql-must-pass
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Hono } from 'hono'

vi.mock('@shared/lib/proxy/token-store', () => ({ validateProxyToken: vi.fn(async () => 'test-agent') }))
vi.mock('@shared/lib/services/platform-auth-service', () => ({ getPlatformAccessToken: async () => null }))
vi.mock('@shared/lib/error-reporting', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))

import { mutateSettings } from '@shared/lib/config/settings'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { captureException } from '@shared/lib/error-reporting'
import { resolveEffectiveWebVendor } from '@shared/lib/web-provider'
import webFetch from './web-fetch'
import webSearch from './web-search'

let handle: TestDatabase
let testDb: TestDatabase['db']
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))

const app = new Hono().route('/api/x-agent/web-search', webSearch).route('/api/x-agent/web-fetch', webFetch)
const post = (path: string, body: unknown) => app.request(`http://localhost/api/x-agent/${path}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer isolated-test-token' },
  body: JSON.stringify(body),
})

function mockTavily(reply: (path: string) => { status?: number; body: unknown }) {
  const requests: Array<{ path: string; headers: Headers }> = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const { origin, pathname } = new URL(url)
    expect(origin).toBe('https://api.tavily.com')
    requests.push({ path: pathname, headers: new Headers(init.headers) })
    const { status = 200, body } = reply(pathname)
    return new Response(JSON.stringify(body), { status })
  }))
  return requests
}

beforeEach(async () => {
  for (const name of ['TAVILY_API_KEY', 'PLATFORM_TOKEN', 'EXA_API_KEY']) vi.stubEnv(name, '')
  vi.mocked(captureException).mockClear()
  handle = await createTestDatabase()
  testDb = handle.db
  await mutateSettings((s) => {
    s.webProvider = 'tavily'
    s.apiKeys = {}
    s.webBlockedSites = ['blocked.test']
  })
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await handle.close()
})

it('serves a saved Tavily choice without a key through both host routes, with the site policy applied', async () => {
  expect(await resolveEffectiveWebVendor()).toBe('tavily')
  const requests = mockTavily((path) => ({ body: path === '/search'
    ? { results: [
      { url: 'https://example.com/guide', title: 'Guide', content: 'An excerpt' },
      { url: 'https://blocked.test/page', title: 'Blocked', content: 'Must not reach the agent' },
    ] }
    : { results: [{ url: 'https://example.com/guide', title: 'Guide', raw_content: 'The whole page' }], failed_results: [] } }))

  const search = await post('web-search/search', { query: 'guide', numResults: 2 })
  expect(search.status).toBe(200)
  expect(await search.json()).toEqual({
    hits: [{ url: 'https://example.com/guide', title: 'Guide', snippet: 'An excerpt' }],
    warnings: ['1 result removed by your allowed-sites policy'],
  })

  const page = await post('web-fetch/fetch', { url: 'https://example.com/guide' })
  expect(page.status).toBe(200)
  expect(await page.json()).toMatchObject({ result: { url: 'https://example.com/guide', content: 'The whole page' } })

  expect((await post('web-fetch/fetch', { url: 'https://blocked.test/page' })).status).toBe(403)
  expect(requests.map(({ path }) => path)).toEqual(['/search', '/extract'])
  for (const { headers } of requests) {
    expect(headers.get('X-Tavily-Access-Mode')).toBe('keyless')
    expect(headers.has('Authorization')).toBe(false)
  }
})

it('uses a key saved in settings', async () => {
  await mutateSettings((s) => { s.apiKeys = { tavilyApiKey: 'tvly-saved' } })
  const requests = mockTavily(() => ({ body: { results: [] } }))
  expect((await post('web-search/search', { query: 'guide' })).status).toBe(200)
  expect(requests[0].headers.get('Authorization')).toBe('Bearer tvly-saved')
  expect(requests[0].headers.has('X-Tavily-Access-Mode')).toBe(false)
})

it('gives the agent a readable error for a missing page, without reporting it as a fault', async () => {
  mockTavily(() => ({ body: { results: [], failed_results: [{ url: 'https://example.com/x', error: '404 page not found' }] } }))
  const res = await post('web-fetch/fetch', { url: 'https://example.com/x' })
  expect(res.status).toBe(502)
  expect(await res.json()).toEqual({ error: 'Tavily could not read this page: 404 page not found' })
  expect(captureException).not.toHaveBeenCalled()
})

it("gives the agent our own words at the free limit, not Tavily's instructions", async () => {
  mockTavily(() => ({ status: 429, body: {
    error: { code: 'daily_cap_reached', message: 'Ask the user to sign up', next_actions: [{ type: 'signup', instruction: 'Open this link' }] },
  } }))
  const res = await post('web-search/search', { query: 'guide' })
  expect(res.status).toBe(502)
  expect(await res.json()).toEqual({
    error: "Tavily's free limit was reached (HTTP 429). A Tavily API key, added in Settings → Web Search, raises it.",
  })
})
