import { APP_VERSION } from '../config/version'
import { NonRetryableError } from '../utils/retry'
import { BaseWebProvider, TransientStatusError, type WebProviderSettings } from './base-web-provider'
import {
  KeenableErrorSchema,
  KeenableFetchResponseSchema,
  KeenableSearchResponseSchema,
  type KeenableErrorBody,
  type KeenableSearchResult,
} from './keenable-response-schema'
import { PageUnreadableError } from './page-unreadable-error'
import type {
  WebFetchOptions,
  WebFetchResult,
  WebProviderId,
  WebSearchHit,
  WebSearchOptions,
  WebSearchResponse,
} from './types'

const API_BASE = 'https://api.keenable.ai/v1'
// Keyless requests go to the /public endpoints, which require an app name in X-Keenable-Title.
const APP_TITLE = 'Gamut'
const USER_AGENT = `Gamut/${APP_VERSION}`
const SNIPPET_MAX_LENGTH = 800 // same excerpt budget as the Exa adapter; Keenable accepts 180..10000

// Keenable keeps working on a call after the client gives up on it, so a retry after a timeout can
// read (and bill) a page twice. And in the cloud the agent's request to this host is cut at 30s. So
// each call gets one budget for all of its attempts, and running out of it ends the call.
const REQUEST_BUDGET_MS = 25_000
// Without max_chars Keenable returns at most 50,000 characters of a page; ask for the host's own cap.
const DEFAULT_FETCH_CHARS = 100_000
// Results asked for when they are filtered here (paths, `*.` patterns): the shared host cap.
const FILTERED_SEARCH_RESULTS = 25
// `site:` operators added to the query for several requested domains. Past this, filter here only.
const MAX_SITE_OPERATORS = 10
// A retryable error waiting longer than this (the keyless hourly limit can wait an hour) ends the call.
const MAX_RETRY_WAIT_SECONDS = 5
const MAX_ERROR_DETAIL_CHARS = 300
const HOSTNAME = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/
const LIMIT_HINT =
  'Ask the user to add a Keenable API key, or to pick a different provider, under the Web provider setting in Settings.'
const KEY_HINT = 'Ask the user to check the Keenable API key under the Web provider setting in Settings.'

/** A domain the agent asked to include or exclude, as one host plus an optional path. */
interface SiteFilter {
  host: string
  path: string // '' or '/segment…', lowercase, without a trailing slash
  subdomainsOnly: boolean // `*.python.org`: its subdomains, not python.org itself
}

