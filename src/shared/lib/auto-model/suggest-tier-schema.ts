import { z } from 'zod'
import { AUTO_MODEL_TIERS } from '@shared/lib/llm-provider/auto-model'

/** How much of a message is judged. */
export const SUGGEST_TIER_MAX_CHARS = 6000
const CUT = '\n[…]\n'

/** The part of a message that is judged: both ends, because a long paste comes before the request as often as after it. */
export function judgedText(message: string): string {
  const text = message.trim()
  if (text.length <= SUGGEST_TIER_MAX_CHARS) return text
  const end = Math.floor((SUGGEST_TIER_MAX_CHARS - CUT.length) / 2)
  return `${text.slice(0, end)}${CUT}${text.slice(-end)}`
}

export const SUGGEST_TIER_MAX_ATTACHMENTS = 50

/** POST /api/agents/:id/suggest-model-tier. */
export const suggestModelTierSchema = z.object({
  message: z.string().trim().max(SUGGEST_TIER_MAX_CHARS),
  /** Names of the attached files and folders. */
  attachments: z.array(z.string().min(1).max(500)).max(SUGGEST_TIER_MAX_ATTACHMENTS).default([]),
  /** The connection Auto is on, whose guidance is followed. Older clients leave it out. */
  llmProviderId: z.string().min(1).max(200).optional(),
})
export type SuggestModelTierInput = z.infer<typeof suggestModelTierSchema>

/** `tier` is null when there is nothing to go on: the connection's fallback tier is used. */
export const suggestedModelTierSchema = z.object({ tier: z.enum(AUTO_MODEL_TIERS).nullable() })
