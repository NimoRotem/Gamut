import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@shared/lib/config/settings', () => ({ getSettings: vi.fn(async () => ({})) }))

import { ExaWebProvider } from './exa-web-provider'
import { PageUnreadableError } from './page-unreadable-error'

const MCP_URL = 'https://mcp.exa.ai/mcp?tools=web_search_advanced_exa,web_fetch_exa'
const PAGE_URL = 'https://example.com/guide'
const KEYLESS = { apiKeys: {} }
const provider = new ExaWebProvider()

type Rpc = { id: number; method: string; params?: { name: string; arguments: Record<string, unknown> } }
type Answer = (rpc: Rpc, callNumber: number) => Response | Promise<Response>

/** Exa's public MCP: the handshake always works, `call` answers tools/call. Returns every request, in order. */
function mockMcp(call: Answer, tools = ['web_search_advanced_exa', 'web_fetch_exa']) {
  const requests: Array<{ url: string; method: string; headers: Headers; params?: Rpc['params'] }> = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    if (init.method === 'DELETE') {
      requests.push({ url, method: 'DELETE', headers })
      return new Response(null, { status: 200 })
    }
    const rpc = JSON.parse(String(init.body)) as Rpc
    requests.push({ url, method: rpc.method, headers, params: rpc.params })
    if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 })
    if (rpc.method === 'tools/call') return call(rpc, calls(requests))
    const result = rpc.method === 'initialize' ? { protocolVersion: '2025-03-26' } : { tools: tools.map((name) => ({ name })) }
    return Response.json({ jsonrpc: '2.0', id: rpc.id, result }, { headers: { 'Mcp-Session-Id': 'test-session' } })
  }))
  return requests
}
const calls = (requests: Array<{ method: string }>) => requests.filter(({ method }) => method === 'tools/call').length
const reply = (text: string, extra: object = {}): Answer => (rpc) =>
  // Exa answers as an event stream.
  new Response(`event: message\ndata: ${JSON.stringify({ result: { content: [{ type: 'text', text }], ...extra }, jsonrpc: '2.0', id: rpc.id })}\n\n`, {
    headers: { 'Content-Type': 'text/event-stream' },
  })
const limited = (retryAfter?: string) => new Response(
  JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: "You've hit Exa's free MCP rate limit." } }),
  { status: 429, headers: retryAfter === undefined ? {} : { 'Retry-After': retryAfter } },
)
const searchReply = (results?: unknown[]) => reply(JSON.stringify({ requestId: 'r', ...(results ? { results } : {}) }))
const pageReply = (body: string) => reply(`# Guide\nURL: ${PAGE_URL}\nPublished: 2026-09-01\n\n${body}`)
const failure = (promise: Promise<unknown>) => promise.then(() => { throw new Error('expected a failure') }, (err: Error) => err)

