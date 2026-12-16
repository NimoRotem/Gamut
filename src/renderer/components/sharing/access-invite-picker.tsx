import { useEffect, useRef, useState, type MutableRefObject, type ReactNode, type RefObject } from 'react'
import { useMutation } from '@tanstack/react-query'
import { Check, Loader2, Users, X } from 'lucide-react'
import { useUser } from '@renderer/context/user-context'
import { Button } from '@renderer/components/ui/button'
import { UserAvatar } from '@renderer/components/ui/user-avatar'
import { NotOnGamutBadge } from '@renderer/components/agents/not-on-gamut-badge'
import { accessUrl, useInviteCandidates, type ShareTarget } from '@renderer/hooks/use-invite-candidates'
import { apiFetch } from '@renderer/lib/api'
import { cn } from '@shared/lib/utils/cn'
import { candidateKey, type InviteCandidate } from '@shared/lib/team-directory/candidate-schema'
import type { AgentRole } from '@shared/lib/types/agent'

interface AccessMember {
  id: string | null
  name: string
  email?: string
  image?: string | null
  invited?: boolean
}

/**
 * The picker at a popover's scale (11px rows in one scrolling list), or a
 * page's: the create flow's teammates step lays the same picker out like the
 * add-ons step beside it, each group of rows in a card under a quiet label,
 * with the page doing the scrolling.
 */
export type AccessPickerSize = 'popover' | 'page'

const SIZES = {
  popover: {
    invite: 'px-3 pb-4 pt-5',
    field: 'min-h-8 rounded-item border px-1.5 py-0.5 has-[input:focus]:ring-1 has-[input:focus]:ring-ring',
    chip: 'text-[11px]',
    input: 'h-6 text-[11px]',
    role: 'h-6 text-[11px]',
    button: 'h-8 text-[11px]',
    alert: 'px-3 pb-2 text-[11px]',
    list: 'overflow-y-auto px-1 pb-2',
    label: 'px-2 pb-1 text-[11px] text-muted-foreground',
    labelFirst: 'pt-0.5',
    labelAfter: 'pt-2',
    rows: '',
    row: 'gap-2 rounded-item px-2 py-1.5',
    name: 'text-[11px]',
    detail: 'text-[11px]',
    status: 'px-2 py-4 text-[11px]',
    avatar: 28,
  },
  page: {
    invite: 'pb-6',
    // A soft grey well with no ring, as the name step's field is: it is
    // focused on arrival, and the caret says where typing goes.
    field: 'min-h-11 rounded-control bg-muted px-2.5 py-1.5',
    chip: 'bg-background text-xs',
    input: 'h-8 text-sm',
    role: 'h-8 text-xs',
    button: 'h-11 px-5 text-sm',
    alert: 'pb-3 text-xs',
    list: '',
    label: 'mb-2 text-xs font-normal text-muted-foreground/70',
    labelFirst: '',
    labelAfter: 'mt-5',
    rows: 'divide-y overflow-hidden rounded-card border bg-card/50',
    row: 'gap-3 px-4 py-3',
    name: 'text-sm',
    detail: 'text-xs',
    status: 'py-6 text-xs',
    avatar: 32,
  },
} as const

interface AccessInvitePickerProps<T extends AccessMember> {
  target: ShareTarget
  members: readonly T[]
  renderMemberAction: (member: T) => ReactNode
  /** Omit the role for a read-only roster. */
  role?: AgentRole
  roleControl?: ReactNode
  onGranted: () => void
  onComplete?: () => void
  inputRef?: RefObject<HTMLInputElement>
  additionalMembers?: ReactNode
  membersStatus?: ReactNode
  error?: string | null
  size?: AccessPickerSize
  /**
   * For a host with its own way forward (the create flow's Done): invites
   * whoever is picked and not yet invited, and answers whether all of them
   * went through. Nobody picked is a yes.
   */
  invitePendingRef?: MutableRefObject<(() => Promise<boolean>) | null>
}

