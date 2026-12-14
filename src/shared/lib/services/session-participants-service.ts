import { and, asc, eq, isNotNull, ne, or, sql } from 'drizzle-orm'
import { db } from '@shared/lib/db'
import { inList } from '@shared/lib/db/bound-parameters'
import { agents, messageAuthor, user } from '@shared/lib/db/schema'
import { agentAvatarSchema, type AgentAvatar } from '@shared/lib/types/agent-avatar'
import { toUserProfile, userProfileFields } from '@shared/lib/services/user-profile-service'
import { onKey, sessionWaits } from '@shared/lib/session-waits'

/**
 * The most session ids sent with the statement: a bounded list (`?limit=`, at
 * most SESSIONS_LIST_MAX_LIMIT) fits. A longer one is the agent's whole session
 * list, which is not sent at all: the agent's rows are read and matched here.
 */
const MAX_SESSION_IDS_IN_STATEMENT = 100

/** When a writer last wrote in the session, and which message it was (the thread can land on it). */
export interface LastWrote {
  /** ISO time of their last message. */
  lastWroteAt: string
  /** That message's transcript id. */
  lastMessageId: string
}

export type SessionRosterPerson = ReturnType<typeof toUserProfile> & LastWrote

/** Another agent that wrote in a session, as its messages show it in the thread. */
export interface SessionAgentParticipant extends LastWrote {
  slug: string
  name: string
  avatar: AgentAvatar
}

/** Everyone who wrote in one session: the people, and the agents other than the session's own. */
export interface SessionRoster {
  people: SessionRosterPerson[]
  agents: SessionAgentParticipant[]
}

/** Exported for tests of the statement's shape. */
export function sessionRostersQuery(agentSlug: string, ids: ReadonlySet<string>) {
  // One statement and at most three bound parameters however many sessions there
  // are (Cloudflare D1 allows 100 per statement): the ids travel as one JSON
  // array read with `json_each` (`inList`).
  const named = ids.size <= MAX_SESSION_IDS_IN_STATEMENT
  // Group the history before sorting. The covering index keeps each writer's
  // messages together, including the NULL half of a person or agent identity.
  const writers = db
    .select({
      agentSlug: messageAuthor.agentSlug,
      sessionId: messageAuthor.sessionId,
      userId: messageAuthor.userId,
      authorAgentSlug: messageAuthor.authorAgentSlug,
      firstAt: sql<number>`min(${messageAuthor.createdAt})`.as('first_at'),
      lastAt: sql`max(${messageAuthor.createdAt})`.mapWith(messageAuthor.createdAt).as('last_at'),
    })
    .from(messageAuthor)
    .where(and(
      eq(messageAuthor.agentSlug, agentSlug),
      named ? inList(messageAuthor.sessionId, [...ids]) : undefined,
      // An integration's rows have neither. The session's own agent is not a
      // participant of its own session, whatever wrote the row.
      or(isNotNull(messageAuthor.userId), ne(messageAuthor.authorAgentSlug, agentSlug)),
    ))
    .groupBy(messageAuthor.agentSlug, messageAuthor.sessionId, messageAuthor.userId, messageAuthor.authorAgentSlug)
    .as('writers')

  // IS matches the NULL identity column. The final two index columns let
  // each writer seek directly to the largest id among ties at last_at.
  const lastMessageId = sql<string>`(
    select latest.id from message_author as latest
    where latest.agent_slug = ${writers.agentSlug}
      and latest.session_id = ${writers.sessionId}
      and latest.user_id is ${writers.userId}
      and latest.author_agent_slug is ${writers.authorAgentSlug}
      and latest.created_at = ${writers.lastAt}
    order by latest.id desc limit 1
  )`
  return db
    .select({
      sessionId: writers.sessionId,
      authorAgentSlug: writers.authorAgentSlug,
      lastMessageId,
      lastWroteAt: writers.lastAt,
      profile: userProfileFields(),
      agent: { name: agents.name, color: agents.avatarColor, shape: agents.avatarShape },
    })
    .from(writers)
    .leftJoin(user, eq(user.id, writers.userId))
    .leftJoin(agents, eq(agents.slug, writers.authorAgentSlug))
    .orderBy(asc(writers.firstAt), asc(writers.userId), asc(writers.authorAgentSlug))
}

