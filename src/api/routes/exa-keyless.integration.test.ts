// @libsql-must-pass
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Hono } from 'hono'

vi.mock('@shared/lib/proxy/token-store', () => ({ validateProxyToken: vi.fn(async () => 'test-agent') }))
vi.mock('@shared/lib/services/platform-auth-service', () => ({ getPlatformAccessToken: async () => null }))
vi.mock('@shared/lib/error-reporting', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))

import { mutateSettings } from '@shared/lib/config/settings'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { resolveEffectiveWebVendor } from '@shared/lib/web-provider'
import webFetch from './web-fetch'
import webSearch from './web-search'

let handle: TestDatabase
let testDb: TestDatabase['db']
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))

beforeEach(async () => {
  for (const name of ['EXA_API_KEY', 'PLATFORM_TOKEN']) vi.stubEnv(name, '')
  handle = await createTestDatabase()
  testDb = handle.db
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await handle.close()
})

it('serves search and page reading without a key, applies the operator policy, and uses a key once one is saved', async () => {
  await mutateSettings((s) => {
    s.webProvider = 'exa'
    s.apiKeys = {}
    s.webBlockedSites = ['blocked.test']
  })
  expect(await resolveEffectiveWebVendor()).toBe('exa')

  const asked: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    if (input === 'https://api.exa.ai/search') {
      asked.push(`keyed search as ${headers.get('x-api-key')}`)
      return Response.json({ results: [{ url: 'https://example.com/keyed', title: 'Keyed', highlights: ['From the API'] }] })
    }
    expect(new URL(input).host).toBe('mcp.exa.ai')
    expect(headers.has('x-api-key') || headers.has('Authorization')).toBe(false)
    const rpc = JSON.parse(String(init.body))
    if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 })
    let result: unknown = rpc.method === 'initialize'
      ? { protocolVersion: '2025-03-26' }
      : { tools: [{ name: 'web_search_advanced_exa' }, { name: 'web_fetch_exa' }] }
    if (rpc.method === 'tools/call' && rpc.params.name === 'web_search_advanced_exa') {
      asked.push(`keyless search: ${rpc.params.arguments.query}`)
      result = { content: [{ type: 'text', text: JSON.stringify({ requestId: 'r', results: [
        { url: 'https://example.com/guide', title: 'Guide', highlights: ['Keyless search works through the host.'] },
        { url: 'https://blocked.test/page', title: 'Blocked', highlights: ['Must not reach the agent'] },
      ] }) }] }
    } else if (rpc.method === 'tools/call') {
      const [page] = rpc.params.arguments.urls as string[]
      asked.push(`keyless page: ${page}`)
      result = page.endsWith('/missing')
        ? { isError: true, content: [{ type: 'text', text: `Error fetching URL(s): ${page}: CRAWL_NOT_FOUND` }] }
        : { content: [{ type: 'text', text: `# Guide\nURL: ${page}\n\nThe whole page.` }] }
    }
    return Response.json({ jsonrpc: '2.0', id: rpc.id, result })
  }))

  const app = new Hono().route('/api/x-agent/web-search', webSearch).route('/api/x-agent/web-fetch', webFetch)
  const post = async (path: string, body: unknown) => {
    const res = await app.request(`http://localhost/api/x-agent/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer isolated-test-token' },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: await res.json() }
  }

  expect(await post('web-search/search', { query: 'guide' })).toEqual({ status: 200, body: {
    hits: [{ url: 'https://example.com/guide', title: 'Guide', snippet: 'Keyless search works through the host.' }],
    warnings: ['1 result removed by your allowed-sites policy'],
  } })
  expect(await post('web-fetch/fetch', { url: 'https://example.com/guide' })).toMatchObject({
    status: 200, body: { result: { url: 'https://example.com/guide', title: 'Guide', content: 'The whole page.' } },
  })
  expect(await post('web-fetch/fetch', { url: 'https://example.com/missing' })).toEqual({
    status: 502, body: { error: 'Exa could not read this page (CRAWL_NOT_FOUND)' },
  })
  // A blocked URL is never sent to Exa.
  expect((await post('web-fetch/fetch', { url: 'https://blocked.test/page' })).status).toBe(403)

  await mutateSettings((s) => {
    s.apiKeys = { exaApiKey: 'saved-key' }
  })
  expect((await post('web-search/search', { query: 'guide' })).body).toMatchObject({ hits: [{ url: 'https://example.com/keyed' }] })
  expect(asked).toEqual([
    'keyless search: guide', 'keyless page: https://example.com/guide', 'keyless page: https://example.com/missing',
    'keyed search as saved-key',
  ])
})
