import { useMemo, useState } from 'react'
import { useQueries } from '@tanstack/react-query'
import { useAgents } from '@renderer/hooks/use-agents'
import { collectAgentCalls, findCalledAgent, invocationState, invokedSessionQuery } from '@renderer/components/tray/agent-calls'
import type { ActivityAgentCall } from '@renderer/components/messages/activity-card'
import type { ApiMessageOrBoundary, ApiWaitedOnSession } from '@shared/lib/types/api'

const NO_WAITS: ApiWaitedOnSession[] = []
type OpenAgentCall = ActivityAgentCall & Required<Pick<ActivityAgentCall, 'wait'>>

/** The session detail decides which rows exist. The transcript only labels them. */
export function useWaitedOnAgentCalls(
  messages: ApiMessageOrBoundary[] | undefined, agentSlug: string, waitingOn: ApiWaitedOnSession[] = NO_WAITS,
): OpenAgentCall[] {
  const { data: agents } = useAgents()
  const calls = useMemo(() => {
    const invocations = waitingOn.length > 0 ? collectAgentCalls(messages, agentSlug) : []
    return waitingOn.map(wait => {
      const call = invocations.find(entry => wait.toolUseId
        ? entry.toolUseId === wait.toolUseId
        : entry.sessionId === wait.sessionId && (findCalledAgent(entry.slug, agents)?.slug ?? entry.slug) === wait.agentSlug)
      return { wait, agent: findCalledAgent(wait.agentSlug, agents), prompt: call?.prompt ?? '' }
    })
  }, [messages, agentSlug, waitingOn, agents])
  const sessions = useQueries({
    queries: waitingOn.map(wait => invokedSessionQuery(wait.agentSlug, wait.sessionId, true)),
  })
  return calls.map(({ wait, agent, prompt }, index) => ({
    key: JSON.stringify([wait.agentSlug, wait.sessionId]),
    name: agent?.name ?? wait.agentSlug,
    agent: agent ?? { slug: wait.agentSlug, avatar: undefined },
    prompt,
    state: invocationState(sessions[index], { pending: false, reportedStatus: 'running' }, true),
    sessionId: wait.sessionId,
    wait: { id: wait.waitId, openedAt: wait.openedAt },
  }))
}

/** Keep the checkmarks for waits this view saw close during the active turn. */
export function useAgentWaitActivity(openCalls: OpenAgentCall[], activeTurn: string | null): ActivityAgentCall[] {
  const [seen, setSeen] = useState({ turn: activeTurn, calls: new Map<string, OpenAgentCall>() })
  const sameTurn = seen.turn === activeTurn
  if (!sameTurn || (activeTurn && openCalls.some(call => {
    const previous = seen.calls.get(call.key)
    return previous?.wait.id !== call.wait.id || previous.prompt !== call.prompt || previous.name !== call.name
  }))) {
    const calls = new Map(sameTurn ? seen.calls : undefined)
    if (activeTurn) for (const call of openCalls) calls.set(call.key, call)
    setSeen({ turn: activeTurn, calls })
  }
  if (!activeTurn || !sameTurn) return openCalls
  const openKeys = new Set(openCalls.map(call => call.key))
  const closed = [...seen.calls.values()].filter(call => !openKeys.has(call.key))
  return [...openCalls, ...closed.map((call): ActivityAgentCall => ({ ...call, wait: undefined, state: 'idle' }))]
}