export function AccessInvitePicker<T extends AccessMember>({
  target, members, renderMemberAction, role, roleControl, onGranted, onComplete, inputRef, membersStatus, additionalMembers, error,
  size = 'popover', invitePendingRef,
}: AccessInvitePickerProps<T>) {
  const { user } = useUser()
  const sizes = SIZES[size]
  const localInput = useRef<HTMLInputElement>(null)
  const input = inputRef ?? localInput
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<InviteCandidate[]>([])
  const [inviteError, setInviteError] = useState('')
  const candidates = useInviteCandidates(target, query, !!role)
  const grant = useMutation({
    meta: { skipGlobalErrorToast: true },
    mutationFn: async (batch: { people: InviteCandidate[]; role: AgentRole }) => {
      const succeeded = new Set<string>()
      const failures: string[] = []
      for (const person of batch.people) {
        try {
          const identity = person.kind === 'directory' ? { directoryRef: person.directoryRef } : { userId: person.id }
          const response = await apiFetch(accessUrl(target), {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...identity, role: batch.role }),
          })
          if (!response.ok) {
            const body = await response.json().catch(() => null)
            throw new Error(body?.error ?? 'Could not grant access')
          }
          succeeded.add(candidateKey(person))
        } catch (err) {
          failures.push(`${person.name}: ${err instanceof Error ? err.message : 'Could not grant access'}`)
        }
      }
      return { succeeded, failures }
    },
    onMutate: () => setInviteError(''),
    onSuccess: ({ succeeded, failures }) => {
      if (succeeded.size) onGranted()
      setSelected(previous => previous.filter(person => !succeeded.has(candidateKey(person))))
      setInviteError(failures.join('\n'))
      if (!failures.length) {
        setQuery('')
        onComplete?.()
      }
    },
  })

  const invitePending = async () => {
    if (!role || !selected.length) return true
    return !(await grant.mutateAsync({ people: selected, role })).failures.length
  }
  useEffect(() => {
    if (!invitePendingRef) return
    invitePendingRef.current = invitePending
    return () => { invitePendingRef.current = null }
  })

  const filter = query.trim().toLowerCase()
  const matches = (person: { name: string; email?: string }) =>
    person.name.toLowerCase().includes(filter) || !!person.email?.toLowerCase().includes(filter)
  const visibleMembers = members.filter(matches)
  const ids = new Set(members.map(m => m.id))
  const emails = new Set(members.map(m => m.email?.toLowerCase()))
  const suggestions = (candidates.data ?? []).filter(person => matches(person) &&
    (person.kind === 'directory' ? !emails.has(person.email.toLowerCase()) : !ids.has(person.id)))
  const selectedIds = new Set(selected.map(candidateKey))
  function toggle(person: InviteCandidate) {
    const key = candidateKey(person)
    setSelected(previous => previous.some(p => candidateKey(p) === key)
      ? previous.filter(p => candidateKey(p) !== key) : [...previous, person])
    setQuery('')
    input.current?.focus()
  }

  return <>
    {role && <div className={sizes.invite}>
      <div className="flex items-start gap-2">
        <div className={cn('flex min-w-0 flex-1 items-start gap-1', sizes.field)}>
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
            {selected.map(person => {
              const key = candidateKey(person)
              return <span key={key} className={cn('flex items-center gap-1 rounded bg-muted px-1.5 py-0.5', sizes.chip,
                person.notOnGamut && 'border border-dashed border-muted-foreground/50 bg-transparent')} data-testid={`invite-chip-${key}`}>
                <UserAvatar user={{ ...person, id: key }} size={16} />
                <span className="max-w-32 truncate">{person.name}</span>
                <button type="button" aria-label={`Remove ${person.name} from invite`} disabled={grant.isPending}
                  className="text-muted-foreground hover:text-foreground" onClick={() => toggle(person)}><X className="size-3" /></button>
              </span>
            })}
            <input ref={input} aria-label="Invite by name or email" placeholder={selected.length ? '' : 'Invite by name or email...'}
              value={query} onChange={event => setQuery(event.target.value)} disabled={grant.isPending}
              onKeyDown={event => {
                if (event.key === 'Backspace' && !query) setSelected(previous => previous.slice(0, -1))
              }}
              className={cn('min-w-20 flex-1 bg-transparent px-1 outline-none placeholder:text-muted-foreground', sizes.input)}
              data-testid="invite-search-input" />
          </div>
          {roleControl ?? <span className={cn('flex items-center px-1 capitalize text-muted-foreground', sizes.role)}>{role}</span>}
        </div>
        <Button type="button" size="sm" className={cn('shrink-0', sizes.button)} disabled={grant.isPending}
          onClick={() => selected.length ? grant.mutate({ people: selected, role }) : input.current?.focus()} data-testid="invite-add-button">
          {grant.isPending ? <Loader2 aria-label="Inviting" className="size-4 animate-spin" /> : 'Invite'}
        </Button>
      </div>
    </div>}
    {(inviteError || error) && <p role="alert" className={cn('whitespace-pre-line text-destructive', sizes.alert)}>{inviteError || error}</p>}
    <div className={cn(sizes.list, size === 'popover' && (additionalMembers ? 'max-h-[min(60dvh,28rem)]' : 'max-h-72'))}>
      {membersStatus ?? <>
        {visibleMembers.length > 0 && <>
          <p className={cn(sizes.label, sizes.labelFirst)}>{filter ? 'Already shared with' : 'Members with access'}</p>
          <div className={sizes.rows}>
          {visibleMembers.map(member => <div key={member.id === null ? 'workspace' : `user:${member.id}`}
            className={cn('flex items-center hover:bg-accent/50', sizes.row)} data-testid={`access-entry-${member.id ?? 'workspace'}`}>
            {member.id === null ? <Users className="p-1 text-muted-foreground" style={{ width: sizes.avatar, height: sizes.avatar }} /> :
              <span className={cn(member.invited && 'opacity-50')}><UserAvatar user={{ ...member, id: member.id }} size={sizes.avatar} /></span>}
            <div className="min-w-0 flex-1">
              <div className={cn('flex min-w-0 items-center gap-1.5', sizes.name)}>
                <span className={cn('truncate', member.invited && 'opacity-50')}>{member.name}</span>
                {member.id === user?.id && <span className="text-muted-foreground"> (You)</span>}
                {member.invited && <NotOnGamutBadge label="Invite pending" />}
              </div>
              {member.email && <div className={cn('truncate text-muted-foreground', sizes.detail, member.invited && 'opacity-50')}>{member.email}</div>}
            </div>
            {renderMemberAction(member)}
          </div>)}
          </div>
        </>}
        {role && filter && <>
          {suggestions.length > 0 && <p className={cn(sizes.label, visibleMembers.length > 0 && sizes.labelAfter)}>Not shared with</p>}
          <div className={cn(suggestions.length > 0 && sizes.rows)}>
          {suggestions.map(person => {
            const key = candidateKey(person)
            const checked = selectedIds.has(key)
            return <button key={key} type="button" role="checkbox" aria-checked={checked} disabled={grant.isPending}
              onClick={() => toggle(person)} data-testid={`invite-user-result-${key}`}
              className={cn('flex w-full items-center text-left hover:bg-accent', sizes.row)}>
              <span className={cn(person.notOnGamut && 'opacity-50')}><UserAvatar user={{ ...person, id: key }} size={sizes.avatar} /></span>
              <div className="min-w-0 flex-1">
                <div className={cn('flex min-w-0 items-center gap-1.5', sizes.name)}>
                  <span className={cn('truncate', person.notOnGamut && 'opacity-50')}>{person.name}</span>
                  {person.notOnGamut && <NotOnGamutBadge />}
                </div>
                <div className={cn('truncate text-muted-foreground', sizes.detail, person.notOnGamut && 'opacity-50')}>
                  {person.email}{person.kind === 'directory' && ` · ${person.source}`}
                </div>
              </div>
              <span className={cn('flex size-4 shrink-0 items-center justify-center rounded-sm border border-primary shadow', checked && 'bg-primary text-primary-foreground')}>
                {checked && <Check className="size-3" />}
              </span>
            </button>
          })}
          </div>
          {candidates.isError && <p role="alert" className="px-2 py-2 text-xs text-destructive">
            Could not load people. <button type="button" className="underline" onClick={() => void candidates.refetch()}>Try again</button>
          </p>}
        </>}
        {!visibleMembers.length && (!filter || !suggestions.length) && !candidates.isError &&
          <p role="status" className={cn('text-center text-muted-foreground', sizes.status)}>
            {filter ? (candidates.isFetching ? 'Searching…' : 'No users found') : `No users have access to this ${target.kind}.`}
          </p>}
      </>}
      {!filter && additionalMembers}
    </div>
  </>
}
