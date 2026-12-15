import type { AgentOperations } from '@shared/lib/agent-actor'
import { compactMessage } from '@shared/lib/services/x-agent-transcript-view'

// The final assistant entry may still be flushing when the runtime settles.
const READ_RETRY_ATTEMPTS = Number(process.env.X_AGENT_READ_RETRY_ATTEMPTS) || 10
const READ_RETRY_INTERVAL_MS = Number(process.env.X_AGENT_READ_RETRY_INTERVAL_MS) || 500

/** The last assistant entry, compacted, with what a caller may need beyond the text. */
export interface LastAssistantReply {
  uuid: string
  role: string
  /** The compact content: text, and placeholders for tool calls and thinking-only turns. */
  content: string
  /** The entry's own text only, never a placeholder; '' when it has none. */
  spoken: string
  toolName?: string
  isApiErrorMessage: boolean
}

export interface ReadLastAssistantOptions {
  /** The last entry seen before delivery. While it is still last, no newer reply is available. */
  boundaryUuid?: string
  /** How many reads; default `X_AGENT_READ_RETRY_ATTEMPTS` or 10. */
  attempts?: number
  /** The pause between reads; default `X_AGENT_READ_RETRY_INTERVAL_MS` or 500ms. */
  intervalMs?: number
  /** Count a system entry the tail read returns as the reply. Default true. */
  includeSystem?: boolean
}

/**
 * Read the tail up to `attempts` times for an assistant entry after
 * `boundaryUuid`, while the reply may still be flushing.
 */
export async function readLastAssistantReply(
  actor: AgentOperations,
  sessionId: string,
  options: ReadLastAssistantOptions = {},
): Promise<LastAssistantReply | null> {
  const { boundaryUuid, attempts = READ_RETRY_ATTEMPTS, intervalMs = READ_RETRY_INTERVAL_MS, includeSystem = true } = options
  for (let i = 0; i < attempts; i++) {
    // Only the most recent assistant entry matters, so read the transcript
    // from the tail instead of parsing a potentially large transcript in full.
    const entry = await actor.messages.findLastEntry(sessionId, { kind: 'assistant' })
    const isStaleBoundary = boundaryUuid !== undefined && entry?.uuid === boundaryUuid
    if (entry && !isStaleBoundary && (includeSystem || entry.type !== 'system')) {
      const compact = compactMessage(entry)
      if (compact) {
        return {
          uuid: entry.uuid,
          role: compact.role,
          content: compact.content,
          spoken: compact.spoken,
          ...(compact.toolName ? { toolName: compact.toolName } : {}),
          isApiErrorMessage: entry.type !== 'system' && entry.isApiErrorMessage === true,
        }
      }
    }
    if (i < attempts - 1) {
      await new Promise((r) => setTimeout(r, intervalMs))
    }
  }
  return null
}
