import { Close as PopoverClose } from '@radix-ui/react-popover'
import { useNavigate } from '@tanstack/react-router'
import { ArrowUpRight, UserPlus } from 'lucide-react'
import { useMemo, type KeyboardEvent, type ReactNode, type SyntheticEvent } from 'react'
import { formatCompactDistance } from '@renderer/components/connections/utils'
import { useMinuteClock } from '@renderer/hooks/use-minute-clock'
import { AgentFace } from '@renderer/components/agents/agent-face'
import { AgentSharePopover } from '@renderer/components/agents/agent-share-popover'
import { MemberRosterPopover } from '@renderer/components/sharing/member-roster-popover'
import { Button } from '@renderer/components/ui/button'
import { UserAvatar } from '@renderer/components/ui/user-avatar'
import { AVATAR_FACE_KIND_CLASS, UserAvatarStack, type AvatarFaceKind } from '@renderer/components/ui/user-avatar-stack'
import { useUser } from '@renderer/context/user-context'
import { getUserImage } from '@shared/lib/user-profile-schema'
import { personColorOf } from '@shared/lib/person-color'
import { useAgentMemberAgents } from '@renderer/hooks/use-agent-member-agents'
import { useAgentMembers } from '@renderer/hooks/use-agent-members'
import { useAgentPresence } from '@renderer/hooks/use-presence'
import { useSession } from '@renderer/hooks/use-sessions'
import { presencePlaceKey, type PresencePlace, type PresentPerson } from '@shared/lib/presence/presence-schema'
import { cn } from '@shared/lib/utils/cn'
import type { ApiMessageSender, ApiSessionAgent, ApiSessionAgentParticipant, ApiSessionParticipant } from '@shared/lib/types/api'
import {
  buildPresenceRoster, rosterEntryName, rosterRowEntries, rosterSentence,
  type PresenceRoster, type RosterEntry, type RosterGroup,
} from '@renderer/lib/presence-roster'

const NO_PEOPLE: never[] = []

/**
 * The places a row of faces stands for: the two kinds people can be in
 * together. Presence also says when someone is on another page of an agent
 * (its home, its settings); no row is drawn for those.
 */
export type PresenceRowPlace = Extract<PresencePlace, { kind: 'session' | 'dashboard' }>

/** How a face of each group is drawn: here in full color, everyone else as away. */
const FACE_KIND: Record<RosterGroup, AvatarFaceKind> = { here: 'here', tookPart: 'away', hasAccess: 'away' }
/**
 * What a list line says under the name of someone with no last message, by
 * the kind of place. In a session that is worth saying. A dashboard has no
 * messages, so it says who they are instead, as the member list does: a
 * person's email, and for an agent (which has none) that it has access.
 */
const NO_LAST_MESSAGE_LINE: Record<PresenceRowPlace['kind'], (entry: RosterEntry) => string> = {
  session: () => 'Has not written here',
  dashboard: entry => entry.type === 'person' ? entry.person.email : 'Has access to this agent',
}

/** A waiting agent's line: that is why it is here, so it wins over when it last wrote. */
const WAITING_LINE = 'Waiting for an answer here'

function Group({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="pt-1 first:pt-0" aria-label={title}>
      <div className="flex h-7 items-center justify-between px-2">
        <h3 className="text-[11px] font-medium text-muted-foreground">{title}</h3>
        {action}
      </div>
      <ul>{children}</ul>
    </section>
  )
}

/**
 * One person or agent in the list. Someone who wrote here is a button: it
 * takes the thread to their last message, through the `message` search
 * parameter the thread already lands on (a mention's click target), which
 * loads older pages of a long thread until the message is there.
 */
