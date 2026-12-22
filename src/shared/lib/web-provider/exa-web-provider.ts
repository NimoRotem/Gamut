import { z } from 'zod'
import { NonRetryableError } from '../utils/retry'
import { BaseWebProvider, TransientStatusError, type WebProviderSettings } from './base-web-provider'
import { ExaContentsResponseSchema } from './exa-contents-response-schema'
import { exaMcpPageError, parseExaMcpPage, parseExaMcpSearch } from './exa-mcp-response'
import { ExaSearchResponseSchema } from './exa-response-schema'
import { callMcpTool, mcpToolText, McpRpcError, TOOL_CALL_BUDGET_MS, withDetail, type McpToolResult } from './mcp-tool'
import { PageUnreadableError } from './page-unreadable-error'
import type {
  WebFetchOptions,
  WebFetchResult,
  WebProviderId,
  WebSearchOptions,
  WebSearchResponse,
} from './types'

const EXA_SEARCH_URL = 'https://api.exa.ai/search'
const EXA_CONTENTS_URL = 'https://api.exa.ai/contents'

// Without a key only Exa's public MCP server answers; the API above asks for payment. The plain
// web_search_exa tool has no domain or date filters and answers in prose, so ask for the advanced one.
const EXA_MCP_URL = 'https://mcp.exa.ai/mcp?tools=web_search_advanced_exa,web_fetch_exa'
const SNIPPET_TEXT_CHARS = 800
const MCP_PAGE_BYTES = 40_000 // the most web_fetch_exa returns of a page in one call

// Keyless calls are limited per IP address, by the second and by the day. An agent that searches in
// parallel trips the first, which clears at once: wait as long as Exa says, if that is not long.
const MAX_LIMIT_WAIT_SECONDS = 3
const MAX_LIMIT_WAITS = 5
const RATE_LIMITED_META = 'ai.exa/rateLimited' // on a tool result that reports the limit in an HTTP 200
const LIMIT_REACHED =
  "Exa's free usage limit without an API key was reached. Add an Exa API key under the Web provider setting in Settings to lift it, or try again later."
const REFUSED_WITHOUT_KEY =
  'Exa refused a request without an API key (HTTP 403). It accepts those only over a direct IPv4 connection, not over IPv6 or through a proxy. Add an Exa API key under the Web provider setting in Settings.'

/** How long to wait out a per-second limit; undefined for any other failure or a longer limit. */
function briefLimitWaitMs(err: unknown): number | undefined {
  if (!(err instanceof TransientStatusError) || err.status !== 429) return undefined
  const header = err.headers.get('Retry-After')
  const seconds = header ? Number(header) : NaN
  if (!(seconds <= MAX_LIMIT_WAIT_SECONDS)) return undefined
  // The spread keeps calls that were refused together from coming back together.
  return (Math.max(0, seconds) + Math.random()) * 1000
}

/** Say what went wrong without a key in words the agent can act on; anything readable passes through. */
function readableKeylessError(err: unknown): unknown {
  if (err instanceof TransientStatusError && err.status === 429) return new Error(LIMIT_REACHED, { cause: err })
  if (err instanceof NonRetryableError && err.status === 403) return new Error(REFUSED_WITHOUT_KEY, { cause: err })
  if (err instanceof McpRpcError) return new Error(withDetail(err.message, err.detail), { cause: err })
  if (err instanceof z.ZodError || err instanceof SyntaxError) {
    return new Error('Exa sent a reply in an unexpected format', { cause: err })
  }
  return err
}

/**
 * Map a raw Exa POST /search response into the normalized WebSearchResponse.
 * Parses at the boundary (Zod) then maps explicitly, so there are no `as`-casts.
 * Snippet is normalized from Exa's `highlights` (short relevant excerpts), falling
 * back to `text` and finally an empty string.
 */