/**
 * Who took part in each session, read from the message attribution rows (auth
 * mode records one per message): the people, and the agents other than the
 * session's own (`message_author.author_agent_slug` records an agent's
 * message), each in the order they first wrote and with their last message.
 * One statement however many sessions are asked for. A session nobody wrote
 * in, or only integrations did, is absent. A deleted person or agent is left
 * out: there is no name or avatar left to show.
 * Callers authorize the agent first; the sessions must belong to it.
 */
export async function getSessionRosters(
  agentSlug: string,
  sessionIds: readonly string[],
): Promise<Map<string, SessionRoster>> {
  const ids = new Set(sessionIds)
  if (ids.size === 0) return new Map()
  const rows = await sessionRostersQuery(agentSlug, ids).all()

  const bySession = new Map<string, SessionRoster>()
  for (const row of rows) {
    const { sessionId } = row
    // The agent's whole list is read when too many ids were asked for to send.
    if (!ids.has(sessionId)) continue
    const last: LastWrote = { lastWroteAt: row.lastWroteAt.toISOString(), lastMessageId: row.lastMessageId }
    let roster = bySession.get(sessionId)
    if (row.authorAgentSlug !== null) {
      const avatar = row.agent && agentAvatarSchema.safeParse({ color: row.agent.color, shape: row.agent.shape }).data
      if (!row.agent || !avatar) continue
      if (!roster) bySession.set(sessionId, roster = { people: [], agents: [] })
      roster.agents.push({ slug: row.authorAgentSlug, name: row.agent.name, avatar, ...last })
    } else if (row.profile) {
      if (!roster) bySession.set(sessionId, roster = { people: [], agents: [] })
      roster.people.push({ ...toUserProfile(row.profile), ...last })
    }
  }
  return bySession
}

/** Another agent shown with a session: its slug, and how its messages draw it. */
export type SessionAgent = Omit<SessionAgentParticipant, keyof LastWrote>

/**
 * The other agents that are "here" in each of these sessions: those with a
 * session of theirs waiting on its answer (an `invoke_agent` call whose wait
 * is open, `src/shared/lib/session-waits`). Each agent once per session, in
 * the order its first wait there opened. Never the session's own agent: its
 * state already shows by the composer. A deleted agent is left out, as its
 * rows go with it. A session nobody waits on is absent.
 *
 * The session read and the session list both answer from this, so a header
 * and an agent home row say the same. Two statements however many sessions:
 * the waits on the requested session keys, then the
 * waiting agents' names and faces.
 * Callers authorize the agent first.
 */
export async function getAgentsWaitingOnSessions(agentSlug: string, sessionIds: readonly string[]): Promise<Map<string, SessionAgent[]>> {
  if (sessionIds.length === 0) return new Map()
  const keys = sessionIds.map(sessionId => onKey({ kind: 'agent-session', agentSlug, sessionId }))
  const waits = (await sessionWaits.waitingOn('agent-session', keys))
    .filter(wait => wait.waiter.agentSlug !== agentSlug)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
  const slugsBySession = new Map<string, Set<string>>()
  for (const wait of waits) {
    const slugs = slugsBySession.get(wait.on.sessionId) ?? new Set<string>()
    slugsBySession.set(wait.on.sessionId, slugs.add(wait.waiter.agentSlug))
  }
  const allSlugs = [...new Set([...slugsBySession.values()].flatMap(slugs => [...slugs]))]
  if (allSlugs.length === 0) return new Map()
  const rows = await db.select({ slug: agents.slug, name: agents.name, color: agents.avatarColor, shape: agents.avatarShape })
    .from(agents).where(inList(agents.slug, allSlugs)).all()
  const faces = new Map(rows.flatMap((row) => {
    const avatar = agentAvatarSchema.safeParse({ color: row.color, shape: row.shape }).data
    return avatar ? [[row.slug, { slug: row.slug, name: row.name, avatar }] as const] : []
  }))
  const bySession = new Map<string, SessionAgent[]>()
  for (const [sessionId, slugs] of slugsBySession) {
    const here = [...slugs].flatMap(slug => faces.get(slug) ?? [])
    if (here.length) bySession.set(sessionId, here)
  }
  return bySession
}