function EntryRow({ entry, place, testId, onJump }: {
  entry: RosterEntry
  place: PresenceRowPlace['kind']
  testId: string
  onJump: (messageId: string) => void
}) {
  const kind = FACE_KIND[entry.group]
  const name = rosterEntryName(entry)
  const wrote = entry.lastWrote ? `Last wrote ${formatCompactDistance(new Date(entry.lastWrote.at))}` : null
  const body = (
    <>
      {entry.type === 'agent'
        ? <AgentFace agent={entry.agent} size={28} className={AVATAR_FACE_KIND_CLASS[kind]} />
        : <UserAvatar user={entry.person} size={28} className={AVATAR_FACE_KIND_CLASS[kind]} />}
      <span className="min-w-0 flex-1 text-left">
        <span className="block truncate text-xs font-medium">
          {name}
          {entry.type === 'person' && entry.isSelf && <span className="font-normal text-muted-foreground"> (you)</span>}
        </span>
        <span className="block truncate text-[11px] text-muted-foreground">{entry.type === 'agent' && entry.waiting ? WAITING_LINE : wrote ?? NO_LAST_MESSAGE_LINE[place](entry)}</span>
      </span>
      {entry.lastWrote && (
        <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground opacity-0 group-hover/entry:opacity-100 group-focus-visible/entry:opacity-100" aria-hidden="true" />
      )}
      <span className="shrink-0 text-[11px] capitalize text-muted-foreground">{entry.type === 'agent' ? 'Agent' : entry.role}</span>
    </>
  )
  const messageId = entry.lastWrote?.messageId
  return (
    <li>
      {messageId
        ? (
          // Closing the list shows the thread it would otherwise cover.
          <PopoverClose asChild>
            <button
              type="button"
              className="group/entry flex w-full items-center gap-2 rounded-item px-2 py-1.5 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
              title="Go to their last message"
              aria-label={`${name}. ${wrote}. Go to their last message`}
              data-testid={`${testId}-jump-${entry.key}`}
              onClick={() => onJump(messageId)}
            >
              {body}
            </button>
          </PopoverClose>
        )
        : <div className="flex items-center gap-2 px-2 py-1.5">{body}</div>}
    </li>
  )
}

interface PresenceListProps {
  roster: PresenceRoster
  place: PresenceRowPlace['kind']
  testId: string
  onJump: (messageId: string) => void
  /** The Invite button, for someone who may share the agent. */
  invite: ReactNode
}

/** The list behind the faces: Here now, Took part, Has access. Each group shows only with someone in it, except Has access when it offers Invite. */
function PresenceList({ roster, place, testId, onJump, invite }: PresenceListProps) {
  const rows = (entries: RosterEntry[]) => entries.map(entry => <EntryRow key={entry.key} entry={entry} place={place} testId={testId} onJump={onJump} />)
  return (
    <div className="max-h-[420px] overflow-y-auto">
      {roster.here.length > 0 && <Group title="Here now">{rows(roster.here)}</Group>}
      {roster.tookPart.length > 0 && <Group title="Took part">{rows(roster.tookPart)}</Group>}
      {(roster.hasAccess.length > 0 || invite) && <Group title="Has access" action={invite}>{rows(roster.hasAccess)}</Group>}
    </div>
  )
}

/**
 * A session's list, with "Last wrote 5m ago" kept moving. The list mounts
 * only while it is open, so a page of rows that are closed (agent home)
 * does not re-render every minute, and a dashboard's list, which has no such
 * line, never ticks.
 */
function TickingPresenceList(props: PresenceListProps) {
  useMinuteClock()
  return <PresenceList {...props} />
}

/** How big the row is: `md` in a page header, `sm` on a row of a list (agent home's sessions). */
export type PresenceRowSize = 'md' | 'sm'

const SIZES: Record<PresenceRowSize, { stack: 'md' | 'sm'; maxFaces: number; trigger: string }> = {
  md: { stack: 'md', maxFaces: 5, trigger: 'px-1' },
  sm: { stack: 'sm', maxFaces: 4, trigger: 'h-6 px-0.5' },
}

/**
 * The row stands inside things that react to a click or a key: agent home's
 * session row opens the session on either. A click on the faces, or anywhere
 * in the list (which React bubbles through its portal to here), belongs to
 * the row alone. Only Enter and Space are stopped among keys: Escape has to
 * reach the popover's own listener to close it.
 */
const keepToTheRow = {
  onClick: (event: SyntheticEvent) => event.stopPropagation(),
  onContextMenu: (event: SyntheticEvent) => event.stopPropagation(),
  onKeyDown: (event: KeyboardEvent) => {
    if (event.key === 'Enter' || event.key === ' ') event.stopPropagation()
  },
}

