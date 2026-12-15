import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { APP_VERSION } from '../config/version'
import { FirecrawlWebProvider } from './firecrawl-web-provider'
import { PageUnreadableError } from './page-unreadable-error'

const provider = new FirecrawlWebProvider()
const keyless = { apiKeys: {} }
const keyed = { apiKeys: { firecrawlApiKey: 'fc-test' } }

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

/** Answers each request with the next reply; the last one repeats. */
function mockFetch(...replies: Array<() => Response>) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
    replies[Math.min(fetchMock.mock.calls.length, replies.length) - 1]())
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function sent(fetchMock: ReturnType<typeof mockFetch>, call = 0) {
  const [url, init] = fetchMock.mock.calls[call]
  return { url, method: init?.method, headers: new Headers(init?.headers), body: init?.body ? JSON.parse(String(init.body)) : undefined }
}

const results = (...urls: string[]) => ({ success: true, data: { web: urls.map((url) => ({ url, title: 'T', description: 'D' })) } })

function page(metadata: Record<string, unknown> = {}, markdown: unknown = '# Guide') {
  return { success: true, data: { markdown, metadata: { url: 'https://example.com/guide', statusCode: 200, title: 'Guide', ...metadata } } }
}

beforeEach(() => {
  vi.stubEnv('FIRECRAWL_API_KEY', '')
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('credentials', () => {
  it('sends no Authorization header without a key, which is what grants keyless access', async () => {
    const fetchMock = mockFetch(() => reply(results()))
    await provider.search('q', {}, keyless)
    const { url, method, headers } = sent(fetchMock)
    expect([method, url]).toEqual(['POST', 'https://api.firecrawl.dev/v2/search'])
    expect(headers.has('Authorization')).toBe(false)
    expect(headers.get('User-Agent')).toBe(`Gamut/${APP_VERSION}`)
  })

  it('uses a saved key over FIRECRAWL_API_KEY, and the variable when none is saved', async () => {
    vi.stubEnv('FIRECRAWL_API_KEY', 'fc-env')
    const fetchMock = mockFetch(() => reply(page()))
    await provider.fetch('https://example.com/guide', {}, keyed)
    await provider.fetch('https://example.com/guide', {}, keyless)
    expect(sent(fetchMock, 0).headers.get('Authorization')).toBe('Bearer fc-test')
    expect(sent(fetchMock, 1).headers.get('Authorization')).toBe('Bearer fc-env')
  })

  it('fails on a rejected key with one request: no retry, and no keyless attempt', async () => {
    const fetchMock = mockFetch(() => reply({ success: false, error: 'Unauthorized: Invalid token' }, 401))
    await expect(provider.search('q', {}, keyed)).rejects.toThrow('Firecrawl rejected the configured API key (HTTP 401)')
    await expect(provider.fetch('https://example.com/', {}, keyed)).rejects.toThrow('rejected the configured API key')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(sent(fetchMock, 0).headers.get('Authorization')).toBe('Bearer fc-test')
    expect(sent(fetchMock, 1).headers.get('Authorization')).toBe('Bearer fc-test')
  })

  it('checks a key against the credit balance, which spends nothing', async () => {
    const fetchMock = mockFetch(() => reply({ success: true, data: { remainingCredits: 0 } }))
    expect(await provider.validateKey('fc-new')).toEqual({ valid: true })
    const { url, method, headers } = sent(fetchMock)
    expect([method ?? 'GET', url]).toEqual(['GET', 'https://api.firecrawl.dev/v2/team/credit-usage'])
    expect(headers.get('Authorization')).toBe('Bearer fc-new')

    mockFetch(() => reply({ success: false, error: 'Unauthorized: Invalid token' }, 401))
    expect(await provider.validateKey('fc-bad')).toEqual({ valid: false, error: 'Invalid API key' })
    expect(await provider.validateKey('  ')).toEqual({ valid: false, error: 'API key is required' })
  })
})

describe('search', () => {
  it('maps hits and sends the clamped count', async () => {
    const fetchMock = mockFetch(() => reply({ success: true, data: { web: [
      { url: 'https://example.com/a', title: 'A', description: 'Matching passage', position: 1 },
      { url: 'https://example.com/b' },
    ] }, creditsUsed: 2 }))
    expect(await provider.search('q', { numResults: 100 }, keyless)).toEqual({ hits: [
      { url: 'https://example.com/a', title: 'A', snippet: 'Matching passage' },
      { url: 'https://example.com/b', title: null, snippet: '' },
    ] })
    expect(sent(fetchMock).body).toEqual({ query: 'q', limit: 25, timeout: 20_000 })
  })

  it('searches inside the requested domains and applies the exclusions to what comes back', async () => {
    const fetchMock = mockFetch(() => reply(results(
      'https://docs.python.org/3/', 'https://wiki.python.org/x', 'https://nodejs.org/en', 'https://notpython.org/',
    )))
    const res = await provider.search('q', {
      includeDomains: ['python.org', '*.nodejs.org'], excludeDomains: ['wiki.python.org'],
    }, keyless)
    // Firecrawl refuses a request with both lists.
    expect(sent(fetchMock).body).toEqual({ query: 'q', limit: 10, includeDomains: ['python.org', 'nodejs.org'], timeout: 20_000 })
    // `*.nodejs.org` asks for subdomains only.
    expect(res.hits.map((hit) => hit.url)).toEqual(['https://docs.python.org/3/'])
    expect(res.warnings).toEqual(['Results outside the requested domains were removed.'])
  })

  it('keeps a wildcard exclusion local, so the apex stays', async () => {
    const fetchMock = mockFetch(() => reply(results('https://python.org/', 'https://docs.python.org/3/', 'https://sub.example.com/')))
    const res = await provider.search('q', { excludeDomains: ['*.python.org', 'example.com'] }, keyless)
    expect(sent(fetchMock).body).toEqual({ query: 'q', limit: 10, excludeDomains: ['example.com'], timeout: 20_000 })
    expect(res.hits.map((hit) => hit.url)).toEqual(['https://python.org/'])
  })

  it.each([
    [{ startPublishedDate: '2026-01-05', endPublishedDate: '2026-06-30T23:00:00Z' }, 'cdr:1,cd_min:01/05/2026,cd_max:06/30/2026'],
    [{ startPublishedDate: '2026-01-05' }, 'cdr:1,cd_min:01/05/2026'],
    [{ endPublishedDate: '2026-06-30' }, 'cdr:1,cd_max:06/30/2026'],
  ])('sends the publication dates %j as a day range', async (dates, tbs) => {
    const fetchMock = mockFetch(() => reply(results()))
    await provider.search('q', dates, keyless)
    expect(sent(fetchMock).body.tbs).toBe(tbs)
  })

  it.each([
    { startPublishedDate: 'last week' },
    { startPublishedDate: '2026-06-01', endPublishedDate: '2026-01-01' },
  ])('refuses the date filter %j before spending a request', async (dates) => {
    const fetchMock = mockFetch(() => reply(results()))
    await expect(provider.search('q', dates, keyless)).rejects.toThrow('Invalid Firecrawl search publication date filter')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('gives the reason for a refused request, not only the status', async () => {
    mockFetch(() => reply({ success: false, error: 'Invalid request body', details: [{ path: ['includeDomains', 0], message: 'Domain must be a valid hostname without protocol or path' }] }, 400))
    await expect(provider.search('q', { includeDomains: ['https://python.org/x'] }, keyless))
      .rejects.toThrow('Firecrawl request failed: 400: Domain must be a valid hostname without protocol or path')
  })

  it('rejects a malformed reply instead of reporting no results', async () => {
    mockFetch(() => reply({ success: true, data: {} }))
    await expect(provider.search('q', {}, keyless)).rejects.toThrow('Firecrawl sent a reply in an unexpected format')
  })
})

describe('fetch', () => {
  it('returns the page at the URL redirects ended on', async () => {
    const fetchMock = mockFetch(() => reply(page({
      url: 'https://example.com/guide', sourceURL: 'http://example.com/old',
      favicon: 'https://example.com/icon.png', publishedTime: '2026-03-04T05:06:07+00:00',
    })))
    const res = await provider.fetch('http://example.com/old', {}, keyless)
    expect(res).toEqual({
      url: 'https://example.com/guide', title: 'Guide', content: '# Guide',
      favicon: 'https://example.com/icon.png', publishedDate: '2026-03-04T05:06:07.000Z', fetchedAt: expect.any(String),
    })
    expect(Number.isFinite(Date.parse(res.fetchedAt))).toBe(true)
    const { url, body } = sent(fetchMock)
    expect(url).toBe('https://api.firecrawl.dev/v2/scrape')
    expect(body).toEqual({
      url: 'http://example.com/old', formats: ['markdown'], onlyMainContent: true,
      parsers: [{ type: 'pdf', maxPages: 50 }, 'image'], maxAge: 3_600_000, storeInCache: false, timeout: 20_000,
    })
  })

  it('cuts the content to the requested length', async () => {
    mockFetch(() => reply(page({}, 'x'.repeat(500))))
    expect((await provider.fetch('https://example.com/guide', { maxChars: 100 }, keyless)).content).toHaveLength(100)
  })

  it('says when only part of a PDF was read', async () => {
    mockFetch(() => reply(page({ numPages: 50, totalPages: 400 }, 'Chapter 1')))
    expect((await provider.fetch('https://example.com/a.pdf', {}, keyless)).content).toBe('[First 50 of 400 pages]\n\nChapter 1')
    mockFetch(() => reply(page({ numPages: 12, totalPages: 12 }, 'Chapter 1')))
    expect((await provider.fetch('https://example.com/a.pdf', {}, keyless)).content).toBe('Chapter 1')
  })

  it('survives odd metadata, which the page writes', async () => {
    mockFetch(() => reply(page({ title: ['First', 'Second'], favicon: 'data:,', publishedTime: 'yesterday' })))
    expect(await provider.fetch('https://example.com/guide', {}, keyless)).toEqual({
      url: 'https://example.com/guide', title: 'First', content: '# Guide', fetchedAt: expect.any(String),
    })
    mockFetch(() => reply(page({ title: { a: 1 }, publishedTime: 7 })))
    expect((await provider.fetch('https://example.com/guide', {}, keyless)).title).toBeNull()
  })

  it.each([
    ['an error page, which Firecrawl returns as a success', () => reply(page({ statusCode: 404 }, '# Not found')), 'the site answered HTTP 404'],
    ['an empty page', () => reply(page({}, '  \n')), 'Firecrawl returned no content for this page'],
    ['no markdown', () => reply(page({}, null)), 'Firecrawl returned no content for this page'],
    ['an unknown host, which comes with HTTP 200', () => reply({ success: false, code: 'SCRAPE_DNS_RESOLUTION_ERROR', error: 'DNS resolution failed for hostname "nope.test".' }), 'could not read this page: DNS resolution failed'],
    ['a page that failed on every attempt', () => reply({ success: false, code: 'SCRAPE_ALL_ENGINES_FAILED', error: 'All scraping engines failed' }, 500), 'could not read this page: All scraping engines failed'],
    ['a page that took too long', () => reply({ success: false, code: 'SCRAPE_TIMEOUT', error: 'The scrape operation timed out' }, 408), 'could not read this page: The scrape operation timed out'],
    ['a site Firecrawl does not read', () => reply({ success: false, code: 'UNSUPPORTED_SITE', error: 'We do not support this site' }, 403), 'could not read this page: We do not support this site'],
    ['a URL it cannot reach', () => reply({ success: false, code: 'BAD_REQUEST', error: 'URL must have a valid top-level domain or be an IP address' }, 400), 'URL must have a valid top-level domain'],
  ])('reports %s as an unreadable page, after one request', async (_name, response, message) => {
    const fetchMock = mockFetch(response)
    const failure = await provider.fetch('https://example.com/guide', {}, keyless).catch((err: unknown) => err)
    expect(failure).toBeInstanceOf(PageUnreadableError)
    expect((failure as Error).message).toContain(message)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('rejects a reply without the final URL, which the allowed-sites recheck needs', async () => {
    mockFetch(() => reply({ success: true, data: { markdown: 'x', metadata: { statusCode: 200 } } }))
    await expect(provider.fetch('https://example.com/', {}, keyless)).rejects.toThrow('unexpected format')
  })
})

describe('limits and faults', () => {
  const calls = {
    search: (settings: typeof keyless) => provider.search('q', {}, settings),
    fetch: (settings: typeof keyless) => provider.fetch('https://example.com/', {}, settings),
  }

  // The keyless limit's reply as Firecrawl sent it on 2026-12-09 at 13:58 UTC: its reset was ~02:21 UTC, not 00:00.
  const keylessLimit = () => new Response(JSON.stringify({
    success: false,
    error: "You've hit Firecrawl's keyless free tier rate limit. To continue now, create a free API key at https://firecrawl.dev/k/abc\n\nThen authenticate with:\nAuthorization: Bearer YOUR_API_KEY",
    reason: 'credits',
    retry_after_seconds: 44583,
    signup_url: 'https://firecrawl.dev/k/abc',
  }), { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '44583' } })

  it.each(['search', 'fetch'] as const)('explains the free daily limit on %s, with when Firecrawl says it resets, and does not retry it', async (operation) => {
    const fetchMock = mockFetch(keylessLimit)
    const message = await calls[operation](keyless).then(() => '', (err: Error) => err.message)
    expect(message).toMatch(/^Firecrawl's free daily limit for use without an API key was reached \(HTTP 429\): You've hit Firecrawl's keyless free tier rate limit\./)
    expect(message).toMatch(/YOUR_API_KEY\. It resets in about 12 hours\. A Firecrawl API key, added under the Web provider setting in Settings, lifts it\.$/)
    expect(message).not.toContain('00:00 UTC')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not call a per-minute rate limit the daily one', async () => {
    const fetchMock = mockFetch(() => new Response(JSON.stringify({ success: false, error: 'Rate limit exceeded. Retry in 10s.' }), {
      status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '10' },
    }))
    await expect(provider.search('q', {}, keyless)).rejects.toThrow(
      "Firecrawl's rate limit for use without an API key was reached (HTTP 429): Rate limit exceeded. Retry in 10s. It resets in 10 seconds. "
      + 'A Firecrawl API key, added under the Web provider setting in Settings, raises it.')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not tell an account with a key that a key would help', async () => {
    mockFetch(() => reply({ success: false, error: 'Rate limit exceeded' }, 429))
    expect(await provider.search('q', {}, keyed).then(() => '', (err: Error) => err.message))
      .toBe("The Firecrawl account's rate limit was reached (HTTP 429): Rate limit exceeded.")
    mockFetch(() => reply({ success: false, error: 'Insufficient credits' }, 402))
    await expect(provider.search('q', {}, keyed)).rejects.toThrow('The Firecrawl account is out of credits (HTTP 402)')
  })

  it('copes with an error body that is not JSON', async () => {
    mockFetch(() => new Response('<html>slow down</html>', { status: 429 }))
    expect(await provider.search('q', {}, keyless).then(() => '', (err: Error) => err.message)).toBe(
      "Firecrawl's rate limit for use without an API key was reached (HTTP 429). "
      + 'A Firecrawl API key, added under the Web provider setting in Settings, raises it.')
  })

  it("retries a fault on Firecrawl's side once", async () => {
    const recovered = mockFetch(() => reply({ success: false, code: 'UNKNOWN_ERROR', error: 'oops' }, 500), () => reply(page()))
    expect((await provider.fetch('https://example.com/guide', {}, keyless)).title).toBe('Guide')
    expect(recovered).toHaveBeenCalledTimes(2)

    const down = mockFetch(() => new Response('bad gateway', { status: 502 }))
    await expect(provider.fetch('https://example.com/guide', {}, keyless)).rejects.toThrow('Firecrawl request failed: 502')
    expect(down).toHaveBeenCalledTimes(2)
  })

  it.each(['search', 'fetch'] as const)('gives up on %s before the 30s at which the cloud cuts the agent off, retry included', async (operation) => {
    const timeouts: number[] = []
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      timeouts.push(ms)
      return new AbortController().signal
    })
    vi.useFakeTimers()
    // The first attempt fails after 10s; whatever is left is all the second one gets.
    vi.stubGlobal('fetch', vi.fn(async () => {
      vi.advanceTimersByTime(10_000)
      return new Response(null, { status: 503 })
    }))
    const outcome = calls[operation](keyless).catch((err: Error) => err.message)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await outcome).toBe('Firecrawl request failed: 503')
    expect(timeouts).toEqual([25_000, 14_500])
  })
})
