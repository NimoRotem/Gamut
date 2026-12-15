import { z } from 'zod'
import { APP_VERSION } from '../config/version'
import { NonRetryableError } from '../utils/retry'
import { isUrlAllowed } from './allowed-sites'
import { BaseWebProvider, TransientStatusError, type WebProviderSettings } from './base-web-provider'
import { htmlToText, isHtmlDocument } from './html-to-text'
import { PageUnreadableError } from './page-unreadable-error'
import {
  TavilyExtractResponseSchema,
  TavilySearchResponseSchema,
  type TavilySearchResult,
} from './tavily-response-schema'
import type {
  WebFetchOptions,
  WebFetchResult,
  WebProviderId,
  WebSearchHit,
  WebSearchOptions,
  WebSearchResponse,
} from './types'

const API_BASE = 'https://api.tavily.com'
const USER_AGENT = `Gamut/${APP_VERSION}`
const MAX_RESULTS = 20 // Tavily's own maximum, below the host's
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/
const DAY_MS = 24 * 60 * 60 * 1000
// In the cloud the agent's request to this host is cut at 30s, so one budget covers the retry too.
const REQUEST_BUDGET_MS = 25_000
const MAX_REASON_CHARS = 200
const SETTINGS_PAGE = 'Settings → Web Search'

/** An agent-requested domain covers that host and its subdomains (`python.org` keeps `docs.python.org`). */
function withSubdomains(domains: string[] | undefined): string[] | undefined {
  return domains?.flatMap((domain) => (domain.startsWith('*.') ? [domain] : [domain, `*.${domain}`]))
}

/**
 * The host an agent-requested domain names, and whether it also names a path. Tavily takes a domain
 * with a scheme or a path (`https://docs.python.org`, `github.com/anthropics`) and honours both.
 */
