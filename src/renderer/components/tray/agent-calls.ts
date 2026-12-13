import type { UseQueryResult } from '@tanstack/react-query'
import type { ApiAgent, ApiMessageOrBoundary, ApiSession } from '@shared/lib/types/api'
import { calledSessionState } from '@renderer/components/agents/called-agent-avatar'
import { sessionQuery } from '@renderer/hooks/query-options'
import { resolveRouteAgentId } from '@renderer/hooks/use-agents'
import { invokeAgentDef } from '@shared/lib/tools/x-agent-tools/definition'
import type { PendingUserInputRequest } from '@shared/lib/tools/requests/request-schema'
import { isTurnStartingUserMessage } from '@renderer/components/messages/pending-message'

import { INVOKE_AGENT_TOOL, invokedSessionResult } from '@shared/lib/services/x-agent/invoked-session-schema'

export interface AgentCallEntry {
  /** One row per called session, or per call still waiting for its session id. */
  key: string
  toolUseId: string
  /** The called agent: the call's `slug`, or this session's own agent when it named none. */
  slug: string
  /** The session the call ran in; null while a waiting (`sync`) call has not returned it. */
  sessionId: string | null
  /** What this session last asked of it. */
  prompt: string
  /** Neither the tool result nor a matching delivery receipt has arrived. */
  pending: boolean
  /** The call's own reported status, `running` or the target's final state, when it returned one. */
  reportedStatus: string | null
}

/** Only the invocation on the approval card is blocked. Other tools can run in parallel. */
export function awaitingInvokeApproval(
  requests: PendingUserInputRequest[] | undefined, toolUseId: string, slug: string | undefined, prompt: string,
): boolean {
  return requests?.some(request => {
    if (request.kind !== 'x_agent_review' || !request.blocking || request.autoApproved) return false
    const review = request.payload.xAgent
    if (review?.operation !== 'invoke') return false
    if (review.toolUseId) return review.toolUseId === toolUseId
    // Older hosts only supply the target and the first 200 characters of the prompt.
    return !!slug && review.targetAgentSlug === slug && review.preview?.trim() === prompt.trim().slice(0, 200).trimEnd()
  }) ?? false
}

/** A follow-up already names its session, but until delivery it describes the previous turn. */
export function invokedSessionQuery(slug: string, sessionId: string | null | undefined, currentTurn: boolean) {
  return {
    ...sessionQuery(slug, sessionId ?? ''),
    enabled: !!slug && !!sessionId,
    // Read once on delivery even if the previous turn's idle state is still fresh.
    ...(currentTurn ? { staleTime: 0 } : {}),
  }
}

/** A receipt may beat session_active. Ignore the cached idle while that first read is in flight. */
export function invocationState(
  query: UseQueryResult<ApiSession>,
  { pending, reportedStatus }: Pick<AgentCallEntry, 'pending' | 'reportedStatus'>,
  currentTurn: boolean,
) {
  if (pending) return 'working'
  const running = reportedStatus === 'running'
  const state = calledSessionState(query.data, running)
  if (currentTurn && running && state === 'idle' && query.isFetching && !query.isFetchedAfterMount) return 'working'
  return state
}

/**
 * The conversations a session started or continued with other agents through
 * invoke_agent, most recent first, each called session once at its latest
 * message. `since` limits it to the messages from that index on (the current
 * turn, say). Failed calls are left out: no conversation came of them.
 */
export function collectAgentCalls(
  messages: ApiMessageOrBoundary[] | undefined,
  selfSlug: string,
  since = 0,
): AgentCallEntry[] {
  if (!messages) return []
  const byKey = new Map<string, AgentCallEntry>()
  for (let index = since; index < messages.length; index++) {
    const message = messages[index]
    if (message.type !== 'assistant' && message.type !== 'user') continue
    for (const call of message.toolCalls ?? []) {
      if (call.name !== INVOKE_AGENT_TOOL || call.isError) continue
      const input = invokeAgentDef.parseInput(call.input)
      const result = invokedSessionResult(call.result)
      const sessionId = result?.sessionId ?? input.session_id ?? null
      const slug = input.slug ?? selfSlug
      const key = sessionId ? `${slug}:${sessionId}` : `pending:${call.id}`
      // Re-inserting moves the session to the end, which is the newest.
      byKey.delete(key)
      byKey.set(key, {
        key, toolUseId: call.id,
        slug,
        sessionId,
        prompt: (input.prompt ?? '').trim(),
        pending: call.result == null,
        reportedStatus: result?.status ?? null,
      })
    }
  }
  return [...byKey.values()].reverse()
}

/** Where the current turn begins: the last message a person sent that started one. */
export function currentTurnStart(messages: ApiMessageOrBoundary[] | undefined): number {
  if (!messages) return 0
  for (let index = messages.length - 1; index >= 0; index--) {
    if (isTurnStartingUserMessage(messages[index])) return index
  }
  return 0
}

/**
 * The agent a call named. An agent may name another by its readable slug
 * (`business-bot-83tkvj492h`) as well as its id, or by one that has since gone
 * stale, so match the way a route does.
 */
export function findCalledAgent<T extends Pick<ApiAgent, 'slug' | 'displaySlug'>>(slug: string, agents: T[] | undefined): T | undefined {
  const id = resolveRouteAgentId(slug, agents)
  return agents?.find(agent => agent.slug === id)
}
