import { z } from 'zod'

export const ParallelSearchResponseSchema = z.object({
  results: z.array(z.object({
    url: z.string(),
    title: z.string().nullable().optional(),
    excerpts: z.array(z.string()),
    publish_date: z.string().nullable().optional(),
  })),
  warnings: z.array(z.object({ message: z.string() })).nullable().optional(),
})

// web_fetch answers a page it could not read with HTTP 200, no result and an entry in `errors`.
export const ParallelFetchResponseSchema = z.object({
  results: z.array(z.object({
    url: z.string(),
    title: z.string().nullish(),
    full_content: z.string().nullish(),
    publish_date: z.string().nullish(),
  })),
  errors: z.array(z.object({
    error_type: z.string(),
    http_status_code: z.number().nullish(),
  })).nullish(),
})