function siteOf(domain: string): { host: string; hasPath: boolean } {
  const rest = domain.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
  const cut = rest.search(/[/?#]/)
  return {
    host: (cut === -1 ? rest : rest.slice(0, cut)).replace(/:\d+$/, ''),
    hasPath: cut !== -1 && !/^\/*$/.test(rest.slice(cut)),
  }
}

/**
 * The agent's domain filters as host patterns, to check the returned links against. Only the host of
 * a domain can be checked here, and an exclusion with a path covers less than its host, so that one is
 * left to Tavily.
 */
function requestedSites(opts: WebSearchOptions): { allowedSites?: string[]; blockedSites?: string[] } {
  const hosts = (domains: string[] | undefined, keep: (site: { hasPath: boolean }) => boolean) =>
    withSubdomains(domains?.map(siteOf).filter((site) => site.host && keep(site)).map((site) => site.host))
  return {
    allowedSites: hosts(opts.includeDomains, () => true),
    blockedSites: hosts(opts.excludeDomains, (site) => !site.hasPath),
  }
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

function dateBounds(opts: WebSearchOptions): { start?: number; end?: number } {
  const start = opts.startPublishedDate ? Date.parse(opts.startPublishedDate) : undefined
  // A date-only end date covers that whole day, not just its first millisecond.
  const end = opts.endPublishedDate
    ? Date.parse(opts.endPublishedDate) + (DATE_ONLY.test(opts.endPublishedDate) ? DAY_MS - 1 : 0)
    : undefined
  if ((start !== undefined && !Number.isFinite(start)) || (end !== undefined && !Number.isFinite(end))
    || (start !== undefined && end !== undefined && start > end)) {
    throw new Error('Invalid Tavily search publication date filter')
  }
  return { start, end }
}

/** Tavily writes dates as `Thu, 18 Sep 2025 15:19:00 GMT`. */
function isoDate(date: string | null | undefined): string | undefined {
  const ms = date ? Date.parse(date) : NaN
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
}

function searchHit(result: TavilySearchResult): WebSearchHit {
  const publishedDate = isoDate(result.published_date)
  return {
    url: result.url,
    title: result.title ?? null,
    snippet: result.content ?? '',
    ...(publishedDate ? { publishedDate } : {}),
    ...(result.favicon ? { favicon: result.favicon } : {}),
  }
}

/**
 * What a failed status means, in our own words. Tavily's error replies carry text and offers addressed
 * to the agent ("next_actions"), so only the status is used and the reply is never passed on.
 */
function statusMessage(status: number | undefined, hasKey: boolean): string | undefined {
  if (hasKey) {
    if (status === 401) return `Tavily rejected the API key (HTTP 401). It can be changed in ${SETTINGS_PAGE}.`
    if (status === 429) return "The Tavily account's rate limit was reached (HTTP 429). Try again later."
    if (status === 432 || status === 433) return `The Tavily account's usage limit was reached (HTTP ${status}).`
    return undefined
  }
  // 429 is an hourly, daily or monthly cap; 401 and 403 mean keyless access is refused here.
  if (status === 429) return `Tavily's free limit was reached (HTTP 429). A Tavily API key, added in ${SETTINGS_PAGE}, raises it.`
  if (status === 401 || status === 403) {
    return `Tavily refused a request without an API key (HTTP ${status}). A key can be added in ${SETTINGS_PAGE}.`
  }
  return undefined
}

function readableError(err: unknown, hasKey: boolean): unknown {
  if (err instanceof z.ZodError || err instanceof SyntaxError) {
    return new Error('Tavily sent a reply in an unexpected format', { cause: err })
  }
  const status = err instanceof TransientStatusError || err instanceof NonRetryableError ? err.status : undefined
  const message = statusMessage(status, hasKey)
  return message ? new Error(message, { cause: err }) : err
}

/**
 * Tavily search and page reading (Extract). Without a key it uses Tavily's free keyless access; a key
 * (Settings or TAVILY_API_KEY) uses that account. A key that is rejected fails and is never swapped for
 * keyless access.
 */
export class TavilyWebProvider extends BaseWebProvider {
  readonly id: WebProviderId = 'tavily'
  readonly name = 'Tavily'

  /** Validates against the usage endpoint, which spends no credits. */
  async validateKey(apiKey: string): Promise<{ valid: boolean; error?: string }> {
    if (!apiKey.trim()) return { valid: false, error: 'API key is required' }
    return this.runValidation((signal) => fetch(`${API_BASE}/usage`, {
      headers: { Authorization: `Bearer ${apiKey}`, 'User-Agent': USER_AGENT }, signal,
    }))
  }

  async search(query: string, opts: WebSearchOptions, settings?: WebProviderSettings): Promise<WebSearchResponse> {
    const { start, end } = dateBounds(opts)
    const count = Math.min(this.clampNumResults(opts.numResults), MAX_RESULTS)
    const includes = opts.includeDomains?.map((domain) => domain.replace(/^\*\./, ''))
    // A wildcard exclusion stays local: excluding its parent at Tavily would also drop the apex.
    const excludes = opts.excludeDomains?.filter((domain) => !domain.startsWith('*.'))
    const { results } = await this.post('/search', {
      query,
      max_results: count,
      include_published_date: true,
      include_favicon: true,
      ...(includes?.length ? { include_domains: includes } : {}),
      ...(excludes?.length ? { exclude_domains: excludes } : {}),
      // Tavily takes whole days and returns results "before" end_date, so ask up to the next day and
      // apply the exact bounds below.
      ...(start !== undefined ? { start_date: utcDay(start) } : {}),
      ...(end !== undefined ? { end_date: utcDay(end + DAY_MS) } : {}),
    }, TavilySearchResponseSchema, settings)

    const hits = results.map(searchHit)
    const sitePolicy = requestedSites(opts)
    const filtered = hits.filter((hit) => {
      if (!isUrlAllowed(hit.url, sitePolicy)) return false
      // Undated results are kept: only a known date outside the range removes a hit.
      if (!hit.publishedDate) return true
      const published = Date.parse(hit.publishedDate)
      return (start === undefined || published >= start) && (end === undefined || published <= end)
    })
    const warnings = filtered.length < hits.length
      ? ['Results outside the requested domain or publication date filters were removed.']
      : []
    return { hits: filtered.slice(0, count), ...(warnings.length ? { warnings } : {}) }
  }

  async fetch(url: string, opts: WebFetchOptions, settings?: WebProviderSettings): Promise<WebFetchResult> {
    const { results, failed_results: failed } = await this.post('/extract', {
      urls: [url],
      format: 'markdown',
      include_published_date: true,
      include_favicon: true,
    }, TavilyExtractResponseSchema, settings)
    const page = results[0]
    const raw = page?.raw_content ?? ''
    // Some pages come back as their HTML source, whichever format and depth is asked for.
    const content = isHtmlDocument(raw) ? htmlToText(raw) : raw
    if (!page || !content.trim()) {
      const reason = failed?.[0]?.error?.replace(/\s+/g, ' ').trim().slice(0, MAX_REASON_CHARS)
      throw new PageUnreadableError(reason
        ? `Tavily could not read this page: ${reason}`
        : 'Tavily returned no content for this page')
    }
    const publishedDate = isoDate(page.published_date)
    return {
      url: page.url,
      title: page.title ?? null,
      content: content.slice(0, this.clampMaxChars(opts.maxChars)), // Extract takes no length limit
      ...(publishedDate ? { publishedDate } : {}),
      ...(page.favicon ? { favicon: page.favicon } : {}),
      fetchedAt: new Date().toISOString(),
    }
  }

  private async post<T>(
    path: '/search' | '/extract', body: Record<string, unknown>, schema: z.ZodType<T>, settings?: WebProviderSettings,
  ): Promise<T> {
    const apiKey = await this.apiKeyFor(settings)
    try {
      return schema.parse(await this.fetchJson(`${API_BASE}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': USER_AGENT,
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : { 'X-Tavily-Access-Mode': 'keyless' }),
        },
        body: JSON.stringify(body),
      }, undefined, Date.now() + REQUEST_BUDGET_MS))
    } catch (err) {
      // Extract answers 400 when it will not take the URL, such as one that is not on the public web.
      if (path === '/extract' && err instanceof NonRetryableError && err.status === 400) {
        throw new PageUnreadableError('Tavily did not accept this URL (HTTP 400)')
      }
      throw readableError(err, !!apiKey)
    }
  }
}