export function mapExaSearchResponse(raw: unknown): WebSearchResponse {
  const parsed = ExaSearchResponseSchema.parse(raw)
  return {
    hits: parsed.results.map((r) => {
      const snippet = r.highlights?.length ? r.highlights.join(' ... ') : r.text ?? ''
      return {
        url: r.url,
        title: r.title,
        snippet,
        ...(r.publishedDate ? { publishedDate: r.publishedDate } : {}),
        ...(r.favicon ? { favicon: r.favicon } : {}),
      }
    }),
  }
}

/**
 * Map a raw Exa POST /contents response into a normalized WebFetchResult.
 * Parses at the boundary (Zod) then maps explicitly, so there are no `as`-casts. `fetchedAt` is
 * stamped host-side by the caller (no vendor returns it) and passed in so the map stays pure.
 * With `filterEmptyResults:false` (sent below) a failed URL stays in results[] with no text, which
 * maps to empty content. A genuinely empty results[] is treated as a page Exa could not read.
 */
export function mapExaContentsResponse(raw: unknown, fetchedAt: string): WebFetchResult {
  const parsed = ExaContentsResponseSchema.parse(raw)
  const first = parsed.results[0]
  if (!first) {
    throw new PageUnreadableError(
      'Exa returned no content for the requested URL. For JSON APIs or simple public pages, try curl from Bash.',
    )
  }
  return {
    url: first.url,
    title: first.title ?? null, // failed/empty stubs (filterEmptyResults:false) may omit title
    content: first.text ?? '',
    ...(first.publishedDate ? { publishedDate: first.publishedDate } : {}),
    ...(first.favicon ? { favicon: first.favicon } : {}),
    fetchedAt,
  }
}

/**
 * Shared Exa POST /search body (also used by PlatformWebProvider via the proxy).
 * `numResults` arrives pre-clamped. Request both highlights + text (~2× content cost) for
 * snippet quality in v1; drop to one source later if optimizing spend.
 */
export function buildExaSearchBody(query: string, opts: WebSearchOptions, numResults: number): string {
  return JSON.stringify({
    query,
    numResults,
    includeDomains: opts.includeDomains,
    excludeDomains: opts.excludeDomains,
    startPublishedDate: opts.startPublishedDate,
    endPublishedDate: opts.endPublishedDate,
    contents: { highlights: true, text: { maxCharacters: SNIPPET_TEXT_CHARS } },
  })
}

/**
 * Shared Exa POST /contents body. `maxChars` pre-clamped; undefined = no cap.
 * filterEmptyResults MUST stay false: Exa defaults true and silently drops failed URLs.
 */
export function buildExaContentsBody(url: string, maxChars: number | undefined): string {
  return JSON.stringify({
    urls: [url],
    text: maxChars != null ? { maxCharacters: maxChars } : true,
    filterEmptyResults: false,
  })
}

/**
 * The Exa reference vendor — one class exposing both web operations. `search` hits POST /search;
 * `fetch` hits POST /contents. Both resolve the key per call, run under the shared transport
 * (BaseWebProvider timeout + retry), and map explicitly through a Zod boundary.
 *
 * With no key configured, both go to Exa's public MCP server instead, up to its free limit. Only a
 * missing key does that: one Exa rejects, or that is out of credit, fails with Exa's answer.
 */
export class ExaWebProvider extends BaseWebProvider {
  readonly id: WebProviderId = 'exa'
  readonly name = 'Exa'


  async search(query: string, opts: WebSearchOptions, settings?: WebProviderSettings): Promise<WebSearchResponse> {
    const apiKey = await this.apiKeyFor(settings)
    if (!apiKey) return this.searchWithoutKey(query, opts)

    const json = await this.fetchJson(EXA_SEARCH_URL, {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
      body: buildExaSearchBody(query, opts, this.clampNumResults(opts.numResults)),
    })
    return mapExaSearchResponse(json)
  }

