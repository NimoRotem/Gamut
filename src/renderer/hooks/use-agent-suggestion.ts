import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { apiFetch } from '@renderer/lib/api'
import { wordCount } from '@renderer/lib/word-count'

/** A typing pause, before an agent is suggested for what was written. */
const SUGGEST_DELAY_MS = 500
/** About a full sentence: fewer words say too little to pick an agent. */
export const SUGGEST_AGENT_MIN_WORDS = 4

export interface AgentSuggestion {
  /** The agent the decision model clearly prefers for the text as it is; null before an answer, and when none leads. */
  agentSlug: string | null
  /** It is being asked right now. */
  deciding: boolean
  /** The text as it is still has no answer: it is being typed, or asked about. */
  pending: boolean
}

/**
 * An agent for what is being written, asked of `path` once the person stops
 * typing something of about a sentence. An answer to text since changed is dropped.
 */
export function useAgentSuggestion(path: string, text: Record<string, string>, enabled: boolean): AgentSuggestion {
  const key = JSON.stringify(text)
  const ready = enabled && wordCount(Object.values(text).join(' ')) >= SUGGEST_AGENT_MIN_WORDS
  const [settled, setSettled] = useState<Record<string, string> | null>(null)
  useEffect(() => {
    if (!ready) return
    const timer = window.setTimeout(() => setSettled(text), SUGGEST_DELAY_MS)
    return () => {
      window.clearTimeout(timer)
      setSettled(null)
    }
  // `text` is rebuilt every render; its key is the dependency.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, key])
  const asking = ready && settled !== null
  const { data, isFetching, isFetched } = useQuery({
    queryKey: ['agent-suggestion', path, settled],
    queryFn: async () => {
      const res = await apiFetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(settled) })
      if (!res.ok) throw new Error('Failed to suggest an agent')
      return ((await res.json()) as { suggestion: { agentSlug: string } | null }).suggestion?.agentSlug ?? null
    },
    enabled: asking,
    staleTime: Infinity,
    // A failure shows nothing (queries do not toast unless asked to): the person picks.
    retry: false,
  })
  const deciding = asking && isFetching
  return { agentSlug: asking ? data ?? null : null, deciding, pending: ready && !(asking && isFetched && !deciding) }
}
