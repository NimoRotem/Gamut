import type { UseQueryResult } from '@tanstack/react-query'
import type { ApiAgent, ApiMessageOrBoundary, ApiSession } from '@shared/lib/types/api'
import { calledSessionState } from '@renderer/components/agents/called-agent-avatar'
import { sessionQuery } from '@renderer/hooks/query-options'
import { resolveRouteAgentId } from '@renderer/hooks/use-agents'
import { invokeAgentDef } from '@shared/lib/tools/x-agent-tools/definition'
import type { PendingUserInputRequest } from '@shared/lib/tools/requests/request-schema'

import { INVOKE_AGENT_TOOL, invokedSessionResult } from '@shared/lib/services/x-agent/invoked-session-schema'

interface AgentCallEntry {
  toolUseId: string
  /** The called agent: the call's `slug`, or this session's own agent when it named none. */
  slug: string
  /** The session the call ran in; null while a waiting (`sync`) call has not returned it. */
  sessionId: string | null
  /** What this session last asked of it. */
  prompt: string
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
  { pending, reportedStatus }: { pending: boolean; reportedStatus: string | null },
  currentTurn: boolean,
) {
  if (pending) return 'working'
  const running = reportedStatus === 'running'
  const state = calledSessionState(query.data, running)
  if (currentTurn && running && state === 'idle' && query.isFetching && !query.isFetchedAfterMount) return 'working'
  return state
}

/**
 * Invocations from newest to oldest, including those whose result has not
 * arrived. Each can supply the prompt on an open wait.
 */
export function collectAgentCalls(
  messages: ApiMessageOrBoundary[] | undefined,
  selfSlug: string,
): AgentCallEntry[] {
  if (!messages) return []
  const calls: AgentCallEntry[] = []
  for (const message of messages) {
    if (message.type !== 'assistant' && message.type !== 'user') continue
    for (const call of message.toolCalls ?? []) {
      if (call.name !== INVOKE_AGENT_TOOL || call.isError) continue
      const input = invokeAgentDef.parseInput(call.input)
      const result = invokedSessionResult(call.result)
      calls.push({
        toolUseId: call.id,
        slug: input.slug ?? selfSlug,
        sessionId: result?.sessionId ?? null,
        prompt: (input.prompt ?? '').trim(),
      })
    }
  }
  return calls.reverse()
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
