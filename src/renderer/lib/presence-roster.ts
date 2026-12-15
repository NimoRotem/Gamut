import type { AgentMember } from '@shared/lib/agent-members-schema'
import type { ApiLastWrote, ApiMessageSender, ApiSessionAgent, ApiSessionAgentParticipant, ApiSessionParticipant } from '@shared/lib/types/api'
import type { MemberAgent } from '@shared/lib/types/agent-sharing'

/** A writer's last message in the place (a session); null for someone who never wrote there, and for everyone on a dashboard. */
export interface RosterLastWrote {
  at: string
  messageId: string
}

/** The list's groups. Everyone is in exactly one. */
export type RosterGroup = 'here' | 'tookPart' | 'hasAccess'

/** A person in a place's roster. `role` is null for someone who is not a member (wrote and lost access, or an admin looking in). */
export interface RosterPerson {
  type: 'person'
  group: RosterGroup
  lastWrote: RosterLastWrote | null
  key: string
  person: ApiMessageSender
  role: AgentMember['role'] | null
  isSelf: boolean
}

/** Another agent in a place's roster. Never the agent the place belongs to. */
export interface RosterAgent {
  type: 'agent'
  group: RosterGroup
  lastWrote: RosterLastWrote | null
  key: string
  agent: ApiSessionAgent
  /** Here because a session of its own is waiting for this one's answer: the list says so instead of when it last wrote. */
  waiting: boolean
}

export type RosterEntry = RosterPerson | RosterAgent

/**
 * Everyone a place's list names (a session's or a dashboard's), each in
 * exactly one group. The row of faces draws `here` and `tookPart`;
 * `hasAccess` (members who never wrote there and are not there) is in the
 * list only: access belongs to the agent, and already shows on its own row.
 */
export interface PresenceRoster {
  here: RosterEntry[]
  tookPart: RosterEntry[]
  hasAccess: RosterEntry[]
}

export function rosterEntryName(entry: RosterEntry): string {
  return entry.type === 'agent' ? entry.agent.name : entry.person.name || entry.person.email
}

/**
 * Sorts the people and agents of a place into the list's groups. A
 * dashboard has no messages, so its caller passes no participants and its
 * took part group stays empty.
 * - Here now: the people who have the place open in a visible tab, then the
 *   other agents waiting on a session's answer (`agentsHere`: a session of
 *   theirs invoked this one and waits for it to finish).
 * - Took part: who wrote and is not here, in the order they first wrote. From
 *   the session's message authors, so other agents are among them.
 * - Has access: the agent's remaining members. Invited members have no
 *   account yet and are left out, as the member stack leaves them out.
 */
export function buildPresenceRoster({ selfId, here, agentsHere = [], participants, agentParticipants, members, memberAgents }: {
  selfId: string | null
  here: readonly ApiMessageSender[]
  agentsHere?: readonly ApiSessionAgent[]
  participants: readonly ApiSessionParticipant[]
  agentParticipants: readonly ApiSessionAgentParticipant[]
  members: readonly AgentMember[]
  memberAgents: readonly MemberAgent[]
}): PresenceRoster {
  const roles = new Map(members.map(member => [member.id, member.role]))
  const lastWrote = ({ lastWroteAt, lastMessageId }: ApiLastWrote): RosterLastWrote | null =>
    lastWroteAt && lastMessageId ? { at: lastWroteAt, messageId: lastMessageId } : null
  const wrote = new Map(participants.map(participant => [participant.id, lastWrote(participant)]))
  const person = (profile: ApiMessageSender, group: RosterGroup): RosterPerson => ({
    type: 'person', group, key: `user:${profile.id}`, lastWrote: wrote.get(profile.id) ?? null,
    person: { id: profile.id, name: profile.name, email: profile.email, image: profile.image, avatarColor: profile.avatarColor },
    role: roles.get(profile.id) ?? null, isSelf: profile.id === selfId,
  })
  const agentWrote = new Map(agentParticipants.map(from => [from.slug, lastWrote(from)]))
  const agent = (from: ApiSessionAgent, group: RosterGroup, waiting = false): RosterAgent => ({
    type: 'agent', group, key: `agent:${from.slug}`, lastWrote: agentWrote.get(from.slug) ?? null, agent: { slug: from.slug, name: from.name, avatar: from.avatar }, waiting,
  })

  const listed = new Set<string>()
  // Each group takes whoever the groups before it did not.
  const fresh = (entries: RosterEntry[]) => entries.filter(entry => !listed.has(entry.key) && listed.add(entry.key))
  // The viewer first: the list opens on "you".
  const hereNow = fresh([
    ...[...here].sort((a, b) => Number(b.id === selfId) - Number(a.id === selfId)).map(profile => person(profile, 'here')),
    ...agentsHere.map(from => agent(from, 'here', true)),
  ])
  const tookPart = fresh([...participants.map(profile => person(profile, 'tookPart')), ...agentParticipants.map(from => agent(from, 'tookPart'))])
  const hasAccess = fresh([
    ...members.filter(member => !member.invited).map(member => person(member, 'hasAccess')),
    ...memberAgents.map(from => agent(from, 'hasAccess')),
  ])
  return { here: hereNow, tookPart, hasAccess }
}

/**
 * Whether the row draws the viewer. On the place's own page it does not: they
 * know they are there. Elsewhere (agent home's session rows) it does, like
 * anyone else: they are here only when another tab of theirs is.
 */
export interface RosterViewer {
  withViewer: boolean
}

/** The faces of the row: who is here, then who took part. */
export function rosterRowEntries(roster: PresenceRoster, { withViewer }: RosterViewer = { withViewer: false }): RosterEntry[] {
  return [...roster.here, ...roster.tookPart].filter(entry => withViewer || !(entry.type === 'person' && entry.isSelf))
}

/** How many people a group names before it counts the rest. */
const NAMES_SAID = 3

/**
 * A group of people in words, for a screen reader or a tooltip: the first
 * three names, then "and N more". A big team's every name, read out before the
 * control says what it does, is a long wait; the list behind it names everyone.
 * The one rule for every place that says who is in a row of faces.
 */
export function nameAFewAndCountTheRest(names: readonly string[]): string {
  const said = names.slice(0, NAMES_SAID).join(', ')
  const rest = names.length - NAMES_SAID
  return rest > 0 ? `${said} and ${rest} more` : said
}

/**
 * The row in words, for a screen reader: the faces themselves are decoration.
 * Each group counts its own rest. With nobody here it says so: "nobody else"
 * where the viewer is (their own page), "nobody" where they are not.
 */
export function rosterSentence(roster: PresenceRoster, viewer: RosterViewer = { withViewer: false }): string {
  const names = (group: RosterGroup) => rosterRowEntries(roster, viewer).filter(entry => entry.group === group).map(rosterEntryName)
  const here = names('here')
  const tookPart = names('tookPart')
  const parts = [here.length ? `Here now: ${nameAFewAndCountTheRest(here)}` : viewer.withViewer ? 'Nobody is here' : 'Nobody else is here']
  if (tookPart.length) parts.push(`Took part: ${nameAFewAndCountTheRest(tookPart)}`)
  return `${parts.join('. ')}. Show everyone`
}