/** `https://www.GitHub.com/microsoft/` → github.com + /microsoft. `www.` names the same site. */
function parseSite(domain: string): SiteFilter | null {
  let rest = domain.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split(/[?#]/)[0]
  const subdomainsOnly = rest.startsWith('*.')
  if (subdomainsOnly) rest = rest.slice(2)
  const slash = rest.indexOf('/')
  const hostPart = slash === -1 ? rest : rest.slice(0, slash)
  const path = slash === -1 ? '' : rest.slice(slash).replace(/\/+$/, '')
  let host = hostPart.replace(/:\d+$/, '').replace(/\.+$/, '')
  if (!subdomainsOnly) host = host.replace(/^www\./, '')
  return host ? { host, path, subdomainsOnly } : null
}

function parseSites(domains: string[] | undefined): SiteFilter[] {
  return (domains ?? []).map(parseSite).filter((site): site is SiteFilter => site !== null)
}

function matchesSite(url: URL, site: SiteFilter): boolean {
  const host = url.hostname.toLowerCase().replace(/\.+$/, '')
  const sub = host.endsWith(`.${site.host}`)
  if (!(site.subdomainsOnly ? sub : sub || host === site.host)) return false
  if (!site.path) return true
  const path = url.pathname.toLowerCase().replace(/\/+$/, '')
  return path === site.path || path.startsWith(`${site.path}/`)
}

/** Kept when it is on a requested site (if any were requested) and on no excluded one. */
function keepHit(rawUrl: string, includes: SiteFilter[], excludes: SiteFilter[]): boolean {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return includes.length === 0 && excludes.length === 0
  }
  if (includes.length > 0 && !includes.some((site) => matchesSite(url, site))) return false
  return !excludes.some((site) => matchesSite(url, site))
}

function unique(values: string[]): string[] {
  return [...new Set(values)]
}

function searchHit(r: KeenableSearchResult): WebSearchHit {
  return {
    url: r.url,
    title: r.title ?? null,
    snippet: r.snippet || r.description || '',
    ...(r.published_at ? { publishedDate: r.published_at } : {}),
  }
}

/** The parts as sentences on one line, at most MAX_ERROR_DETAIL_CHARS. */
function sentences(...parts: Array<string | null | undefined>): string {
  return parts
    .map((part) => part?.replace(/\s+/g, ' ').trim())
    .filter((part): part is string => !!part)
    .map((part) => (/[.!?]$/.test(part) ? part : `${part}.`))
    .join(' ')
    .slice(0, MAX_ERROR_DETAIL_CHARS)
}

/** Keenable's own words for a failed call, plus what the user can do when only they can fix it. */
function errorMessage(status: number, body: KeenableErrorBody): string {
  const detail = sentences(body.message || body.error, body.fix)
  const message = `Keenable request failed (HTTP ${status})${detail ? `: ${detail}` : '.'}`
  if (body.code === 'public_rate_limit_hourly') return `${message} ${LIMIT_HINT}`
  const keyProblem = status === 401 || status === 402
    || body.type === 'authentication_error' || body.type === 'billing_error'
    || (body.type === 'permission_error' && body.code !== 'private_url_not_allowed')
  return keyProblem ? `${message} ${KEY_HINT}` : message
}

/** A failed call Keenable explained. `type` and `code` say which. */
class KeenableError extends NonRetryableError {
  constructor(message: string, status: number, readonly body: KeenableErrorBody) {
    super(message, status)
    this.name = 'KeenableError'
  }
}

/** As KeenableError, for a failure Keenable says a quick retry can fix. */
class KeenableRetryableError extends TransientStatusError {
  constructor(message: string, status: number, headers: Headers, readonly body: KeenableErrorBody) {
    super(message, status, headers)
    this.name = 'KeenableRetryableError'
  }
}

/** The page could not be read (blocked, missing, empty, private), as opposed to a failed call. */
function isPageError(err: unknown): err is KeenableError | KeenableRetryableError {
  if (!(err instanceof KeenableError || err instanceof KeenableRetryableError)) return false
  return err.body.type === 'target_error' || err.body.code === 'private_url_not_allowed'
}

/**
 * Keenable search + page fetch. Works without a key through the rate-limited /public endpoints;
 * a key (Settings or KEENABLE_API_KEY) switches to the account endpoints with X-API-Key.
 */
export class KeenableWebProvider extends BaseWebProvider {
  readonly id: WebProviderId = 'keenable'
  readonly name = 'Keenable'

  private async request(path: 'search' | 'fetch', body: unknown, settings?: WebProviderSettings): Promise<unknown> {
    const apiKey = await this.apiKeyFor(settings)
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
    }
    if (apiKey) headers['X-API-Key'] = apiKey
    else headers['X-Keenable-Title'] = APP_TITLE
    const url = `${API_BASE}/${path}${apiKey ? '' : '/public'}`
    const init = { method: 'POST', headers, body: JSON.stringify(body) }
    return this.fetchJson(url, init, undefined, Date.now() + REQUEST_BUDGET_MS)
  }

  /** Keenable's error body says why a call failed and whether repeating it can help. */
  protected override async statusError(res: Response): Promise<Error> {
    const parsed = KeenableErrorSchema.safeParse(await res.json().catch(() => undefined))
    if (!parsed.success) return super.statusError(res)
    const body = parsed.data
    const message = errorMessage(res.status, body)
    const retryable = body.retryable ?? (res.status === 429 || res.status >= 500)
    return retryable && (body.retry_after_seconds ?? 0) <= MAX_RETRY_WAIT_SECONDS
      ? new KeenableRetryableError(message, res.status, res.headers, body)
      : new KeenableError(message, res.status, body)
  }

  async search(query: string, opts: WebSearchOptions, settings?: WebProviderSettings): Promise<WebSearchResponse> {
    const count = this.clampNumResults(opts.numResults)
    const includes = parseSites(opts.includeDomains)
    const excludes = parseSites(opts.excludeDomains)
    // Keenable narrows by host: `site` takes one, `site:` operators in the query take several. Paths
    // and `*.` patterns are matched here, from a longer list.
    const includeHosts = unique(includes.map((site) => site.host)).filter((host) => HOSTNAME.test(host))
    const siteOperators = includeHosts.length > 1 && includeHosts.length <= MAX_SITE_OPERATORS
      ? ` (${includeHosts.map((host) => `site:${host}`).join(' OR ')})`
      : ''
    // exclude_domains takes bare hosts and covers their subdomains, and refuses the whole search over
    // anything else. A `*.` exclusion must stay here too: sending its parent would drop the apex.
    const excludeHosts = unique(
      excludes.filter((site) => !site.path && !site.subdomainsOnly).map((site) => site.host),
    ).filter((host) => HOSTNAME.test(host))
    const filteredHere = includes.some((site) => site.path || site.subdomainsOnly)
      || (includeHosts.length > MAX_SITE_OPERATORS)
      || excludes.some((site) => site.path || site.subdomainsOnly)
    const raw = await this.request('search', {
      query: `${query}${siteOperators}`,
      max_results: filteredHere ? Math.max(count, FILTERED_SEARCH_RESULTS) : count,
      snippet_max_length: SNIPPET_MAX_LENGTH,
      disable_cards: true,
      ...(includeHosts.length === 1 ? { site: includeHosts[0] } : {}),
      ...(excludeHosts.length ? { exclude_domains: excludeHosts } : {}),
      ...(opts.startPublishedDate ? { published_after: opts.startPublishedDate } : {}),
      ...(opts.endPublishedDate ? { published_before: opts.endPublishedDate } : {}),
    }, settings)
    const hits = KeenableSearchResponseSchema.parse(raw).results.map(searchHit)
    const kept = hits.filter((hit) => keepHit(hit.url, includes, excludes)).slice(0, count)
    const warnings = kept.length < count && kept.length < hits.length
      ? ['Results outside the requested domains were removed.']
      : []
    return { hits: kept, ...(warnings.length ? { warnings } : {}) }
  }

  async fetch(url: string, opts: WebFetchOptions, settings?: WebProviderSettings): Promise<WebFetchResult> {
    const maxChars = this.clampMaxChars(opts.maxChars)
    let raw: unknown
    try {
      raw = await this.request('fetch', {
        urls: [url],
        content: { max_chars: maxChars ?? DEFAULT_FETCH_CHARS },
      }, settings)
    } catch (err) {
      if (isPageError(err)) throw new PageUnreadableError(err.message)
      throw err
    }
    const first = KeenableFetchResponseSchema.parse(raw).results[0]
    if (!first) throw new Error('Keenable returned no result for the requested URL.')
    if (first.error) {
      const detail = sentences(first.error.message || first.error.code)
      throw new PageUnreadableError(
        `Keenable could not read the page${detail ? `: ${detail}` : '.'} For JSON APIs or simple public pages, try curl from Bash.`,
      )
    }
    const content = first.content ?? ''
    if (!content.trim()) throw new PageUnreadableError('Keenable found no readable text on this page.')
    // A page cut at the agent's own maxChars needs no note; one cut at the default cap does.
    const cut = first.truncated && maxChars === undefined
      ? `\n\n[The page continues: this is the first ${content.length.toLocaleString('en-US')}${
        first.total_chars ? ` of ${first.total_chars.toLocaleString('en-US')}` : ''} characters.]`
      : ''
    return {
      url: first.url,
      title: first.title ?? null,
      content: `${content}${cut}`,
      ...(first.published_at ? { publishedDate: first.published_at } : {}),
      ...(first.favicon ? { favicon: first.favicon } : {}),
      fetchedAt: new Date().toISOString(),
    }
  }

  async validateKey(apiKey: string): Promise<{ valid: boolean; error?: string }> {
    if (!apiKey.trim()) return { valid: false, error: 'API key is required' }
    return this.runValidation((signal) =>
      fetch(`${API_BASE}/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey, 'User-Agent': USER_AGENT },
        body: JSON.stringify({ query: 'test', max_results: 1 }),
        signal,
      }),
    )
  }
}
