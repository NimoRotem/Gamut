import { z } from 'zod'
import { APP_VERSION } from '../config/version'
import { NonRetryableError } from '../utils/retry'
import { isUrlAllowed } from './allowed-sites'
import { BaseWebProvider, type WebProviderSettings } from './base-web-provider'
import {
  FirecrawlFailureSchema,
  FirecrawlScrapeResponseSchema,
  FirecrawlSearchResponseSchema,
} from './firecrawl-response-schema'
import { PageUnreadableError } from './page-unreadable-error'
import type {
  WebFetchOptions,
  WebFetchResult,
  WebProviderId,
  WebSearchOptions,
  WebSearchResponse,
} from './types'

const API_BASE = 'https://api.firecrawl.dev/v2'

// In the cloud the agent's request to this host is cut at 30s, so one call gets one budget, retry
// included. Firecrawl is told to give up earlier, so that its own explanation arrives in time.
const CALL_BUDGET_MS = 25_000
const VENDOR_TIMEOUT_MS = 20_000

// Firecrawl's default serves a copy up to two days old, too stale for an agent asked about now.
const MAX_CACHE_AGE_MS = 60 * 60 * 1000
// A PDF costs one credit per page, and the host keeps only 100,000 characters of any document.
const MAX_PDF_PAGES = 50
const MAX_ERROR_DETAIL_CHARS = 300

/** An agent-requested domain covers that host and its subdomains (`python.org` keeps `docs.python.org`). */
function withSubdomains(domains: string[] | undefined): string[] | undefined {
  return domains?.flatMap((domain) => (domain.startsWith('*.') ? [domain] : [domain, `*.${domain}`]))
}

/** The requested dates as Firecrawl's `tbs` range: whole days, month first, either end optional. */
function dateRange(opts: WebSearchOptions): string | undefined {
  const day = (value: string | undefined) => {
    if (!value) return undefined
    const time = Date.parse(value)
    if (!Number.isFinite(time)) throw new Error('Invalid Firecrawl search publication date filter')
    const [year, month, date] = new Date(time).toISOString().slice(0, 10).split('-')
    return { time, text: `${month}/${date}/${year}` }
  }
  const start = day(opts.startPublishedDate)
  const end = day(opts.endPublishedDate)
  if (start && end && start.time > end.time) throw new Error('Invalid Firecrawl search publication date filter')
  if (!start && !end) return undefined
  return ['cdr:1', start && `cd_min:${start.text}`, end && `cd_max:${end.text}`].filter(Boolean).join(',')
}

function withDetail(message: string, detail: string | undefined): string {
  const line = detail?.replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR_DETAIL_CHARS)
  return line ? `${message}: ${line}` : message
}

/** The text (already trimmed by withDetail) as a sentence that ends in a full stop, for another to follow. */
function sentence(text: string): string {
  return `${text.replace(/\.$/, '')}.`
}

/** A wait in seconds as words: "about 12 hours", "about 5 minutes", "40 seconds". */
function waitInWords(seconds: number): string {
  if (seconds >= 90 * 60) return `about ${Math.round(seconds / 3600)} hours`
  if (seconds >= 90) return `about ${Math.round(seconds / 60)} minutes`
  const whole = Math.max(1, Math.ceil(seconds))
  return `${whole} second${whole === 1 ? '' : 's'}`
}

/** Firecrawl refused the request and said why. Asking again at once would get the same answer. */
class FirecrawlRefusal extends NonRetryableError {
  readonly code: string | undefined
  readonly detail: string | undefined
  /** The keyless free tier's own limit, rather than a per-minute rate limit. */
  readonly isKeylessLimit: boolean
  /** When a 429's limit resets, from the reply. */
  readonly retryAfterSeconds: number | undefined

