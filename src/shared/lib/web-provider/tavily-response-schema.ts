import { z } from 'zod'

// Zod-at-the-boundary for Tavily's POST /search and POST /extract. Only the fields the adapter maps
// are declared. The error replies are not: their text is written for agents to act on, so the adapter
// goes by the HTTP status and never reads it.

export const TavilySearchResponseSchema = z.object({
  results: z.array(z.object({
    url: z.string(),
    title: z.string().nullish(),
    content: z.string().nullish(),
    published_date: z.string().nullish(), // RFC 1123; null when Tavily found no date
    favicon: z.string().nullish().catch(undefined), // a display value, so a malformed one is dropped alone
  })),
})

export type TavilySearchResult = z.infer<typeof TavilySearchResponseSchema>['results'][number]

// HTTP 200 also covers a URL that could not be read: it is then in failed_results, not in results.
export const TavilyExtractResponseSchema = z.object({
  results: z.array(z.object({
    url: z.string(),
    title: z.string().nullish(),
    raw_content: z.string().nullish(),
    published_date: z.string().nullish(),
    favicon: z.string().nullish().catch(undefined),
  })),
  failed_results: z.array(z.object({ url: z.string(), error: z.string().nullish() })).nullish(),
})
