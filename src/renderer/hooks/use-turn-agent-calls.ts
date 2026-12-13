import { useMemo } from 'react'
import { useQueries } from '@tanstack/react-query'
import { useInvocationList } from './use-invocations'
import { useAgents } from '@renderer/hooks/use-agents'
import {
  awaitingInvokeApproval, collectAgentCalls, currentTurnStart, findCalledAgent, invocationState, invokedSessionQuery, type AgentCallEntry,
} from '@renderer/components/tray/agent-calls'
import type { ActivityAgentCall } from '@renderer/components/messages/activity-card'
import type { ApiAgent, ApiMessageOrBoundary, ApiWaitedOnSession } from '@shared/lib/types/api'
import type { PendingUserInputRequest } from '@shared/lib/tools/requests/request-schema'

/**
 * The other agents the current turn asked to work, each working for as long as
 * its own session is: an invoke_agent call returns at once, so the call alone
 * does not say whether the agent is still at it.
 */
export function useTurnAgentCalls(
  messages: ApiMessageOrBoundary[] | undefined, agentSlug: string, sessionId: string, active: boolean,
  requests?: PendingUserInputRequest[],
): ActivityAgentCall[] {
  const { data: agents } = useAgents()
  const recent = useMemo(
    () => collectAgentCalls(messages, agentSlug, currentTurnStart(messages)),
    [messages, agentSlug],
  )
  const receipts = useInvocationList(agentSlug, sessionId, false, active && recent.length > 0)
  const start = messages?.[currentTurnStart(messages)]?.createdAt
  const calls = useMemo(() => {
    const found = [...recent]
    for (const receipt of receipts.data ?? []) {
      if (!start || Date.parse(receipt.calledAt) < new Date(start).getTime()) continue
      const matches = (call: (typeof recent)[number]) => {
        const slug = findCalledAgent(call.slug, agents)?.slug ?? call.slug
        return slug === receipt.agentSlug && call.sessionId === receipt.sessionId
      }
      const existing = found.findIndex(matches)
      if (existing >= 0) {
        // A follow-up names the session before delivery. Only this call's receipt
        // can confirm it while parallel tools hold back the transcript result.
        const call = found[existing]
        if (call.pending && receipt.toolUseId === call.toolUseId) {
          found[existing] = { ...call, pending: false, reportedStatus: 'running' }
        }
        continue
      }
      // A new call has no session id until its result or receipt arrives.
      const candidates = recent.filter(call => !call.sessionId && (receipt.toolUseId
        ? call.toolUseId === receipt.toolUseId
        : (findCalledAgent(call.slug, agents)?.slug ?? call.slug) === receipt.agentSlug && call.prompt.slice(0, 300) === receipt.prompt))
      // Older receipts have no tool id. Only pair a unique pending call with a unique delivery.
      const uniqueReceipt = receipt.toolUseId || receipts.data?.filter(other => other.agentSlug === receipt.agentSlug &&
        other.prompt === receipt.prompt && Date.parse(other.calledAt) >= new Date(start).getTime()).length === 1
      const pending = candidates.length === 1 && uniqueReceipt ? found.indexOf(candidates[0]) : -1
      const entry = { key: JSON.stringify([receipt.agentSlug, receipt.sessionId]), toolUseId: receipt.toolUseId ?? '',
        slug: receipt.agentSlug, sessionId: receipt.sessionId, prompt: receipt.prompt, pending: false, reportedStatus: 'running' }
      if (pending >= 0) found[pending] = entry
      else found.push(entry)
    }
    return found.filter(call => !call.pending || !awaitingInvokeApproval(
      requests, call.toolUseId, findCalledAgent(call.slug, agents)?.slug ?? call.slug, call.prompt,
    ))
  }, [recent, receipts.data, start, agents, requests])
  return useAgentCallRows(calls, agents, active)
}

const NO_WAITS: ApiWaitedOnSession[] = []

/**
 * The agents a session waits on, one row each, whichever turn invoked them.
 * The prompt is the last one the transcript shows it sent that session.
 */
export function useWaitedOnAgentCalls(messages: ApiMessageOrBoundary[] | undefined, agentSlug: string, waitingOn: ApiWaitedOnSession[] = NO_WAITS): Array<ActivityAgentCall & Required<Pick<ActivityAgentCall, 'wait'>>> {
  const { data: agents } = useAgents()
  const calls = useMemo(() => {
    const asked = waitingOn.length > 0 ? collectAgentCalls(messages, agentSlug) : []
    return waitingOn.map((wait): AgentCallEntry => {
      const call = asked.find(entry => entry.sessionId === wait.sessionId && (findCalledAgent(entry.slug, agents)?.slug ?? entry.slug) === wait.agentSlug)
      return { key: `${wait.agentSlug}:${wait.sessionId}`, toolUseId: call?.toolUseId ?? '', slug: wait.agentSlug,
        sessionId: wait.sessionId, prompt: call?.prompt ?? '', pending: false, reportedStatus: 'running' }
    })
  }, [messages, agentSlug, waitingOn, agents])
  return useAgentCallRows(calls, agents).map((row, index) => ({ ...row, wait: { id: waitingOn[index].waitId, openedAt: waitingOn[index].openedAt } }))
}

/** Each call as a row, working for as long as its session is. */
function useAgentCallRows(calls: AgentCallEntry[], agents: ApiAgent[] | undefined, currentTurn = false): ActivityAgentCall[] {
  const sessions = useQueries({
    queries: calls.map(call => invokedSessionQuery(
      findCalledAgent(call.slug, agents)?.slug ?? call.slug, call.pending ? null : call.sessionId, currentTurn,
    )),
  })
  return calls.map((call, index) => {
    const agent = findCalledAgent(call.slug, agents)
    const state = invocationState(sessions[index], call, currentTurn)
    return {
      key: call.key,
      name: agent?.name ?? call.slug,
      // The slug rides on the agent so the row can open before the agent list has loaded.
      agent: agent ?? { slug: call.slug, avatar: undefined },
      prompt: call.prompt,
      state,
      sessionId: call.sessionId,
    }
  })
}