  constructor(status: number, body: unknown, retryAfterHeader?: string | null) {
    super(`Firecrawl request failed: ${status}`, status)
    this.name = 'FirecrawlRefusal'
    const failure = FirecrawlFailureSchema.safeParse(body).data
    this.code = failure?.code
    // `error` is only "Invalid request body" when the reason is in `details`.
    this.detail = failure?.details?.[0]?.message ?? failure?.error
    this.isKeylessLimit = Boolean(failure?.signup_url || failure?.reason)
    const header = retryAfterHeader && /^\d+$/.test(retryAfterHeader.trim()) ? Number(retryAfterHeader) : undefined
    const seconds = failure?.retry_after_seconds ?? header
    this.retryAfterSeconds = seconds !== undefined && seconds > 0 ? seconds : undefined
  }

  /** Firecrawl tried the page, with its own retries, and could not read it. */
  get isAboutPage(): boolean {
    return this.code?.startsWith('SCRAPE_') ?? false
  }
}

/** Say what went wrong in words the agent can act on or pass on; anything already readable passes through. */
function readableError(err: unknown, operation: 'search' | 'scrape', hasKey: boolean): unknown {
  if (err instanceof z.ZodError || err instanceof SyntaxError) {
    return new Error('Firecrawl sent a reply in an unexpected format', { cause: err })
  }
  if (!(err instanceof FirecrawlRefusal)) return err
  const { status, detail } = err
  if (status === 429) {
    // Firecrawl's reply says when the limit resets, which need not be 00:00 UTC.
    const resets = err.retryAfterSeconds ? ` It resets in ${waitInWords(err.retryAfterSeconds)}.` : ''
    const limit = hasKey
      ? "The Firecrawl account's rate limit was reached (HTTP 429)"
      : err.isKeylessLimit
        ? "Firecrawl's free daily limit for use without an API key was reached (HTTP 429)"
        : "Firecrawl's rate limit for use without an API key was reached (HTTP 429)"
    const keyHint = hasKey
      ? ''
      : ` A Firecrawl API key, added under the Web provider setting in Settings, ${err.isKeylessLimit ? 'lifts' : 'raises'} it.`
    return new Error(`${sentence(withDetail(limit, detail))}${resets}${keyHint}`, { cause: err })
  }
  if (status === 401) {
    return new Error(hasKey
      ? 'Firecrawl rejected the configured API key (HTTP 401). It can be changed under the Web provider setting in Settings.'
      : 'Firecrawl asked for an API key (HTTP 401). One can be added under the Web provider setting in Settings.', { cause: err })
  }
  if (status === 402) return new Error(withDetail('The Firecrawl account is out of credits (HTTP 402)', detail), { cause: err })
  // Everything in a scrape request but the URL is fixed, so a 400 or 403 is about the URL too.
  if (operation === 'scrape' && (err.isAboutPage || status === 400 || status === 403 || status === 408)) {
    return new PageUnreadableError(withDetail('Firecrawl could not read this page', detail))
  }
  return new Error(withDetail(err.message, detail), { cause: err })
}

/**
 * Firecrawl's search and scrape endpoints. Without a key, Firecrawl serves both up to a daily limit
 * per IP address; with one, every request carries it, so a bad key fails instead of going keyless.
 */
export class FirecrawlWebProvider extends BaseWebProvider {
  readonly id: WebProviderId = 'firecrawl'
  readonly name = 'Firecrawl'

  async search(query: string, opts: WebSearchOptions, settings?: WebProviderSettings): Promise<WebSearchResponse> {
    const tbs = dateRange(opts)
    const count = this.clampNumResults(opts.numResults)
    // Firecrawl takes one of the two lists. With both, it searches the included domains and the
    // exclusions are applied below. So is a wildcard exclusion, which would drop the apex there.
    const includes = opts.includeDomains?.map((domain) => domain.replace(/^\*\./, ''))
    const excludes = opts.excludeDomains?.filter((domain) => !domain.startsWith('*.'))
    const { data } = await this.call('search', {
      query,
      limit: count,
      ...(includes?.length ? { includeDomains: includes } : excludes?.length ? { excludeDomains: excludes } : {}),
      ...(tbs ? { tbs } : {}),
    }, FirecrawlSearchResponseSchema, settings)
    // Web results carry no publication date, so the date range is Firecrawl's to apply.
    const hits = data.web.map((r) => ({ url: r.url, title: r.title ?? null, snippet: r.description ?? '' }))
    const sitePolicy = {
      allowedSites: withSubdomains(opts.includeDomains),
      blockedSites: withSubdomains(opts.excludeDomains),
    }
    const filtered = hits.filter((hit) => isUrlAllowed(hit.url, sitePolicy))
    const warnings = filtered.length < hits.length ? ['Results outside the requested domains were removed.'] : []
    return { hits: filtered.slice(0, count), ...(warnings.length ? { warnings } : {}) }
  }

