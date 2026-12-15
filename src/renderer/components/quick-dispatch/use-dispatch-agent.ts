import { useCallback, useEffect, useRef, useState } from 'react'
import { SUGGEST_AGENT_MIN_WORDS, useAgentSuggestion } from '@renderer/hooks/use-agent-suggestion'
import { wordCount } from '@renderer/lib/word-count'
import { judgedText } from '@shared/lib/auto-model/suggest-tier-schema'

/**
 * Which agent the launcher dispatches to: the one the person chose or used
 * last, until the decision model clearly prefers another for what they type.
 *
 * Enter dispatches at once, so the agent on screen is always the one that gets
 * the message: nothing here changes it for a send. And the window is hidden,
 * not closed, between uses, so a choice by hand holds for the message it was
 * made for and not for the next one.
 */
export function useDispatchAgent(defaultSlug: string | undefined) {
  const [chosen, setChosen] = useState<string>()
  const [byHand, setByHand] = useState(false)
  // The agent picked for the person, and the text it was picked for.
  const [auto, setAuto] = useState<{ slug: string; text: string } | null>(null)
  // The first default stays, however the agents' activity changes meanwhile.
  useEffect(() => {
    if (defaultSlug) setChosen((current) => current ?? defaultSlug)
  }, [defaultSlug])
  // The text left in the launcher when it was last shown: it comes back selected, so typing replaces it.
  const leftover = useRef<string | null>(null)

  const choose = useCallback((slug: string) => {
    setChosen(slug)
    setByHand(true)
    setAuto(null)
    leftover.current = null
  }, [])
  const dispatched = useCallback((slug: string) => {
    setChosen(slug)
    setByHand(false)
    setAuto(null)
  }, [])
  const shown = useCallback((message: string) => {
    leftover.current = message || null
    if (!message) setByHand(false)
  }, [])

  return { slug: auto?.slug ?? chosen, autoSelected: auto !== null, auto, setAuto, byHand, setByHand, leftover, choose, dispatched, shown }
}

interface DispatchSuggestionArgs {
  message: string
  /** The experiment is on, a decision model can answer, and the text may be sent to it. */
  enabled: boolean
  hasAttachments: boolean
  agentSlugs: readonly string[]
}

/** Follows the text of the launcher's composer, which needs the agent first. `pending`: the text may still change the agent. */
export function useDispatchSuggestion(
  agent: ReturnType<typeof useDispatchAgent>,
  { message, enabled, hasAttachments, agentSlugs }: DispatchSuggestionArgs,
): { deciding: boolean; pending: boolean } {
  const { auto, setAuto, byHand, setByHand, leftover } = agent

  // A message typed over the leftover one is a new message: the choice made for the old one is over.
  useEffect(() => {
    const old = leftover.current
    if (old === null || message === old) return
    // Still the start of it: being deleted, or the first letters of something new.
    if (message && old.startsWith(message)) return
    leftover.current = null
    if (!message.startsWith(old) || !message) setByHand(false)
  }, [message, leftover, setByHand])

  const suggestion = useAgentSuggestion(
    '/api/agent-suggestion',
    { message: judgedText(message) },
    // Files are uploaded to the agent as they are attached, so they never follow one nobody chose.
    enabled && !byHand && !hasAttachments && agentSlugs.length > 1,
  )
  const suggested = suggestion.agentSlug && agentSlugs.includes(suggestion.agentSlug) ? suggestion.agentSlug : null
  useEffect(() => {
    if (suggested) setAuto({ slug: suggested, text: message })
    // Only an answer picks; the text at that moment is what it goes with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [suggested])

  // A clear answer replaces the last pick and no answer leaves it, until its text is gone.
  const gone = auto !== null && !hasAttachments && !auto.text.startsWith(message || '\0') && wordCount(message) < SUGGEST_AGENT_MIN_WORDS
  useEffect(() => {
    if (gone) setAuto(null)
  }, [gone, setAuto])

  return suggestion
}
