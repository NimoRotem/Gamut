import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { PageUnreadableError } from './page-unreadable-error'
import { ParallelWebProvider } from './parallel-web-provider'

let handle: TestDatabase
let testDb: TestDatabase['db']
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))

const provider = new ParallelWebProvider()
const defaultResults = [
  { url: 'https://example.com/a', title: 'A', excerpts: ['Useful excerpt'], publish_date: '2026-09-01' },
  { url: 'https://blocked.com/b', title: null, excerpts: ['Excluded'] },
]
let result: { results: Array<Record<string, unknown>> } = { results: defaultResults }

function mockMcp(options?: { sse?: boolean; error?: boolean; missingTool?: boolean; mismatchedId?: boolean }) {
  const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (init?.method === 'DELETE') return new Response(null, { status: 204 })
    const request = JSON.parse(String(init?.body))
    if (request.method === 'notifications/initialized') return new Response(null, { status: 202 })
    let rpcResult: unknown
    if (request.method === 'initialize') rpcResult = { protocolVersion: '2025-03-26' }
    if (request.method === 'tools/list') rpcResult = { tools: options?.missingTool ? [] : [{ name: 'web_search' }] }
    if (request.method === 'tools/call') rpcResult = { content: [{ type: 'text', text: JSON.stringify(result) }], isError: options?.error }
    const body = JSON.stringify({ jsonrpc: '2.0', id: options?.mismatchedId ? 999 : request.id, result: rpcResult })
    return new Response(options?.sse ? `event: message\ndata: ${body}\n\n` : body, {
      headers: { 'Content-Type': options?.sse ? 'text/event-stream' : 'application/json', 'Mcp-Session-Id': 'test-session' },
    })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

// The key getters read settings (empty here): a fresh test database per test.
beforeEach(async () => {
  handle = await createTestDatabase()
  testDb = handle.db
})
afterEach(async () => {
  vi.unstubAllGlobals(); vi.unstubAllEnvs(); result = { results: defaultResults }
  await handle.close()
})

it.each([false, true])('maps useful normalized hits over JSON/SSE (SSE=%s) without credentials', async (sse) => {
  vi.stubEnv('PARALLEL_API_KEY', 'inherited-test-key')
  const fetchMock = mockMcp({ sse })
  expect(await provider.search('current news', { numResults: 1 })).toEqual({ hits: [
    { url: 'https://example.com/a', title: 'A', snippet: 'Useful excerpt', publishedDate: '2026-09-01' },
  ] })
  expect(await provider.getEffectiveApiKey()).toBeUndefined()
  for (const [url, init] of fetchMock.mock.calls) {
    expect(url).toBe('https://search.parallel.ai/mcp')
    expect(new Headers(init?.headers).has('Authorization')).toBe(false)
    expect(new Headers(init?.headers).get('User-Agent')).toMatch(/^Gamut\//)
    expect(init?.signal).toBeInstanceOf(AbortSignal)
  }
  const requests = fetchMock.mock.calls.map(([, init]) => init)
  expect(requests[1]?.headers).toMatchObject({ 'Mcp-Session-Id': 'test-session', 'MCP-Protocol-Version': '2025-03-26' })
  expect(JSON.parse(String(requests[3]?.body)).params.arguments).toEqual({ objective: 'current news', search_queries: ['current news'] })
  expect(requests.at(-1)?.method).toBe('DELETE')
})

describe('filter contracts', () => {
  it('enforces domain and date constraints locally', async () => {
    mockMcp()
    const output = await provider.search('news', { includeDomains: ['example.com'], startPublishedDate: '2026-08-01' })
    expect(output.hits.map((hit) => hit.url)).toEqual(['https://example.com/a'])
    expect(output.warnings?.[0]).toMatch(/removed/)
  })
  it('treats a requested domain as that host or any subdomain', async () => {
    result = { results: [
      { url: 'https://docs.python.org/3/library/venv.html', excerpts: ['venv'] },
      { url: 'https://python.org/about', excerpts: ['about'] },
      { url: 'https://notpython.org/x', excerpts: ['lookalike'] },
      { url: 'https://en.wikipedia.org/wiki/Python', excerpts: ['wiki'] },
    ] }
    mockMcp()
    expect((await provider.search('python', { includeDomains: ['python.org'] })).hits.map((hit) => hit.url))
      .toEqual(['https://docs.python.org/3/library/venv.html', 'https://python.org/about'])
    mockMcp()
    expect((await provider.search('python', { excludeDomains: ['wikipedia.org', 'python.org'] })).hits.map((hit) => hit.url))
      .toEqual(['https://notpython.org/x'])
  })
  it('keeps undated results and treats a date-only end date as the whole day', async () => {
    result = { results: [
      { url: 'https://example.com/same-day', excerpts: ['a'], publish_date: '2026-09-01T18:30:00Z' },
      { url: 'https://example.com/undated', excerpts: ['b'] },
      { url: 'https://example.com/late', excerpts: ['c'], publish_date: '2026-09-02T00:00:01Z' },
    ] }
    mockMcp()
    const output = await provider.search('news', { endPublishedDate: '2026-09-01' })
    expect(output.hits.map((hit) => hit.url)).toEqual(['https://example.com/same-day', 'https://example.com/undated'])
  })
  it('does not fail the whole search on one non-http result URL', async () => {
    result = { results: [{ url: 'ftp://example.com/file', excerpts: ['x'] }, ...defaultResults] }
    mockMcp()
    expect((await provider.search('news', {})).hits.length).toBeGreaterThan(0)
  })
  it('honors exclusions even when the server returns an excluded URL', async () => {
    mockMcp()
    expect((await provider.search('news', { excludeDomains: ['example.com'] })).hits[0].url).toBe('https://blocked.com/b')
  })
})

it.each([{ error: true }, { missingTool: true }, { mismatchedId: true }])('fails loudly on MCP errors: %j', async (options) => {
  mockMcp(options)
  await expect(provider.search('news', {})).rejects.toThrow(/Parallel/)
})

it('does not retry an authentication error or use an inherited key', async () => {
  const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 401 }))
  vi.stubGlobal('fetch', fetchMock)
  await expect(provider.search('news', {})).rejects.toThrow('Parallel request failed: 401')
  expect(fetchMock).toHaveBeenCalledTimes(1)
})

