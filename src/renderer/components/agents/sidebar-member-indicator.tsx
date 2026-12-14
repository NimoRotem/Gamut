import { Plus } from 'lucide-react'
import { AgentShareRows } from './agent-share-rows'
import { useAgentMemberAgents } from '@renderer/hooks/use-agent-member-agents'
import { useAgentMembers } from '@renderer/hooks/use-agent-members'
import { useUser } from '@renderer/context/user-context'
import { AgentSharePopover } from '@renderer/components/agents/agent-share-popover'
import { Button } from '@renderer/components/ui/button'
import { UserAvatar } from '@renderer/components/ui/user-avatar'
import { MemberRosterPopover } from '@renderer/components/sharing/member-roster-popover'
import type { MemberAgent } from '@shared/lib/types/agent-sharing'

const NO_AGENTS: MemberAgent[] = []

/** A compact member stack with roster and invite access, independent of navigation. */
export function SidebarMemberIndicator({ agentSlug, agentName, memberCount = 0, maxFaces = 4, variant = 'sidebar', standalone = false, className }: {
  agentSlug: string
  agentName: string
  /** The sidebar aggregate's count, shown until the roster loads. */
  memberCount?: number
  /** Total circle limit, including the overflow circle when needed. */
  maxFaces?: number
  /** The sidebar's agent rows, or Agent Home's title row (bigger, page colours, roster below). */
  variant?: 'sidebar' | 'page'
  /**
   * For a list where this is the only word on who has the agent (the admin's
   * list of every agent in Settings): the people alone, a lone one too, having
   * no one said in words, and Add Members opening on members alone.
   */
  standalone?: boolean
  className?: string
}) {
  const { isAuthMode, isAdmin, canAdminAgent } = useUser()
  // An admin can open an agent directly even after leaving it; the sidebar's aggregate omits it.
  const unlisted = !standalone && variant === 'page' && isAuthMode && isAdmin && memberCount === 0
  const memberAgents = useAgentMemberAgents(agentSlug, unlisted)
  // A list of every agent would ask for each one's agent members by itself:
  // its stacks are the people, and the roster still names the agents.
  const agents = standalone ? NO_AGENTS : memberAgents
  const loadPeople = isAuthMode && (standalone || memberCount > 1 || agents.length > 0 || unlisted)
  const { data: members, isLoading, isError, refetch } = useAgentMembers(agentSlug, loadPeople)
  // Test ids keep the sidebar's names there; Agent Home's are its own, as both show at once.
  const testId = variant === 'sidebar' ? 'sidebar-members' : 'agent-members'
  const canInvite = isAuthMode && (isAdmin || canAdminAgent(agentSlug))
  const people = loadPeople ? members?.filter(member => !member.invited) : undefined
  const count = (isAuthMode ? people?.length ?? memberCount : 0) + agents.length
  if (standalone ? !members && !isError : count < 2 && !agents.length) return null
  const countLabel = `${count} ${count === 1 ? 'member' : 'members'}`
  const nobody = standalone && !count
    ? isError ? 'Could not load members' : members?.length ? 'Invited, not joined yet' : 'No members'
    : null

  return (
    <MemberRosterPopover
      users={people ?? []} agents={agents}
      count={count} maxFaces={maxFaces} variant={variant} className={className}
      trigger={nobody && <span className="truncate px-1.5 text-xs text-muted-foreground">{nobody}</span>}
      label={`${countLabel} of ${agentName}`} rosterLabel={`${agentName} members`}
      testIds={{ trigger: `${testId}-${agentSlug}`, count: `${testId}-count-${agentSlug}`, list: `${testId}-list-${agentSlug}` }}
    >
      {/* The count on the left; Add Members, for those who can, on the right. */}
      <div className="flex items-center justify-between gap-2 px-2 py-1.5">
        <p className="truncate text-xs text-muted-foreground" data-testid={`${testId}-total-${agentSlug}`}>{nobody ?? countLabel}</p>
        {canInvite && (
          <AgentSharePopover
            agentSlug={agentSlug}
            agentName={agentName}
            membersOnly={standalone}
            trigger={(
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="h-6 shrink-0 px-2 text-[11px] [&_svg]:size-3"
                data-testid={`${testId}-invite-${agentSlug}`}
              >
                <Plus aria-hidden="true" />
                Add Members
              </Button>
            )}
          />
        )}
      </div>
      {isLoading && <p role="status" className="px-2 py-3 text-xs text-muted-foreground">Loading members…</p>}
      {isError && <button type="button" onClick={() => void refetch()} className="m-2 rounded text-xs text-muted-foreground underline outline-none focus-visible:ring-2 focus-visible:ring-ring">Retry members</button>}
      <div className="max-h-80 overflow-y-auto">
        {people && (
          <ul aria-label="All agent members">
            {people.map(member => (
              <li key={member.id} className="flex items-center gap-2 px-2 py-2">
                <UserAvatar user={member} size={28} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-medium">{member.name || member.email}</p>
                  <p className="truncate text-[11px] text-muted-foreground">{member.email}</p>
                </div>
                <span className="text-[11px] capitalize text-muted-foreground">{member.role}</span>
              </li>
            ))}
          </ul>
        )}
        <AgentShareRows agentSlug={agentSlug} />
      </div>
    </MemberRosterPopover>
  )
}
