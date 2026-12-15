import { afterEach, describe, expect, it, vi } from 'vitest'
import { APP_VERSION } from '../config/version'
import { KeenableWebProvider } from './keenable-web-provider'
import { PageUnreadableError } from './page-unreadable-error'

const provider = new KeenableWebProvider()
const keyless = { apiKeys: {} }
const keyed = { apiKeys: { keenableApiKey: 'kn-test' } }

function mockFetch(body: unknown, status = 200) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function hits(...urls: string[]) {
  return { results: urls.map((url) => ({ url, title: url, snippet: 's' })) }
}

function sent(fetchMock: ReturnType<typeof mockFetch>, call = 0) {
  const [url, init] = fetchMock.mock.calls[call]
  return { url, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('KeenableWebProvider.search', () => {
  it('searches keyless through the public endpoint with an app title and maps hits', async () => {
    vi.stubEnv('KEENABLE_API_KEY', '')
    const fetchMock = mockFetch({ query: 'q', mode: 'pro', results: [
      { url: 'https://example.com/a', title: 'A', snippet: 'Useful excerpt', description: '', published_at: '2026-11-02T00:00:00Z' },
      { url: 'https://example.com/b', title: null, snippet: '', description: 'Fallback description', published_at: null },
    ] })
    expect(await provider.search('q', { numResults: 2 }, keyless)).toEqual({ hits: [
      { url: 'https://example.com/a', title: 'A', snippet: 'Useful excerpt', publishedDate: '2026-11-02T00:00:00Z' },
      { url: 'https://example.com/b', title: null, snippet: 'Fallback description' },
    ] })
    const { url, headers, body } = sent(fetchMock)
    expect(url).toBe('https://api.keenable.ai/v1/search/public')
    expect(headers.get('X-Keenable-Title')).toBe('Gamut')
    expect(headers.has('X-API-Key')).toBe(false)
    expect(headers.get('User-Agent')).toBe(`Gamut/${APP_VERSION}`)
    expect(body).toEqual({ query: 'q', max_results: 2, snippet_max_length: 800, disable_cards: true })
  })

  it('uses the key endpoint and header when a key is saved', async () => {
    const fetchMock = mockFetch({ results: [] })
    await provider.search('q', {}, keyed)
    const { url, headers, body } = sent(fetchMock)
    expect(url).toBe('https://api.keenable.ai/v1/search')
    expect(headers.get('X-API-Key')).toBe('kn-test')
    expect(headers.has('X-Keenable-Title')).toBe(false)
    expect(body.max_results).toBe(10)
  })

  it('reads the key from KEENABLE_API_KEY when settings have none', async () => {
    vi.stubEnv('KEENABLE_API_KEY', 'kn-env')
    const fetchMock = mockFetch({ results: [] })
    await provider.search('q', {}, keyless)
    expect(sent(fetchMock).headers.get('X-API-Key')).toBe('kn-env')
  })

  it('sends one requested domain as site, plus exclusions and date bounds', async () => {
    const fetchMock = mockFetch({ results: [] })
    await provider.search('q', {
      numResults: 100,
      includeDomains: ['*.python.org'],
      excludeDomains: ['wiki.python.org', '*.mail.python.org'],
      startPublishedDate: '2026-01-01',
      endPublishedDate: '2026-06-30T00:00:00Z',
    }, keyed)
    expect(sent(fetchMock).body).toEqual({
      query: 'q',
      max_results: 25,
      snippet_max_length: 800,
      disable_cards: true,
      site: 'python.org',
      exclude_domains: ['wiki.python.org'],
      published_after: '2026-01-01',
      published_before: '2026-06-30T00:00:00Z',
    })
  })

  it('narrows several domains with site: operators and keeps only those hosts and subdomains', async () => {
    const fetchMock = mockFetch(hits(
      'https://docs.python.org/3/', 'https://other.test/x', 'https://nodejs.org/en', 'https://x.mail.python.org/',
    ))
    const res = await provider.search('q', {
      includeDomains: ['python.org', 'nodejs.org'],
      excludeDomains: ['*.mail.python.org'],
    }, keyed)
    const { body } = sent(fetchMock)
    expect(body.query).toBe('q (site:python.org OR site:nodejs.org)')
    expect(body.site).toBeUndefined()
    expect(body.exclude_domains).toBeUndefined()
    expect(res.hits.map((hit) => hit.url)).toEqual(['https://docs.python.org/3/', 'https://nodejs.org/en'])
    expect(res.warnings).toEqual(['Results outside the requested domains were removed.'])
  })

  it('reads a www. or path domain as its host and matches the path here', async () => {
    const fetchMock = mockFetch(hits(
      'https://github.com/microsoft/TypeScript', 'https://github.com/microsoftdocs/x', 'https://github.com/other/y',
      'https://www.github.com/Microsoft/vscode',
    ))
    const res = await provider.search('q', { numResults: 5, includeDomains: ['https://www.GitHub.com/microsoft/'] }, keyed)
    const { body } = sent(fetchMock)
    expect(body.site).toBe('github.com')
    expect(body.query).toBe('q')
    expect(body.max_results).toBe(25)
    expect(res.hits.map((hit) => hit.url)).toEqual([
      'https://github.com/microsoft/TypeScript', 'https://www.github.com/Microsoft/vscode',
    ])
  })

  it('sends only bare hosts as exclusions and applies paths and patterns here', async () => {
    const fetchMock = mockFetch(hits(
      'https://github.com/kubernetes/kubernetes', 'https://github.com/other/x', 'https://example.com/a',
      'https://localhost/b',
    ))
    const res = await provider.search('q', {
      excludeDomains: ['github.com/kubernetes', 'Example.com', 'localhost', 'www.example.com'],
    }, keyed)
    expect(sent(fetchMock).body.exclude_domains).toEqual(['example.com'])
    expect(res.hits.map((hit) => hit.url)).toEqual(['https://github.com/other/x'])
  })

  it('filters here alone past ten requested hosts', async () => {
    const domains = Array.from({ length: 11 }, (_, i) => `site${i}.test`)
    const fetchMock = mockFetch(hits('https://site3.test/a', 'https://elsewhere.test/b'))
    const res = await provider.search('q', { includeDomains: domains }, keyed)
    expect(sent(fetchMock).body).toMatchObject({ query: 'q', max_results: 25 })
    expect(res.hits.map((hit) => hit.url)).toEqual(['https://site3.test/a'])
  })

  it('does not retry a rejected key and says where to fix it', async () => {
    const fetchMock = mockFetch({ error: 'Unauthorized', type: 'authentication_error', code: 'invalid_api_key', message: 'Invalid API key.', retryable: false }, 401)
    await expect(provider.search('q', {}, keyed)).rejects.toThrow(
      'Keenable request failed (HTTP 401): Invalid API key. Ask the user to check the Keenable API key under the Web provider setting in Settings.',
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('stops at the keyless hourly limit instead of retrying, and says what the user can do', async () => {
    const fetchMock = mockFetch({
      error: 'Rate limit exceeded', type: 'rate_limit_error', code: 'public_rate_limit_hourly',
      message: 'This IP address used its 1000 keyless requests for this hour.', retryable: true,
      retry_after_seconds: 1800, limit: { resets_at: '2026-12-09T15:00:00.000Z' },
    }, 429)
    const err = await provider.search('q', {}, keyless).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toMatch(/^Keenable request failed \(HTTP 429\): This IP address used its 1000 keyless requests/)
    expect((err as Error).message).toMatch(/add a Keenable API key, or to pick a different provider/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('retries once when Keenable says a short wait helps', async () => {
    const fetchMock = mockFetch({ error: 'Rate limit exceeded', code: 'rate_limit_per_second', message: 'Too many requests.', retryable: true, retry_after_seconds: 1 }, 429)
    await expect(provider.search('q', {}, keyed)).rejects.toThrow('Keenable request failed (HTTP 429): Too many requests.')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not retry a 5xx Keenable marks final', async () => {
    const fetchMock = mockFetch({ error: 'Internal error', code: 'select_timeout', message: 'Search timed out.', retryable: false }, 504)
    await expect(provider.search('q', {}, keyed)).rejects.toThrow('Keenable request failed (HTTP 504): Search timed out.')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('falls back to the status for an error page that is not Keenable JSON', async () => {
    const fetchMock = vi.fn(async () => new Response('<html>Bad gateway</html>', { status: 502 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(provider.search('q', {}, keyed)).rejects.toThrow('Keenable request failed: 502')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not send the request again after a timeout', async () => {
    const fetchMock = vi.fn(async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError') })
    vi.stubGlobal('fetch', fetchMock)
    await expect(provider.search('q', {}, keyed)).rejects.toThrow('Keenable did not answer in time')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('rejects a malformed body instead of reporting no results', async () => {
    mockFetch({})
    await expect(provider.search('q', {}, keyed)).rejects.toThrow()
  })
})

describe('KeenableWebProvider.fetch', () => {
  it('fetches one page with a content cap and maps it', async () => {
    const fetchMock = mockFetch({ results: [
      { url: 'https://example.com/', title: 'Example Domain', content: 'Body text', description: '', favicon: 'https://example.com/favicon.ico', truncated: false, total_chars: 9 },
    ] })
    const res = await provider.fetch('https://example.com', { maxChars: 500 }, keyless)
    expect(res).toMatchObject({ url: 'https://example.com/', title: 'Example Domain', content: 'Body text', favicon: 'https://example.com/favicon.ico' })
    expect(Number.isFinite(Date.parse(res.fetchedAt))).toBe(true)
    const { url, body } = sent(fetchMock)
    expect(url).toBe('https://api.keenable.ai/v1/fetch/public')
    expect(body).toEqual({ urls: ['https://example.com'], content: { max_chars: 500 } })
  })

  it('asks for the host cap when no cap is requested, and says where a longer page was cut', async () => {
    const fetchMock = mockFetch({ results: [
      { url: 'https://example.com/', title: 'E', content: 'x'.repeat(1200), truncated: true, total_chars: 108752 },
    ] })
    const res = await provider.fetch('https://example.com', {}, keyed)
    expect(sent(fetchMock).url).toBe('https://api.keenable.ai/v1/fetch')
    expect(sent(fetchMock).body).toEqual({ urls: ['https://example.com'], content: { max_chars: 100000 } })
    expect(res.content.endsWith('\n\n[The page continues: this is the first 1,200 of 108,752 characters.]')).toBe(true)
  })

  it('adds no note when the page was cut at the caller\'s own cap', async () => {
    mockFetch({ results: [{ url: 'https://example.com/', title: 'E', content: 'xyz', truncated: true, total_chars: 900 }] })
    expect((await provider.fetch('https://example.com', { maxChars: 3 }, keyed)).content).toBe('xyz')
  })

  it('reports a per-URL error as an unreadable page', async () => {
    mockFetch({ results: [{ url: 'https://down.test/', error: { status: 502, code: 'target_unreachable', message: 'The target page could not be reached.' } }] })
    const err = await provider.fetch('https://down.test/', {}, keyed).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PageUnreadableError)
    expect((err as Error).message).toMatch(/could not read the page: The target page could not be reached\. For JSON/)
  })

  it('reports a page Keenable was refused as unreadable, in Keenable\'s words', async () => {
    const fetchMock = mockFetch({
      error: 'Upstream forbidden', type: 'target_error', code: 'target_blocked',
      message: 'The site refused the fetcher.', fix: 'Fetch another source for the same content.', retryable: false,
    }, 403)
    const err = await provider.fetch('https://blocked.test/', {}, keyless).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PageUnreadableError)
    expect((err as Error).message).toBe(
      'Keenable request failed (HTTP 403): The site refused the fetcher. Fetch another source for the same content.',
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('reports a private address as unreadable, with Keenable\'s sentences joined', async () => {
    mockFetch({
      error: 'Forbidden', type: 'permission_error', code: 'private_url_not_allowed',
      message: 'Fetching from private/internal IP addresses is not allowed', fix: 'Use a public URL', retryable: false,
    }, 403)
    const err = await provider.fetch('http://192.168.1.1/', {}, keyless).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PageUnreadableError)
    expect((err as Error).message).toBe(
      'Keenable request failed (HTTP 403): Fetching from private/internal IP addresses is not allowed. Use a public URL.',
    )
  })

  it('reports an empty page as unreadable', async () => {
    mockFetch({ results: [{ url: 'https://example.com/', title: 'E', content: '  ' }] })
    await expect(provider.fetch('https://example.com', {}, keyed)).rejects.toBeInstanceOf(PageUnreadableError)
  })

  it('keeps a failed call that is not about the page a plain error', async () => {
    mockFetch({ error: 'Payment required', type: 'billing_error', code: 'insufficient_credits', message: 'Out of credits.', retryable: false }, 402)
    const err = await provider.fetch('https://example.com', {}, keyed).catch((e: unknown) => e)
    expect(err).not.toBeInstanceOf(PageUnreadableError)
    expect((err as Error).message).toMatch(/^Keenable request failed \(HTTP 402\): Out of credits\. Ask the user to check the Keenable API key/)
  })
})

describe('KeenableWebProvider.validateKey', () => {
  it('accepts a working key and rejects a 401', async () => {
    const fetchMock = mockFetch({ results: [] })
    expect(await provider.validateKey('kn-good')).toEqual({ valid: true })
    expect(sent(fetchMock).headers.get('X-API-Key')).toBe('kn-good')
    mockFetch({ error: 'Unauthorized' }, 401)
    expect(await provider.validateKey('kn-bad')).toEqual({ valid: false, error: 'Invalid API key' })
    expect(await provider.validateKey('  ')).toEqual({ valid: false, error: 'API key is required' })
  })
})
