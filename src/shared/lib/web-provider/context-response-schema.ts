import { z } from 'zod'

const httpUrl = z.string().refine((value) => {
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password
  } catch {
    return false
  }
})

export const ContextSearchResponseSchema = z.object({
  partial: z.literal(false).optional(),
  error: z.never().optional(),
  error_code: z.never().optional(),
  results: z.array(z.object({
    url: httpUrl,
    title: z.string(),
    description: z.string(),
  })),
})