beforeEach(() => {
  vi.stubEnv('EXA_API_KEY', '')
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('search without a key', () => {
  it('runs the filtered search on the public MCP without credentials, then closes the session', async () => {
    const requests = mockMcp(searchReply([
      { url: 'https://example.com/a', title: 'A', publishedDate: '2026-06-01T00:00:00.000Z', highlights: ['one', 'two'], text: 'unused' },
      { url: 'https://example.com/b', text: 'body text' },
    ]))
    expect(await provider.search('cats', {
      numResults: 100, includeDomains: ['example.com'], excludeDomains: ['old.example.com'],
      startPublishedDate: '2026-01-01', endPublishedDate: '2026-12-01T00:00:00Z',
    }, KEYLESS)).toEqual({ hits: [
      { url: 'https://example.com/a', title: 'A', publishedDate: '2026-06-01T00:00:00.000Z', snippet: 'one ... two' },
      { url: 'https://example.com/b', title: null, snippet: 'body text' },
    ] })
    expect(requests.map(({ method }) => method)).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'DELETE'])
    expect(requests[3].params).toEqual({ name: 'web_search_advanced_exa', arguments: {
      query: 'cats', numResults: 25, includeDomains: ['example.com'], excludeDomains: ['old.example.com'],
      startPublishedDate: '2026-01-01', endPublishedDate: '2026-12-01T00:00:00Z',
      enableHighlights: true, textMaxCharacters: 800,
    } })
    for (const { url, headers } of requests) {
      expect(url).toBe(MCP_URL)
      expect(headers.has('x-api-key') || headers.has('Authorization')).toBe(false)
      expect(headers.get('User-Agent')).toMatch(/^Gamut\//)
    }
  })

  it('sends no filter the agent did not ask for', async () => {
    const requests = mockMcp(searchReply())
    expect(await provider.search('cats', {}, KEYLESS)).toEqual({ hits: [] })
    expect(requests[3].params?.arguments).toEqual({ query: 'cats', numResults: 10, enableHighlights: true, textMaxCharacters: 800 })
  })

  it.each([
    ['a tool error', reply('web_search_advanced_exa error (500):\nupstream', { isError: true }), 'Exa search failed: web_search_advanced_exa error (500): upstream'],
    ['prose', reply('Title: A\nURL: https://example.com/a'), 'Exa sent a reply in an unexpected format'],
    ['another shape', reply('{"items":[]}'), 'Exa sent a reply in an unexpected format'],
  ])('fails with a readable reason instead of reporting no results: %s', async (_name, answer, message) => {
    mockMcp(answer)
    expect((await failure(provider.search('cats', {}, KEYLESS))).message).toBe(message)
  })

  it('says so when Exa stops offering the tool', async () => {
    mockMcp(searchReply(), ['web_search_exa'])
    await expect(provider.search('cats', {}, KEYLESS)).rejects.toThrow('Exa MCP did not advertise web_search_advanced_exa')
  })
})

describe('fetch without a key', () => {
  it('reads one page and stamps when', async () => {
    const requests = mockMcp(pageReply('The whole page.'))
    const before = Date.now()
    const { fetchedAt, ...page } = await provider.fetch(PAGE_URL, {}, KEYLESS)
    expect(page).toEqual({ url: PAGE_URL, title: 'Guide', publishedDate: '2026-09-01', content: 'The whole page.' })
    expect(Date.parse(fetchedAt)).toBeGreaterThanOrEqual(before)
    expect(requests[3].params).toEqual({ name: 'web_fetch_exa', arguments: { urls: [PAGE_URL], maxCharacters: 100_000 } })
    expect(requests.at(-1)?.method).toBe('DELETE')
  })

  it.each([[5_000, 5_000], [10_000_000, 100_000]])('asks for maxChars=%d as %d', async (maxChars, sent) => {
    const requests = mockMcp(pageReply('x'))
    await provider.fetch(PAGE_URL, { maxChars }, KEYLESS)
    expect(requests[3].params?.arguments.maxCharacters).toBe(sent)
  })

  it('tells the agent when the page goes on, for one call', async () => {
    // 13,000 characters of three bytes each: the limit is in bytes.
    const text = '字'.repeat(13_000)
    const requests = mockMcp(pageReply(`${text}\n\n[Showing characters 0 to 13000. Call web_fetch_exa with this URL and offset=13000 to read more.]`))
    expect((await provider.fetch(PAGE_URL, {}, KEYLESS)).content).toBe(
      `${text}\n\n[The page continues after these 13000 characters. Without an API key, Exa returns at most 40,000 bytes of a page.]`,
    )
    expect(calls(requests)).toBe(1)
  })

  it('adds nothing to a page cut to the length the agent asked for', async () => {
    mockMcp(pageReply('First part\n\n[Showing characters 0 to 10. Call web_fetch_exa with this URL and offset=10 to read more.]'))
    expect((await provider.fetch(PAGE_URL, { maxChars: 12 }, KEYLESS)).content).toBe('First part')
  })

  it.each([
    ['an unreachable page', reply(`Error fetching URL(s): ${PAGE_URL}: CRAWL_NOT_FOUND`, { isError: true }), 'Exa could not read this page (CRAWL_NOT_FOUND)'],
    ['no content', reply('No content found for the provided URL(s).'), 'Exa returned no content for this page'],
    ['a blank page', reply(`# Guide\nURL: ${PAGE_URL}`), 'Exa returned no content for this page'],
  ])('reports a page it cannot read as that, not as an empty page: %s', async (_name, answer, message) => {
    mockMcp(answer)
    const err = await failure(provider.fetch(PAGE_URL, {}, KEYLESS))
    expect(err).toBeInstanceOf(PageUnreadableError)
    expect(err.message).toBe(message)
  })

  it.each([
    ['a tool error', reply('web_fetch_exa error: timed out', { isError: true }), 'Exa page fetch failed: web_fetch_exa error: timed out'],
    ['a JSON-RPC error', (rpc: Rpc) => Response.json({ jsonrpc: '2.0', id: rpc.id, error: { code: -32603, message: 'Internal error' } }), 'Exa MCP error (-32603): Internal error'],
    ['text of another shape', reply('Here is your page'), 'Exa sent a reply in an unexpected format'],
  ])('reports a fault as one: %s', async (_name, answer, message) => {
    mockMcp(answer)
    const err = await failure(provider.fetch(PAGE_URL, {}, KEYLESS))
    expect(err).not.toBeInstanceOf(PageUnreadableError)
    expect(err.message).toBe(message)
  })
})

describe('limits without a key', () => {
  const LIMIT = /free usage limit without an API key was reached\. Add an Exa API key/

  it('waits out the per-second limit that parallel searches trip', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    // The shared transport retries once by itself, so the first two calls are one refusal.
    const requests = mockMcp((rpc, n) => (n <= 2 ? limited('1') : searchReply([{ url: 'https://example.com/a', title: 'A' }])(rpc, n)))
    const search = provider.search('cats', {}, KEYLESS)
    await vi.advanceTimersByTimeAsync(500 + 1_499)
    expect(calls(requests)).toBe(2)
    await vi.advanceTimersByTimeAsync(1)
    expect((await search).hits).toHaveLength(1)
    expect(calls(requests)).toBe(3)
  })

  it.each([['the daily limit', '40000'], ['a limit with no end given', undefined], ['an end given as a date', 'Wed, 09 Dec 2026 00:00:00 GMT']])(
    'does not wait for %s, and says a key lifts it', async (_name, retryAfter) => {
      const requests = mockMcp(() => limited(retryAfter))
      expect((await failure(provider.search('cats', {}, KEYLESS))).message).toMatch(LIMIT)
      expect(calls(requests)).toBe(2)
    })

  it('gives up in time when the per-second limit never clears', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
    const requests = mockMcp(() => limited('1'))
    const started = Date.now()
    const err = failure(provider.fetch(PAGE_URL, {}, KEYLESS)).then((e) => ({ message: e.message, after: Date.now() - started }))
    await vi.advanceTimersByTimeAsync(30_000)
    const { message, after } = await err
    expect(message).toMatch(LIMIT)
    expect(after).toBeLessThan(25_000)
    expect(calls(requests)).toBe(12)
  })

  it('recognises the limit reported inside a tool result', async () => {
    const requests = mockMcp(reply("You've hit Exa's free MCP rate limit.", { isError: true, _meta: { 'ai.exa/rateLimited': true } }))
    const err = await failure(provider.fetch(PAGE_URL, {}, KEYLESS))
    expect(err.message).toMatch(LIMIT)
    expect(err).not.toBeInstanceOf(PageUnreadableError)
    expect(calls(requests)).toBe(1)
  })

  it('explains the refusal of an IPv6 or proxied connection, without retrying', async () => {
    const fetchMock = vi.fn(async () => new Response('Forbidden', { status: 403 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(provider.search('cats', {}, KEYLESS)).rejects.toThrow(/HTTP 403.*direct IPv4 connection.*Add an Exa API key/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('answers before the cloud cuts the request at 30s', async () => {
    const timeouts: number[] = []
    const realTimeout = AbortSignal.timeout.bind(AbortSignal)
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => { timeouts.push(ms); return realTimeout(ms) })
    const requests = mockMcp(() => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')))
    await expect(provider.search('cats', {}, KEYLESS)).rejects.toThrow('Exa did not answer in time')
    expect(calls(requests)).toBe(1)
    expect(Math.max(...timeouts)).toBeLessThanOrEqual(25_000)
  })
})

describe('a configured key', () => {
  it.each([
    ['rejected', 401, 'settings'], ['out of credit', 402, 'settings'], ['forbidden', 403, 'settings'],
    ['over its limit', 429, 'settings'], ['rejected', 401, 'environment'],
  ])('that is %s (%d, from %s) fails with Exa’s answer and never goes keyless', async (_name, status, source) => {
    if (source === 'environment') vi.stubEnv('EXA_API_KEY', 'test-key')
    const settings = source === 'settings' ? { apiKeys: { exaApiKey: 'test-key' } } : KEYLESS
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response('{}', { status, headers: { 'Retry-After': '1' } }))
    vi.stubGlobal('fetch', fetchMock)
    expect((await failure(provider.search('cats', {}, settings))).message).toBe(`Exa request failed: ${status}`)
    expect((await failure(provider.fetch(PAGE_URL, {}, settings))).message).toBe(`Exa request failed: ${status}`)
    expect(new Set(fetchMock.mock.calls.map(([url]) => url))).toEqual(new Set(['https://api.exa.ai/search', 'https://api.exa.ai/contents']))
    for (const [, init] of fetchMock.mock.calls) expect(new Headers(init.headers).get('x-api-key')).toBe('test-key')
  })
})
