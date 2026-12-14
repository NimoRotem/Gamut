import { z } from 'zod'
import { isUrlAllowed } from './allowed-sites'
import { BaseWebProvider, TransientStatusError } from './base-web-provider'
import { callMcpTool, mcpToolText, McpRpcError, TOOL_CALL_BUDGET_MS, withDetail, type McpToolResult } from './mcp-tool'
import { PageUnreadableError } from './page-unreadable-error'
import { ParallelFetchResponseSchema, ParallelSearchResponseSchema } from './parallel-response-schema'
import type { WebFetchOptions, WebFetchResult, WebProviderId, WebSearchOptions, WebSearchResponse } from './types'

const MCP_URL = 'https://search.parallel.ai/mcp'
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/
const DAY_MS = 24 * 60 * 60 * 1000
const UNEXPECTED_REPLY = 'Parallel sent a reply in an unexpected format'

/** An agent-requested domain covers that host and its subdomains (`python.org` keeps `docs.python.org`). */
function withSubdomains(domains: string[] | undefined): string[] | undefined {
  return domains?.flatMap((domain) => (domain.startsWith('*.') ? [domain] : [domain, `*.${domain}`]))
}

/** The tool's data: structured when the server sends it, else the JSON in its text part. */
function toolData(result: McpToolResult): unknown {
  if (result.structuredContent != null) return result.structuredContent
  const text = mcpToolText(result)
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (cause) {
    throw new Error(UNEXPECTED_REPLY, { cause })
  }
}

/** Say what went wrong in words the agent can act on; anything already readable passes through. */
function readableFetchError(err: unknown): unknown {
  if (err instanceof TransientStatusError && err.status === 429) {
    return new Error(
      "Parallel's free usage limit was reached (HTTP 429). Try again later, or pick a different provider under the Web provider setting in Settings.",
      { cause: err },
    )
  }
  if (err instanceof McpRpcError) return new Error(withDetail(err.message, err.detail), { cause: err })
  if (err instanceof z.ZodError || err instanceof SyntaxError) {
    return new Error(UNEXPECTED_REPLY, { cause: err })
  }
  return err
}

/** Opt-in anonymous Search MCP. No saved key or inherited credential is consulted. */
export class ParallelWebProvider extends BaseWebProvider {
  readonly id: WebProviderId = 'parallel'
  readonly name = 'Parallel'

  async validateKey(): Promise<{ valid: boolean; error?: string }> {
    return { valid: false, error: 'Parallel Search MCP does not require an API key.' }
  }

  async search(query: string, opts: WebSearchOptions): Promise<WebSearchResponse> {
    const constraints = [
      opts.includeDomains?.length ? `Only include domains: ${opts.includeDomains.join(', ')}.` : '',
      opts.excludeDomains?.length ? `Exclude domains: ${opts.excludeDomains.join(', ')}.` : '',
      opts.startPublishedDate ? `Published on or after ${opts.startPublishedDate}.` : '',
      opts.endPublishedDate ? `Published on or before ${opts.endPublishedDate}.` : '',
    ].filter(Boolean)
    const toolResult = await this.callTool('web_search', {
      objective: [query, ...constraints].join('\n'), search_queries: [query],
    })
    if (toolResult.isError) throw new Error('Parallel Search MCP search failed')
    const parsed = ParallelSearchResponseSchema.parse(toolData(toolResult))
    const warnings = parsed.warnings?.map((warning) => warning.message) ?? []
    const start = opts.startPublishedDate ? Date.parse(opts.startPublishedDate) : undefined
    // A date-only end date covers that whole day, not just its first millisecond.
    const end = opts.endPublishedDate
      ? Date.parse(opts.endPublishedDate) + (DATE_ONLY.test(opts.endPublishedDate) ? DAY_MS - 1 : 0)
      : undefined
    if ((start !== undefined && !Number.isFinite(start)) || (end !== undefined && !Number.isFinite(end))) {
      throw new Error('Invalid Parallel search publication date filter')
    }
    const hits = parsed.results.map((result) => ({
      url: result.url, title: result.title ?? null, snippet: result.excerpts.join('\n\n'),
      ...(result.publish_date ? { publishedDate: result.publish_date } : {}),
    }))
    const sitePolicy = {
      allowedSites: withSubdomains(opts.includeDomains),
      blockedSites: withSubdomains(opts.excludeDomains),
    }
    const filtered = hits.filter((hit) => {
      if (!isUrlAllowed(hit.url, sitePolicy)) return false
      // Undated results are kept: only a known publication date outside the range removes a hit.
      const published = hit.publishedDate ? Date.parse(hit.publishedDate) : NaN
      if (!Number.isFinite(published)) return true
      return (start === undefined || published >= start) && (end === undefined || published <= end)
    })
    if (filtered.length < hits.length) warnings.push('Results outside the requested domain or publication date filters were removed.')
    return { hits: filtered.slice(0, this.clampNumResults(opts.numResults)), ...(warnings.length ? { warnings } : {}) }
  }

  async fetch(url: string, opts: WebFetchOptions): Promise<WebFetchResult> {
    try {
      const toolResult = await this.callTool(
        'web_fetch', { urls: [url], full_content: true }, Date.now() + TOOL_CALL_BUDGET_MS,
      )
      if (toolResult.isError) throw new Error(withDetail('Parallel page fetch failed', mcpToolText(toolResult)))
      const { results, errors } = ParallelFetchResponseSchema.parse(toolData(toolResult))
      const page = results[0]
      if (!page?.full_content?.trim()) {
        const error = errors?.[0]
        const status = error?.http_status_code ? `, HTTP ${error.http_status_code}` : ''
        throw new PageUnreadableError(error
          ? `Parallel could not read this page (${error.error_type}${status})`
          : 'Parallel returned no content for this page')
      }
      return {
        url: page.url,
        title: page.title ?? null,
        // web_fetch takes no length limit for full content.
        content: page.full_content.slice(0, this.clampMaxChars(opts.maxChars)),
        ...(page.publish_date ? { publishedDate: page.publish_date } : {}),
        fetchedAt: new Date().toISOString(),
      }
    } catch (err) {
      throw readableFetchError(err)
    }
  }

  /** `deadline` bounds the whole call; without one each request has the shared timeout. */
  private callTool(tool: string, args: Record<string, unknown>, deadline?: number): Promise<McpToolResult> {
    return callMcpTool(
      (...request) => this.fetchJson(...request),
      { vendor: this.name, url: MCP_URL, tool, args, deadline },
    )
  }
}
