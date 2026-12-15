import { z } from 'zod'
import { ExaSearchResultSchema, type ExaSearchResponse } from './exa-response-schema'

// What Exa's keyless MCP tools put in their text part. Anything that does not look like it throws:
// a reply we cannot read must not reach the agent as "no results" or an empty page.

// web_search_advanced_exa answers with the JSON of POST /search, minus every empty field. So a search
// that found nothing has no `results` at all, and `requestId` is what tells it from some other reply.
const ExaMcpSearchSchema = z.object({
  requestId: z.string(),
  results: z.array(ExaSearchResultSchema.extend({ title: z.string().nullish() })).default([]),
})

/** Read a web_search_advanced_exa reply into the shape of a POST /search response. */
export function parseExaMcpSearch(text: string): ExaSearchResponse {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch (cause) {
    throw new SyntaxError('Not a web_search_advanced_exa reply', { cause })
  }
  const { requestId, results } = ExaMcpSearchSchema.parse(data)
  return { requestId, results: results.map((result) => ({ ...result, title: result.title ?? null })) }
}

// web_fetch_exa answers in plain text: a header, a blank line, the page. A page with no text is the
// header alone.
const PAGE = /^# (.*)\nURL: (\S+)(?:\nPublished: (\S+))?(?:\nAuthor: .*)?(?:\n\n([\s\S]*))?$/
const NO_TITLE = '(no title)'
// Closes a page that did not fit. It names a tool the agent does not have, so it is replaced.
const CUT_SHORT = /\n\n\[Showing characters 0 to (\d+)\. Call web_fetch_exa [^\]]*\]$/

export interface ExaMcpPage {
  url: string
  title: string | null
  publishedDate?: string
  text: string
  /** Set when the page goes on: how many of its characters `text` holds. */
  cutAt?: number
}

/** Read a web_fetch_exa reply for one URL. Undefined when Exa says it has no content for it. */
export function parseExaMcpPage(reply: string): ExaMcpPage | undefined {
  if (/^No content found\b/.test(reply)) return undefined
  const match = PAGE.exec(reply)
  if (!match) throw new SyntaxError('Not a web_fetch_exa page')
  const [, title, url, publishedDate, body = ''] = match
  const cut = CUT_SHORT.exec(body)
  return {
    url,
    title: title === NO_TITLE ? null : title,
    ...(publishedDate ? { publishedDate } : {}),
    text: cut ? body.slice(0, cut.index) : body,
    ...(cut ? { cutAt: Number(cut[1]) } : {}),
  }
}

/** The reason in a web_fetch_exa error about the page itself, such as `CRAWL_NOT_FOUND`. */
export function exaMcpPageError(text: string): string | undefined {
  return /^Error fetching URL\(s\): .*: (\S+)$/.exec(text)?.[1]
}
