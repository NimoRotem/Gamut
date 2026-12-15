import { z } from 'zod'

// Zod-at-the-boundary for Firecrawl's v2 API. Only the fields the adapter maps are declared.

export const FirecrawlSearchResponseSchema = z.object({
  data: z.object({
    web: z.array(z.object({
      url: z.string(),
      title: z.string().nullish(),
      description: z.string().nullish(), // passages that match the query, or the page's own description
    })),
  }),
})

// The page writes these, and a tag it repeats comes back as a list. An odd value loses the field, not the page.
const pageText = z
  .union([z.string(), z.array(z.string()).transform((values) => values[0])])
  .optional()
  .catch(undefined)

export const FirecrawlScrapeResponseSchema = z.object({
  data: z.object({
    markdown: z.string().nullish(),
    metadata: z.object({
      url: z.string(), // where redirects ended; the allowed-sites recheck depends on it
      statusCode: z.number().nullish(), // the page's own status, not the API's
      numPages: z.number().nullish(), // PDF pages read
      totalPages: z.number().nullish(), // PDF pages in the document
      title: pageText,
      favicon: pageText,
      publishedTime: pageText,
    }),
  }),
})

/** The body of a refusal. Most come with a 4xx / 5xx; an unknown host comes with a 200. */
export const FirecrawlFailureSchema = z.object({
  success: z.literal(false),
  code: z.string().optional().catch(undefined),
  error: z.string().optional().catch(undefined),
  details: z.array(z.object({ message: z.string() })).optional().catch(undefined),
  // The keyless free tier's limit sends these with its 429; a per-minute rate limit does not.
  reason: z.string().optional().catch(undefined),
  signup_url: z.string().optional().catch(undefined),
  retry_after_seconds: z.number().optional().catch(undefined),
})
