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

const app = new Hono()
  .route('/api/web-search', webSearch)
  .route('/api/web-fetch', webFetch)

function post(path: string, body: unknown) {
  return app.request(`http://localhost/api/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer isolated-test-token' },
    body: JSON.stringify(body),
  })
}

/** Stands in for Firecrawl; returns the endpoints and Authorization headers it saw. */
function stubFirecrawl(data: unknown) {
  const seen: Array<{ url: string, authorization: string | null }> = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    seen.push({ url, authorization: new Headers(init.headers).get('Authorization') })
    return new Response(JSON.stringify({ success: true, data }), { headers: { 'Content-Type': 'application/json' } })
  }))
  return seen
}

beforeEach(async () => {
  vi.clearAllMocks()
  for (const name of ['FIRECRAWL_API_KEY', 'YDC_API_KEY', 'PLATFORM_TOKEN', 'EXA_API_KEY']) vi.stubEnv(name, '')
  handle = await createTestDatabase()
  testDb = handle.db
  await mutateSettings((s) => {
    s.webProvider = 'firecrawl'
    s.apiKeys = {}
    s.webBlockedSites = ['blocked.test']
  })
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await handle.close()
})

it('serves a saved keyless choice through the search route with the operator policy applied', async () => {
  expect(await resolveEffectiveWebVendor()).toBe('firecrawl')
  const seen = stubFirecrawl({ web: [
    { url: 'https://example.com/guide', title: 'Guide', description: 'Keyless search works through the host.' },
    { url: 'https://blocked.test/page', title: 'Blocked', description: 'Must not reach the agent' },
  ] })
  const res = await post('web-search/search', { query: 'keyless search', numResults: 2 })
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({
    hits: [{ url: 'https://example.com/guide', title: 'Guide', snippet: 'Keyless search works through the host.' }],
    warnings: ['1 result removed by your allowed-sites policy'],
  })
  expect(seen).toEqual([{ url: 'https://api.firecrawl.dev/v2/search', authorization: null }])
})

it('reads a page through the fetch route with the saved key', async () => {
  await mutateSettings((s) => {
    s.apiKeys = { firecrawlApiKey: 'fc-saved' }
  })
  const seen = stubFirecrawl({ markdown: 'Full page text', metadata: { url: 'https://example.com/guide', statusCode: 200, title: 'Guide' } })
  const res = await post('web-fetch/fetch', { url: 'https://example.com/guide' })
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ result: { url: 'https://example.com/guide', title: 'Guide', content: 'Full page text' } })
  expect(seen).toEqual([{ url: 'https://api.firecrawl.dev/v2/scrape', authorization: 'Bearer fc-saved' }])
})

it('never sends a blocked URL, and withholds a page that redirected to a blocked host', async () => {
  const seen = stubFirecrawl({ markdown: 'Must not reach the agent', metadata: { url: 'https://blocked.test/landing', statusCode: 200 } })
  expect((await post('web-fetch/fetch', { url: 'https://blocked.test/page' })).status).toBe(403)
  expect(seen).toEqual([])

  const redirected = await post('web-fetch/fetch', { url: 'https://example.com/short-link' })
  expect(redirected.status).toBe(403)
  expect(await redirected.text()).not.toContain('Must not reach the agent')
  expect(seen).toHaveLength(1)
})

it('answers a missing page with an error the agent can read, without reporting it as a fault', async () => {
  stubFirecrawl({ markdown: '# Not found', metadata: { url: 'https://example.com/nope', statusCode: 404 } })
  const res = await post('web-fetch/fetch', { url: 'https://example.com/nope' })
  expect(res.status).toBe(502)
  expect(await res.json()).toEqual({ error: 'Firecrawl could not read this page: the site answered HTTP 404' })
  expect(captureException).not.toHaveBeenCalled()
})