  async fetch(url: string, opts: WebFetchOptions, settings?: WebProviderSettings): Promise<WebFetchResult> {
    const { data: { markdown, metadata } } = await this.call('scrape', {
      url,
      formats: ['markdown'],
      onlyMainContent: true,
      parsers: [{ type: 'pdf', maxPages: MAX_PDF_PAGES }, 'image'],
      maxAge: MAX_CACHE_AGE_MS,
      // An agent may read a link that is private by being unguessable: keep it out of Firecrawl's shared cache.
      storeInCache: false,
    }, FirecrawlScrapeResponseSchema, settings)
    const { statusCode, numPages, totalPages } = metadata
    if (statusCode && statusCode >= 400) {
      throw new PageUnreadableError(`Firecrawl could not read this page: the site answered HTTP ${statusCode}`)
    }
    if (!markdown?.trim()) throw new PageUnreadableError('Firecrawl returned no content for this page')
    const published = metadata.publishedTime ? Date.parse(metadata.publishedTime) : NaN
    const pagesNote = numPages && totalPages && totalPages > numPages
      ? `[First ${numPages} of ${totalPages} pages]\n\n`
      : ''
    return {
      url: metadata.url,
      title: metadata.title || null,
      // Scrape takes no length limit.
      content: (pagesNote + markdown).slice(0, this.clampMaxChars(opts.maxChars)),
      ...(Number.isFinite(published) ? { publishedDate: new Date(published).toISOString() } : {}),
      ...(metadata.favicon && /^https?:/i.test(metadata.favicon) ? { favicon: metadata.favicon } : {}),
      fetchedAt: new Date().toISOString(),
    }
  }

  /** Reading the account's credit balance checks the key without spending any. */
  async validateKey(apiKey: string): Promise<{ valid: boolean; error?: string }> {
    if (!apiKey.trim()) return { valid: false, error: 'API key is required' }
    return this.runValidation((signal) =>
      fetch(`${API_BASE}/team/credit-usage`, { headers: this.headers(apiKey), signal }),
    )
  }

  private headers(apiKey: string | undefined): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': `Gamut/${APP_VERSION}`,
      // Keyless access is granted only when the header is absent.
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    }
  }

  private async call<T extends z.ZodType>(
    operation: 'search' | 'scrape',
    body: Record<string, unknown>,
    schema: T,
    settings: WebProviderSettings | undefined,
  ): Promise<z.output<T>> {
    const apiKey = await this.apiKeyFor(settings)
    try {
      const reply = await this.fetchJson(`${API_BASE}/${operation}`, {
        method: 'POST',
        headers: this.headers(apiKey),
        body: JSON.stringify({ ...body, timeout: VENDOR_TIMEOUT_MS }),
      }, undefined, Date.now() + CALL_BUDGET_MS)
      if (FirecrawlFailureSchema.safeParse(reply).success) throw new FirecrawlRefusal(200, reply)
      return schema.parse(reply)
    } catch (err) {
      throw readableError(err, operation, Boolean(apiKey))
    }
  }

  /**
   * Only a fault on Firecrawl's side is worth the retry. Its limits count per minute or per day, so a
   * 429 stands, and a page it could not read (a 5xx with a SCRAPE_ code) has had its own retries.
   */
  protected override async statusError(res: Response): Promise<Error> {
    const refusal = new FirecrawlRefusal(res.status, await res.json().catch(() => undefined), res.headers.get('Retry-After'))
    return res.status >= 500 && !refusal.isAboutPage ? super.statusError(res) : refusal
  }
}
