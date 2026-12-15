// @libsql-must-pass
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Hono } from 'hono'

vi.mock('@shared/lib/proxy/token-store', () => ({ validateProxyToken: vi.fn(async () => 'test-agent') }))
vi.mock('@shared/lib/services/platform-auth-service', () => ({ getPlatformAccessToken: async () => null }))
vi.mock('@shared/lib/error-reporting', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))

import { mutateSettings } from '@shared/lib/config/settings'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { getActiveWebProvider, resolveEffectiveWebVendor } from '@shared/lib/web-provider'
import webFetch from './web-fetch'
import webSearch from './web-search'

let handle: TestDatabase
let testDb: TestDatabase['db']
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))

beforeEach(async () => {
  for (const name of ['KEENABLE_API_KEY', 'YDC_API_KEY', 'PARALLEL_API_KEY', 'PLATFORM_TOKEN', 'EXA_API_KEY']) vi.stubEnv(name, '')
  handle = await createTestDatabase()
  testDb = handle.db
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await handle.close()
})

const auth = { 'Content-Type': 'application/json', Authorization: 'Bearer isolated-test-token' }

it('serves a saved keyless Keenable choice for search and fetch through the host routes with the operator policy applied', async () => {
  await mutateSettings((s) => {
    s.webProvider = 'keenable'
    s.apiKeys = {}
    s.webBlockedSites = ['blocked.test']
  })
  expect(await resolveEffectiveWebVendor()).toBe('keenable')
  expect((await getActiveWebProvider())?.fetch).toBeTypeOf('function')

  const urls: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    urls.push(url)
    expect(new Headers(init.headers).has('X-API-Key')).toBe(false)
    expect(new Headers(init.headers).get('X-Keenable-Title')).toBe('Gamut')
    const payload = url.endsWith('/search/public')
      ? { results: [
        { url: 'https://example.com/guide', title: 'Guide', snippet: 'Keyless search works through the host.' },
        { url: 'https://blocked.test/page', title: 'Blocked', snippet: 'Must not reach the agent' },
      ] }
      : { results: [{ url: 'https://example.com/guide', title: 'Guide', content: 'Full page text' }] }
    return new Response(JSON.stringify(payload), { headers: { 'Content-Type': 'application/json' } })
  }))

  const app = new Hono()
    .route('/api/x-agent/web-search', webSearch)
    .route('/api/x-agent/web-fetch', webFetch)
  const searchRes = await app.request('http://localhost/api/x-agent/web-search/search', {
    method: 'POST', headers: auth, body: JSON.stringify({ query: 'keyless search', numResults: 2 }),
  })
  expect(searchRes.status).toBe(200)
  const searchBody = await searchRes.json() as { hits: Array<{ url: string }>, warnings?: string[] }
  expect(searchBody.hits.map((hit) => hit.url)).toEqual(['https://example.com/guide'])
  expect(searchBody.warnings).toEqual(['1 result removed by your allowed-sites policy'])

  const fetchRes = await app.request('http://localhost/api/x-agent/web-fetch/fetch', {
    method: 'POST', headers: auth, body: JSON.stringify({ url: 'https://example.com/guide' }),
  })
  expect(fetchRes.status).toBe(200)
  expect(await fetchRes.json()).toMatchObject({ result: { url: 'https://example.com/guide', content: 'Full page text' } })
  expect(urls).toEqual(['https://api.keenable.ai/v1/search/public', 'https://api.keenable.ai/v1/fetch/public'])
})
