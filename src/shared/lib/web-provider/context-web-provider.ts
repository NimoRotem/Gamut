import { z } from 'zod'
import type { ApiKeySettings } from '../config/settings'
import { APP_VERSION } from '../config/version'
import { NonRetryableError } from '../utils/retry'
import { isUrlAllowed } from './allowed-sites'
import { BaseWebProvider, TransientStatusError, type WebProviderSettings } from './base-web-provider'
import { ContextSearchResponseSchema } from './context-response-schema'
import type { WebProviderId, WebSearchOptions, WebSearchResponse } from './types'

const SEARCH_URL = 'https://api.context.dev/v1/web/search'
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
const REQUEST_BUDGET_MS = 25_000
const MAX_QUERY_CHARS = 500
const SNIPPET_CHARS = 800
const DAY_MS = 86_400_000
const publicationDate = z.union([z.iso.date(), z.iso.datetime({ offset: true })])

class ContextSearchError extends NonRetryableError {}

async function readJson(response: Response, deadline: number): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) throw new ContextSearchError('Context.dev returned an empty response')
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new ContextSearchError('Context.dev did not answer in time')), Math.max(0, deadline - Date.now()))
  })
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), timeout])
      if (done) break
      if (value.byteLength > MAX_RESPONSE_BYTES - size) {
        throw new ContextSearchError('Context.dev response exceeded the size limit')
      }
      chunks.push(value)
      size += value.byteLength
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown
  } catch (error) {
    if (error instanceof ContextSearchError) throw error
    throw new ContextSearchError('Context.dev returned an unreadable response')
  } finally {
    clearTimeout(timer)
    // A stalled transport can leave cancellation pending after the operation deadline.
    await Promise.race([reader.cancel().catch(() => undefined), Promise.resolve()])
    reader.releaseLock()
  }
}