/**
 * A row of faces for one place of an agent (a session or a dashboard), and
 * the list it opens (Here now, Took part, Has access). The one component
 * behind a session's header, a dashboard's header and agent home's session
 * rows, at `md` or `sm`: the same faces rule (here first in full color, took
 * part faded) and the same list at both sizes.
 *
 * The caller hands in who is here and who took part, so a list of rows asks
 * the server nothing per row. The members behind "Has access" are read here,
 * from the agent's one cached roster that every row shares.
 */
export function PresenceRow({ agentSlug, agentName, place, here, agentsHere = NO_PEOPLE, wrote, size, onItsOwnPage, testId, className }: {
  agentSlug: string
  agentName: string
  place: PresenceRowPlace
  /** Who has this place open now, without regard to the viewer (see `onItsOwnPage`). */
  here: readonly ApiMessageSender[]
  /** Agents waiting on the session, supplied by the detail or session list read. */
  agentsHere?: readonly ApiSessionAgent[]
  /** Who took part: a session's message authors, and nobody for a dashboard, which has none. */
  wrote: { people: readonly ApiSessionParticipant[]; agents: readonly ApiSessionAgentParticipant[] }
  size: PresenceRowSize
  /**
   * The row is on the place's own page (its header). There the viewer is here
   * by looking at it, so they head the list even before their own report has
   * come back, and are left out of the faces, which they know they are among;
   * and a jump to a message stays on the page. Elsewhere (agent home) the
   * viewer is drawn like anyone else, here only when another tab of theirs
   * is, and a jump opens the session.
   */
  onItsOwnPage: boolean
  /** `presence-row-session`, `presence-row-dashboard`, or with a session id on agent home: tests ask for each by name. */
  testId: string
  className?: string
}) {
  const navigate = useNavigate()
  const { isAdmin, canAdminAgent, user } = useUser()
  const { data: members } = useAgentMembers(agentSlug)
  const memberAgents = useAgentMemberAgents(agentSlug)

  const roster = buildPresenceRoster({
    selfId: user?.id ?? null,
    here: user && onItsOwnPage ? [{ id: user.id, name: user.name, email: user.email, image: getUserImage(user), avatarColor: personColorOf(user.avatarColor) }, ...here] : here,
    agentsHere,
    participants: wrote.people,
    agentParticipants: wrote.agents,
    members: members ?? NO_PEOPLE,
    memberAgents,
  })
  const withViewer = !onItsOwnPage
  const row = rosterRowEntries(roster, { withViewer })
  // Nobody to show: on its own page, nobody but the viewer.
  if (row.length === 0) return null
  const groupOf = new Map(row.map(entry => [entry.key, entry.group]))
  const canInvite = isAdmin || canAdminAgent(agentSlug)
  const sized = SIZES[size]

  const onJump = (messageId: string) => {
    if (onItsOwnPage) {
      // Replaces the entry: the thread drops the target again once it has
      // landed (also a replace), so a pushed entry would leave a Back step
      // that goes nowhere.
      void navigate({ to: '.', search: (prev: Record<string, unknown>) => ({ ...prev, message: messageId }), replace: true })
    } else if (place.kind === 'session') {
      // From another page: a step of its own, so Back returns there.
      void navigate({ to: '/agents/$slug/sessions/$sessionId', params: { slug: agentSlug, sessionId: place.sessionId }, search: { message: messageId } })
    }
  }
  const invite = canInvite && (
    <AgentSharePopover
      agentSlug={agentSlug}
      agentName={agentName}
      trigger={(
        <Button type="button" size="xs" variant="outline" className="h-6 px-2 text-[11px] [&_svg]:size-3" data-testid={`${testId}-invite`}>
          <UserPlus aria-hidden="true" />
          Invite
        </Button>
      )}
    />
  )
  const listProps: PresenceListProps = { roster, place: place.kind, testId, onJump, invite }

  return (
    <span className={cn('inline-flex shrink-0', className)} {...keepToTheRow}>
      <MemberRosterPopover
        users={NO_PEOPLE}
        variant="page"
        label={rosterSentence(roster, { withViewer })}
        rosterLabel={`People in this ${place.kind}`}
        className={sized.trigger}
        contentClassName="w-[320px]"
        testIds={{ trigger: testId, count: `${testId}-count`, list: `${testId}-list` }}
        trigger={(
          <UserAvatarStack
            presentPeopleFirst
            users={row.flatMap(entry => entry.type === 'person' ? [entry.person] : [])}
            agents={row.flatMap(entry => entry.type === 'agent' ? [entry.agent] : [])}
            maxFaces={sized.maxFaces}
            size={sized.stack}
            kindOf={face => FACE_KIND[groupOf.get('userId' in face ? `user:${face.userId}` : `agent:${face.agentSlug}`) ?? 'tookPart']}
            overflowClassName="bg-[color-mix(in_srgb,hsl(var(--foreground))_10%,hsl(var(--background)))] text-foreground"
            overflowTestId={`${testId}-count`}
          />
        )}
      >
        {place.kind === 'session' ? <TickingPresenceList {...listProps} /> : <PresenceList {...listProps} />}
      </MemberRosterPopover>
    </span>
  )
}