describe('fetch', () => {
  const PAGE_URL = 'https://example.com/guide'
  const page = { url: PAGE_URL, title: 'Guide', excerpts: ['An excerpt'], full_content: '# Guide\n\nThe whole page.', publish_date: '2026-09-01' }
  const data = (body: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(body) }] })

  /** The handshake always works; `call` answers the web_fetch call. Returns every request made, in order. */
  function mockFetchTool(call: (rpc: { id: number }) => Response | Promise<Response>, tools = ['web_search', 'web_fetch']) {
    const requests: Array<{ method: string; headers: Headers; params?: unknown }> = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe('https://search.parallel.ai/mcp')
      const headers = new Headers(init.headers)
      if (init.method === 'DELETE') {
        requests.push({ method: 'DELETE', headers })
        return new Response(null, { status: 200 })
      }
      const rpc = JSON.parse(String(init.body))
      requests.push({ method: rpc.method, headers, params: rpc.params })
      if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (rpc.method === 'tools/call') return call(rpc)
      const reply = rpc.method === 'initialize' ? { protocolVersion: '2025-03-26' } : { tools: tools.map((name) => ({ name })) }
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result: reply }, { headers: { 'Mcp-Session-Id': 'test-session' } })
    }))
    return requests
  }
  const answer = (toolResult: unknown) => (rpc: { id: number }) => Response.json({ jsonrpc: '2.0', id: rpc.id, result: toolResult })
  const methods = (requests: Array<{ method: string }>) => requests.map((request) => request.method)

  it('asks for the full page without credentials and returns it, then closes the session', async () => {
    vi.stubEnv('PARALLEL_API_KEY', 'inherited-test-key')
    const requests = mockFetchTool(answer(data({ results: [page], errors: [] })))
    const before = Date.now()
    const { fetchedAt, ...doc } = await provider.fetch(PAGE_URL, {})
    expect(doc).toEqual({ url: PAGE_URL, title: 'Guide', content: '# Guide\n\nThe whole page.', publishedDate: '2026-09-01' })
    expect(Date.parse(fetchedAt)).toBeGreaterThanOrEqual(before)
    expect(methods(requests)).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'DELETE'])
    expect(requests[3].params).toEqual({ name: 'web_fetch', arguments: { urls: [PAGE_URL], full_content: true } })
    for (const { headers } of requests) expect(headers.has('Authorization')).toBe(false)
    for (const { headers } of requests.slice(1)) expect(headers.get('Mcp-Session-Id')).toBe('test-session')
  })

  it('prefers structured content, and reads a page with no title or date', async () => {
    mockFetchTool(answer({ ...data('ignored'), structuredContent: { results: [{ url: PAGE_URL, title: null, full_content: 'Body', publish_date: null }] } }))
    const doc = await provider.fetch(PAGE_URL, {})
    expect(doc).toEqual({ url: PAGE_URL, title: null, content: 'Body', fetchedAt: doc.fetchedAt })
  })

  it('cuts the content to maxChars, within the host bound', async () => {
    mockFetchTool(answer(data({ results: [{ ...page, full_content: 'x'.repeat(150_000) }] })))
    expect((await provider.fetch(PAGE_URL, { maxChars: 12 })).content).toBe('x'.repeat(12))
    expect((await provider.fetch(PAGE_URL, { maxChars: 10_000_000 })).content).toHaveLength(100_000)
  })

  it.each([
    ['a missing page', { results: [], errors: [{ url: PAGE_URL, error_type: 'http_error', http_status_code: 404, content: null }] }, 'Parallel could not read this page (http_error, HTTP 404)'],
    ['an unreachable host', { results: [], errors: [{ url: PAGE_URL, error_type: 'connect_error', http_status_code: null, content: null }] }, 'Parallel could not read this page (connect_error)'],
    ['no result at all', { results: [], errors: [] }, 'Parallel returned no content for this page'],
    ['a blank page', { results: [{ ...page, full_content: ' \n' }] }, 'Parallel returned no content for this page'],
    ['excerpts only', { results: [{ ...page, full_content: null }] }, 'Parallel returned no content for this page'],
  ])('says so instead of returning an empty page: %s', async (_name, body, message) => {
    const requests = mockFetchTool(answer(data(body)))
    const err = await provider.fetch(PAGE_URL, {}).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PageUnreadableError)
    expect((err as Error).message).toBe(message)
    expect(methods(requests).at(-1)).toBe('DELETE')
  })

  it.each([
    ['a tool error', answer({ isError: true, content: [{ type: 'text', text: 'Upstream\nunavailable' }] }), 'Parallel page fetch failed: Upstream unavailable'],
    ['a JSON-RPC error', (rpc: { id: number }) => Response.json({ jsonrpc: '2.0', id: rpc.id, error: { code: -32000, message: 'Too many requests' } }), 'Parallel MCP error (-32000): Too many requests'],
    ['a JSON-RPC error with no id', () => Response.json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } }), 'Parallel MCP error (-32603): Internal error'],
    ['a result without content', answer({}), 'Parallel sent a reply in an unexpected format'],
    ['text that is not JSON', answer({ content: [{ type: 'text', text: 'Plain words' }] }), 'Parallel sent a reply in an unexpected format'],
    ['data of another shape', answer(data({ pages: [] })), 'Parallel sent a reply in an unexpected format'],
  ])('gives the agent a readable reason once, and closes the session: %s', async (_name, call, message) => {
    const requests = mockFetchTool(call)
    const err = await provider.fetch(PAGE_URL, {}).catch((e: unknown) => e)
    expect((err as Error).message).toBe(message)
    expect(err).not.toBeInstanceOf(PageUnreadableError)
    expect(methods(requests).filter((method) => method === 'tools/call')).toHaveLength(1)
    expect(methods(requests).at(-1)).toBe('DELETE')
  })

  it('does not call a tool the server no longer offers', async () => {
    const requests = mockFetchTool(answer(data({ results: [page] })), ['web_search'])
    await expect(provider.fetch(PAGE_URL, {})).rejects.toThrow('Parallel MCP did not advertise web_fetch')
    expect(methods(requests)).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'DELETE'])
  })

  it('explains the free usage limit after one retry', async () => {
    const requests = mockFetchTool(() => new Response(null, { status: 429 }))
    await expect(provider.fetch(PAGE_URL, {})).rejects.toThrow(/free usage limit was reached \(HTTP 429\).*pick a different provider/)
    expect(methods(requests).filter((method) => method === 'tools/call')).toHaveLength(2)
  })

  it('recovers when the retry works', async () => {
    let calls = 0
    mockFetchTool((rpc) => (++calls === 1 ? new Response(null, { status: 503 }) : answer(data({ results: [page] }))(rpc)))
    expect((await provider.fetch(PAGE_URL, {})).content).toContain('The whole page.')
  })

  it('answers before the cloud cuts the request at 30s: one budget for every request, no retry once it is spent', async () => {
    const timeouts: number[] = []
    const realTimeout = AbortSignal.timeout.bind(AbortSignal)
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => { timeouts.push(ms); return realTimeout(ms) })
    const requests = mockFetchTool(() => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')))
    await expect(provider.fetch(PAGE_URL, {})).rejects.toThrow('Parallel did not answer in time')
    timeoutSpy.mockRestore()
    expect(methods(requests)).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'DELETE'])
    const [close, ...work] = [...timeouts].reverse()
    expect(Math.max(...work)).toBeLessThanOrEqual(25_000)
    // A page Parallel loads live can take longer than the shared 15s request timeout.
    expect(work[0]).toBeGreaterThan(15_000)
    expect(close).toBeLessThanOrEqual(1_000)
  })
})