function domainPatterns(domains?: string[]): string[] | undefined {
  if (!domains?.length) return undefined
  const normalized = domains.map((domain) => domain.trim().toLowerCase())
  if (normalized.some((domain) => !/^(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(domain))) {
    throw new ContextSearchError('Context.dev search filters require domain names without schemes or paths')
  }
  return normalized
}

// Model domain intent covers subdomains, as in You.com; operator site rules remain route-owned.
function withSubdomains(domains?: string[]): string[] | undefined {
  return domains?.flatMap((domain) => domain.startsWith('*.') ? [domain] : [domain, `*.${domain}`])
}

// Context accepts rolling windows, but returns no publication timestamps. Use a window
// covering the requested start and give the exact bounds as hints, as Parallel does.
function datedQuery(query: string, { startPublishedDate: start, endPublishedDate: end }: WebSearchOptions) {
  if (!start && !end) return { query }
  if ((start && !publicationDate.safeParse(start).success) || (end && !publicationDate.safeParse(end).success)) {
    throw new ContextSearchError('Invalid Context.dev search publication date filter')
  }
  const from = start ? Date.parse(start) : -Infinity
  const through = end ? Date.parse(end) + (end.length === 10 ? DAY_MS - 1 : 0) : Infinity
  if (from > through) throw new ContextSearchError('Invalid Context.dev search publication date filter')
  const age = (Date.now() - from) / DAY_MS
  if (age < 0) return null // No page could have been published yet.
  // Use the shortest possible month/year so even a calendar-based window covers the start.
  const freshness = age < 1 ? 'last_24_hours'
    : age < 7 ? 'last_week'
      : age < 28 ? 'last_month'
        : age < 365 ? 'last_year' : undefined
  const dated = [query, start && `Published on or after ${start}.`, end && `Published on or before ${end}.`].filter(Boolean).join('\n')
  // Never truncate the user's query to make room for a hint.
  return { query: Array.from(dated).length <= MAX_QUERY_CHARS ? dated : query, freshness }
}

/** Keyed Context.dev search. Page reading stays with native WebFetch. */
export class ContextWebProvider extends BaseWebProvider {
  readonly id: WebProviderId = 'context'
  readonly name = 'Context.dev'
  protected readonly settingsKeyField: keyof ApiKeySettings = 'contextApiKey'
  protected readonly envVarName = 'CONTEXT_DEV_API_KEY'

  protected override async statusError(response: Response): Promise<Error> {
    await Promise.race([response.body?.cancel().catch(() => undefined), Promise.resolve()])
    return super.statusError(response)
  }

  async search(query: string, opts: WebSearchOptions, settings?: WebProviderSettings): Promise<WebSearchResponse> {
    try {
      const cleanQuery = query.trim()
      if (!cleanQuery || Array.from(cleanQuery).length > MAX_QUERY_CHARS) throw new ContextSearchError('Context.dev queries must contain 1–500 characters')
      const search = datedQuery(cleanQuery, opts)
      if (!search) return { hits: [] }
      const includes = domainPatterns(opts.includeDomains)
      const excludes = domainPatterns(opts.excludeDomains)
      // Sending a wildcard's parent as an exclusion would also drop the apex.
      const includeDomains = includes?.map((domain) => domain.replace(/^\*\./, ''))
      const excludeDomains = excludes?.filter((domain) => !domain.startsWith('*.'))
      const count = this.clampNumResults(opts.numResults)
      const apiKey = await this.apiKeyFor(settings)
      if (!apiKey?.trim()) throw new ContextSearchError('Add a Context.dev API key in Settings → Web Search')
      const deadline = Date.now() + REQUEST_BUDGET_MS
      const raw = await this.fetchJson(SEARCH_URL, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}`, 'User-Agent': `Gamut/${APP_VERSION}` },
        body: JSON.stringify({
          ...search,
          numResults: count,
          includeDomains,
          ...(excludeDomains?.length ? { excludeDomains } : {}),
          // Descriptions are included in the search price. Highlights and Markdown cost extra.
          descriptionMaxCharacters: SNIPPET_CHARS,
          timeoutOpts: { milliseconds: 20_000, behavior: 'fail' },
        }),
      }, (response) => readJson(response, deadline), deadline)
      const parsed = ContextSearchResponseSchema.safeParse(raw)
      if (!parsed.success) throw new ContextSearchError('Context.dev returned incomplete or invalid search results')
      const policy = { allowedSites: withSubdomains(includes), blockedSites: withSubdomains(excludes) }
      const filtered = parsed.data.results.filter((hit) => isUrlAllowed(hit.url, policy))
      const hits = filtered.slice(0, count).map(({ url, title, description }) => ({
        url, title, snippet: description.slice(0, SNIPPET_CHARS),
      }))
      const warnings: string[] = []
      if (filtered.length < parsed.data.results.length) warnings.push('Results outside the requested domains were removed.')
      if (opts.startPublishedDate || opts.endPublishedDate) {
        warnings.push(search.query === cleanQuery
          ? 'The exact dates did not fit in the search query. Check publication dates on the source pages.'
          : 'Context.dev cannot verify exact publication dates. Check the dates on the source pages.')
      }
      return { hits, ...(warnings.length ? { warnings } : {}) }
    } catch (error) {
      if (error instanceof ContextSearchError) throw error
      const status = error instanceof NonRetryableError || error instanceof TransientStatusError ? error.status : undefined
      throw new ContextSearchError(status ? `Context.dev search failed (HTTP ${status})` : 'Context.dev search request failed')
    }
  }

  async validateKey(apiKey: string): Promise<{ valid: boolean; error?: string }> {
    if (!apiKey.trim()) return { valid: false, error: 'API key is required' }
    try {
      // The usage endpoint needs a separate permission. Check search access with one result.
      await this.search('example.com', { numResults: 1 }, { apiKeys: { contextApiKey: apiKey } })
      return { valid: true }
    } catch (error) {
      return { valid: false, error: error instanceof ContextSearchError ? error.message : 'Context.dev key validation failed' }
    }
  }
}
