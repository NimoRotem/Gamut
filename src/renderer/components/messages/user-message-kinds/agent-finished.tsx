import { ChevronRight } from 'lucide-react'
import { useCallback } from 'react'
import { CalledAgentAvatar } from '@renderer/components/agents/called-agent-avatar'
import { findCalledAgent } from '@renderer/components/tray/agent-calls'
import { useSessionTray } from '@renderer/context/session-tray-context'
import { useAgents } from '@renderer/hooks/use-agents'
import { parseWaitFinishNotice } from '@shared/lib/services/x-agent/wait-notice-message'
import type { WaitOutcome } from '@shared/lib/session-waits/session-wait-schema'
import type { ApiAgent } from '@shared/lib/types/api'
import { cn } from '@shared/lib/utils/cn'
import type { UserMessageKindSpec, UserMessageRenderProps } from './types'

const outcomeLabels: Record<WaitOutcome, string> = {
  completed: 'finished',
  failed: 'failed',
  cancelled: 'was cancelled',
  deleted: '· Session deleted',
  lost: '· Result unavailable',
}

function AgentFinishedNotice({ text, message }: UserMessageRenderProps) {
  const tray = useSessionTray()
  const notice = parseWaitFinishNotice(text)
  const agentSlug = notice?.agentSlug
  const select = useCallback((agents: ApiAgent[]) => {
    const agent = agentSlug ? findCalledAgent(agentSlug, agents) : undefined
    return agent && { slug: agent.slug, name: agent.name, avatar: agent.avatar }
  }, [agentSlug])
  const { data: agent } = useAgents({ select, enabled: !!agentSlug, poll: false })
  if (!notice) return null

  const name = notice.name ?? agent?.name ?? notice.agentSlug
  const label = outcomeLabels[notice.outcome]
  const open = tray && notice.outcome !== 'deleted'
    ? () => tray.openUtility('invoked-agents', { slug: agent?.slug ?? notice.agentSlug, sessionId: notice.sessionId })
    : undefined
  const Row = open ? 'button' : 'div'

  return (
    <Row
      type={open ? 'button' : undefined}
      onClick={open}
      aria-label={open ? `${name} ${label}. View session` : undefined}
      className={cn(
        'flex w-full max-w-[80%] items-center gap-2 rounded-md border border-border/70 px-2 py-1.5 text-left text-sm',
        open && 'hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
      )}
      data-testid="agent-finished-notice"
      data-turn-anchor-id={message.id}
    >
      <span aria-hidden className="inline-flex shrink-0">
        <CalledAgentAvatar agent={agent} state="idle" size={16} />
      </span>
      <span className="min-w-0 truncate text-foreground/65" title={name}>{name}</span>{' '}
      <span className="shrink-0 text-xs text-muted-foreground">{label}</span>
      {open && <ChevronRight aria-hidden className="ml-auto size-3.5 shrink-0 text-muted-foreground" />}
    </Row>
  )
}

export const agentFinishedNotice: UserMessageKindSpec = {
  kind: 'agent-finished',
  match: (text) => parseWaitFinishNotice(text) !== null,
  hidden: false,
  Render: AgentFinishedNotice,
  chrome: 'row',
}
