import { z } from 'zod'

// Zod-at-the-boundary for Keenable's POST /v1/search and POST /v1/fetch responses. Only the fields
// the adapter maps are declared; everything else passes through, so vendor drift on fields we don't
// read can't break parsing.

const KeenableSearchResultSchema = z.object({
  url: z.string(),
  title: z.string().nullish(),
  snippet: z.string().nullish(),
  description: z.string().nullish(),
  published_at: z.string().nullish(), // ISO 8601; absent or null when Keenable has no date
})

export const KeenableSearchResponseSchema = z.object({
  results: z.array(KeenableSearchResultSchema),
})

export type KeenableSearchResult = z.infer<typeof KeenableSearchResultSchema>

// A fetch result is either the page (content present) or a per-URL error object.
const KeenableFetchResultSchema = z.object({
  url: z.string(),
  title: z.string().nullish(),
  content: z.string().nullish(),
  published_at: z.string().nullish(),
  favicon: z.string().nullish(),
  truncated: z.boolean().nullish(), // content was cut at the requested max_chars
  total_chars: z.number().nullish(), // the page's full length
  error: z.object({ message: z.string().optional(), code: z.string().optional() }).nullish(),
})

export const KeenableFetchResponseSchema = z.object({
  results: z.array(KeenableFetchResultSchema),
})

// The body of a failed call (any non-2xx): one flat object. `type` and `code` are stable;
// `message` and `fix` are prose for whoever reads the error.
export const KeenableErrorSchema = z.object({
  error: z.string().nullish(),
  type: z.string().nullish(),
  code: z.string().nullish(),
  message: z.string().nullish(),
  fix: z.string().nullish(),
  retryable: z.boolean().nullish(),
  retry_after_seconds: z.number().nullish(),
  limit: z.object({ resets_at: z.string().nullish() }).nullish(),
})

export type KeenableErrorBody = z.infer<typeof KeenableErrorSchema>