  async fetch(url: string, opts: WebFetchOptions, settings?: WebProviderSettings): Promise<WebFetchResult> {
    const apiKey = await this.apiKeyFor(settings)
    if (!apiKey) return this.fetchWithoutKey(url, opts)

    const json = await this.fetchJson(EXA_CONTENTS_URL, {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
      body: buildExaContentsBody(url, this.clampMaxChars(opts.maxChars)),
    })
    return mapExaContentsResponse(json, new Date().toISOString())
  }

  private async searchWithoutKey(query: string, opts: WebSearchOptions): Promise<WebSearchResponse> {
    try {
      const result = await this.callToolWithoutKey('web_search_advanced_exa', {
        query,
        numResults: this.clampNumResults(opts.numResults),
        includeDomains: opts.includeDomains,
        excludeDomains: opts.excludeDomains,
        startPublishedDate: opts.startPublishedDate,
        endPublishedDate: opts.endPublishedDate,
        enableHighlights: true,
        textMaxCharacters: SNIPPET_TEXT_CHARS,
      })
      const text = mcpToolText(result) ?? ''
      if (result.isError) throw new Error(withDetail('Exa search failed', text))
      return mapExaSearchResponse(parseExaMcpSearch(text))
    } catch (err) {
      throw readableKeylessError(err)
    }
  }

  private async fetchWithoutKey(url: string, opts: WebFetchOptions): Promise<WebFetchResult> {
    try {
      const result = await this.callToolWithoutKey('web_fetch_exa', {
        urls: [url],
        // The tool's own default is lower than the host's bound.
        maxCharacters: this.clampMaxChars(opts.maxChars ?? Infinity),
      })
      const text = mcpToolText(result) ?? ''
      if (result.isError) {
        const reason = exaMcpPageError(text)
        if (reason) throw new PageUnreadableError(`Exa could not read this page (${reason})`)
        throw new Error(withDetail('Exa page fetch failed', text))
      }
      const page = parseExaMcpPage(text)
      if (!page?.text.trim()) throw new PageUnreadableError('Exa returned no content for this page')
      // The rest of a page that did not fit in one call would take more calls from a small daily
      // allowance, so say where it stops instead. A page cut to the agent's own maxChars needs no note.
      const cutByExa = page.cutAt !== undefined && Buffer.byteLength(text) > MCP_PAGE_BYTES * 0.9
      const content = cutByExa
        ? `${page.text}\n\n[The page continues after these ${page.cutAt} characters. Without an API key, Exa returns at most 40,000 bytes of a page.]`
        : page.text
      return {
        url: page.url,
        title: page.title,
        content,
        ...(page.publishedDate ? { publishedDate: page.publishedDate } : {}),
        fetchedAt: new Date().toISOString(),
      }
    } catch (err) {
      throw readableKeylessError(err)
    }
  }

  private async callToolWithoutKey(tool: string, args: Record<string, unknown>): Promise<McpToolResult> {
    const deadline = Date.now() + TOOL_CALL_BUDGET_MS
    for (let waits = 0; ; waits++) {
      try {
        const result = await callMcpTool(
          (...request) => this.fetchJson(...request),
          { vendor: this.name, url: EXA_MCP_URL, tool, args, deadline },
        )
        if (result._meta?.[RATE_LIMITED_META]) throw new Error(LIMIT_REACHED)
        return result
      } catch (err) {
        const waitMs = briefLimitWaitMs(err)
        if (waitMs === undefined || waits === MAX_LIMIT_WAITS || Date.now() + waitMs >= deadline) throw err
        await new Promise((resolve) => setTimeout(resolve, waitMs))
      }
    }
  }

  async validateKey(apiKey: string): Promise<{ valid: boolean; error?: string }> {
    return this.runValidation((signal) =>
      fetch(EXA_SEARCH_URL, {
        method: 'POST',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'test', numResults: 1 }),
        signal,
      }),
    )
  }
}