/** The rule the member stack uses: auth mode, and an agent a second person can open. */
function useIsShared(agentSlug: string): boolean {
  const { isAuthMode, agentMemberCount } = useUser()
  return isAuthMode && agentMemberCount(agentSlug) > 1
}

/** Who has this place of the agent open now, from the agent's presence. */
function usePeopleHereAt(agentSlug: string, place: PresencePlace): PresentPerson[] {
  const { data: presence } = useAgentPresence(agentSlug)
  const placeKey = presencePlaceKey(place)
  return (presence ?? NO_PEOPLE).filter(person => presencePlaceKey(person.place) === placeKey)
}

/**
 * The session header's row of faces: who is in this session now (people who
 * have it open, and other agents waiting on its answer) and who took part in
 * it, people and other agents. It shows only for an agent more than
 * one person can open, so a desktop or unshared agent's header is unchanged.
 * The session's own agent is never in it: its state already shows by the
 * composer.
 *
 * This is only the gate, as DashboardPresenceRow is. Everything that fetches
 * is in what it mounts, so a header that can never show the row (desktop, an
 * unshared agent) asks the server nothing.
 */
export function SessionPresenceRow({ agentSlug, agentName, sessionId }: {
  agentSlug: string
  agentName: string
  sessionId: string
}) {
  if (!useIsShared(agentSlug)) return null
  return <SharedSessionPresenceRow agentSlug={agentSlug} agentName={agentName} sessionId={sessionId} />
}

function SharedSessionPresenceRow({ agentSlug, agentName, sessionId }: {
  agentSlug: string
  agentName: string
  sessionId: string
}) {
  // The header already reads the session; this is the same cache entry.
  const { data: session } = useSession(sessionId, agentSlug)
  const place = useMemo((): PresenceRowPlace => ({ kind: 'session', sessionId }), [sessionId])
  const here = usePeopleHereAt(agentSlug, place)
  if (!session) return null
  return (
    <PresenceRow
      agentSlug={agentSlug} agentName={agentName} place={place} here={here} size="md" onItsOwnPage testId="presence-row-session"
      // Refetched when a wait opens or closes: the feed's `session_updated` for this session.
      agentsHere={session.agentsHere ?? NO_PEOPLE}
      wrote={{ people: session.participants ?? NO_PEOPLE, agents: session.agentParticipants ?? NO_PEOPLE }}
    />
  )
}

const NOBODY_WROTE = { people: NO_PEOPLE, agents: NO_PEOPLE }

/**
 * The dashboard header's row of faces: who has this dashboard open now. A
 * dashboard has no messages, so nobody "took part": the row is the people who
 * are here, and the list adds who has access.
 */
export function DashboardPresenceRow({ agentSlug, agentName, dashboardSlug }: {
  agentSlug: string
  agentName: string
  dashboardSlug: string
}) {
  if (!useIsShared(agentSlug)) return null
  return <SharedDashboardPresenceRow agentSlug={agentSlug} agentName={agentName} dashboardSlug={dashboardSlug} />
}

function SharedDashboardPresenceRow({ agentSlug, agentName, dashboardSlug }: {
  agentSlug: string
  agentName: string
  dashboardSlug: string
}) {
  const place = useMemo((): PresenceRowPlace => ({ kind: 'dashboard', dashboardSlug }), [dashboardSlug])
  const here = usePeopleHereAt(agentSlug, place)
  return <PresenceRow agentSlug={agentSlug} agentName={agentName} place={place} here={here} size="md" onItsOwnPage wrote={NOBODY_WROTE} testId="presence-row-dashboard" />
}
