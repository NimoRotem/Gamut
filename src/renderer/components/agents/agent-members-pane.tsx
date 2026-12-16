import { useState, type MutableRefObject, type RefObject } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Loader2 } from 'lucide-react'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@renderer/components/ui/tooltip'
import { AccessInvitePicker, type AccessPickerSize } from '@renderer/components/sharing/access-invite-picker'
import { useAgentMembers } from '@renderer/hooks/use-agent-members'
import { apiFetch } from '@renderer/lib/api'
import { cn } from '@shared/lib/utils/cn'
import type { AgentMember } from '@shared/lib/agent-members-schema'
import type { AgentRole } from '@shared/lib/types/agent'
import { AgentShareRows } from './agent-share-rows'

const ROLE_OPTIONS: { value: AgentRole; label: string; description: string }[] = [
  { value: 'owner', label: 'Owner', description: 'Full control of this agent' },
  { value: 'user', label: 'User', description: 'Can start sessions and chat' },
  { value: 'viewer', label: 'Viewer', description: 'Can view sessions only' },
]

const ROLE_LABELS: Record<AgentRole, string> = Object.fromEntries(
  ROLE_OPTIONS.map((r) => [r.value, r.label])
) as Record<AgentRole, string>

/** Sentinel value for the "Remove" item in the per-row role dropdown. */
const REMOVE_SENTINEL = '__remove__'

/** Two-line role items (label + permission description) shared by both selects. */
export function RoleSelectItems() {
  return (
    <>
      {ROLE_OPTIONS.map((role) => (
        <SelectItem key={role.value} value={role.value} className="pr-8 text-[11px]">
          <div className="flex flex-col items-start gap-0.5">
            <span>{role.label}</span>
            <span className="text-[10px] text-muted-foreground">{role.description}</span>
          </div>
        </SelectItem>
      ))}
    </>
  )
}

/** The role selects' triggers, at the picker's two scales. */
const ROLE_TRIGGER = {
  popover: { member: 'h-7 px-1.5 text-[11px]', invite: 'h-6 px-1 text-[11px]' },
  page: { member: 'h-8 px-2 text-xs', invite: 'h-8 px-1.5 text-xs' },
} as const

interface AgentMembersPaneProps {
  agentSlug: string
  /** A popover's compact rows, or a page's (the create flow's teammates step). */
  size?: AccessPickerSize
  inputRef?: RefObject<HTMLInputElement>
  /**
   * The agents that can reach this one, listed under its people. Their rows
   * close the popover they are in on the way out, so only a popover shows them.
   */
  showAgents?: boolean
  /** See `AccessInvitePicker`: lets a host's own button send the invites not yet sent. */
  invitePendingRef?: MutableRefObject<(() => Promise<boolean>) | null>
}

/**
 * Who has an agent, and inviting more: the people with access, each with a
 * role to change or remove, under a field that finds teammates by name or
 * email. Auth mode only (the /access endpoints are AgentAdmin()-guarded).
 * The Share popover's Invite pane and the create flow's teammates step are
 * this one pane at two sizes.
 */
export function AgentMembersPane({ agentSlug, size = 'popover', inputRef, showAgents = false, invitePendingRef }: AgentMembersPaneProps) {
  const queryClient = useQueryClient()
  const [error, setError] = useState<string | null>(null)
  const [inviteRole, setInviteRole] = useState<AgentRole>('user')
  const trigger = ROLE_TRIGGER[size]

  const invalidateAccess = () => {
    queryClient.invalidateQueries({ queryKey: ['agent-members', agentSlug] })
    queryClient.invalidateQueries({ queryKey: ['agent-invite-candidates', agentSlug] })
    queryClient.invalidateQueries({ queryKey: ['my-agent-roles'] })
  }

  const { data: accessList, isLoading, isError: membersError, refetch: refetchMembers } = useAgentMembers(agentSlug)

  const changeRole = useMutation({
    meta: { skipGlobalErrorToast: true },
    mutationFn: async ({ userId, role }: { userId: string; role: AgentRole }) => {
      const res = await apiFetch(`/api/agents/${agentSlug}/access/${userId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role }),
      })
      if (!res.ok) {
        const data = await res.json()
        throw new Error(data.error || 'Failed to change role')
      }
    },
    onMutate: () => setError(null),
    onSuccess: invalidateAccess,
    onError: (err: Error) => setError(err.message),
  })

  const removeAccess = useMutation({
    meta: { skipGlobalErrorToast: true },
    mutationFn: async (userId: string) => {
      const res = await apiFetch(`/api/agents/${agentSlug}/access/${userId}`, {
        method: 'DELETE',
      })
      if (!res.ok) {
        const data = await res.json()
        throw new Error(data.error || 'Failed to remove access')
      }
    },
    onMutate: () => setError(null),
    onSuccess: invalidateAccess,
    onError: (err: Error) => setError(err.message),
  })

  const ownerCount = accessList?.filter((e) => e.role === 'owner').length ?? 0

  const renderMemberAction = (entry: AgentMember) => {
    const isLastOwner = entry.role === 'owner' && ownerCount <= 1
    return (
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <span>
              {/* Remove lives inside the role dropdown (Notion-style);
                  the sentinel value routes to the delete mutation. */}
              <Select
                value={entry.role}
                onValueChange={(role) => {
                  if (role === REMOVE_SENTINEL) {
                    removeAccess.mutate(entry.id)
                  } else {
                    changeRole.mutate({ userId: entry.id, role: role as AgentRole })
                  }
                }}
              >
                <SelectTrigger
                  className={cn('w-auto shrink-0 gap-1 border-none bg-transparent text-muted-foreground shadow-none hover:text-foreground focus:ring-0 focus-visible:ring-1 focus-visible:ring-ring', trigger.member)}
                  data-testid={`access-role-${entry.id}`}
                >
                  <SelectValue>{ROLE_LABELS[entry.role]}</SelectValue>
                </SelectTrigger>
                <SelectContent align="end" className="w-64">
                  <RoleSelectItems />
                  <SelectSeparator />
                  {/* Only Remove is guarded for the last owner — the role
                      options stay viewable; demotion is server-guarded. */}
                  <SelectItem
                    value={REMOVE_SENTINEL}
                    disabled={isLastOwner}
                    className="pr-8 text-[11px] text-destructive focus:text-destructive"
                    data-testid={`access-remove-${entry.id}`}
                  >
                    Remove
                  </SelectItem>
                </SelectContent>
              </Select>
            </span>
          </TooltipTrigger>
          {isLastOwner && (
            <TooltipContent>
              Cannot remove the last owner
            </TooltipContent>
          )}
        </Tooltip>
      </TooltipProvider>
    )
  }

  return (
    <AccessInvitePicker key={agentSlug} size={size}
      target={{ kind: 'agent', id: agentSlug }} members={accessList ?? []} renderMemberAction={renderMemberAction}
      additionalMembers={showAgents && <AgentShareRows agentSlug={agentSlug} />}
      role={inviteRole} inputRef={inputRef} onGranted={invalidateAccess} invitePendingRef={invitePendingRef}
      // After an invite the next one starts over: the default role, no stale error.
      onComplete={() => { setInviteRole('user'); setError(null) }} error={error}
      membersStatus={isLoading ? (
        <div className="flex items-center justify-center py-6"><Loader2 aria-label="Loading members" className="size-4 animate-spin text-muted-foreground" /></div>
      ) : membersError ? (
        <div className="px-2 py-4 text-center text-xs text-muted-foreground">
          Could not load members. <button type="button" className="underline" onClick={() => void refetchMembers()}>Try again</button>
        </div>
      ) : undefined}
      roleControl={<Select value={inviteRole} onValueChange={v => setInviteRole(v as AgentRole)}>
        <SelectTrigger className={cn('w-auto shrink-0 gap-1 border-none bg-transparent text-muted-foreground shadow-none hover:text-foreground focus:ring-0 focus-visible:ring-1 focus-visible:ring-ring', trigger.invite)}
          aria-label="Invite role" data-testid="invite-role-select">
          <SelectValue>{ROLE_LABELS[inviteRole]}</SelectValue>
        </SelectTrigger>
        <SelectContent align="end" className="w-64"><RoleSelectItems /></SelectContent>
      </Select>}
    />
  )
}
