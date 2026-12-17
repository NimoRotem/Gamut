/**
 * Whose presence records a read of an agent looks at: the people who can
 * open it now. Presence is stored per person, so "who is on agent X" starts
 * from X's people, not from a record of X.
 */
import { and, eq, isNull, or, sql } from 'drizzle-orm'
import { db } from '@shared/lib/db'
import { inList } from '@shared/lib/db/bound-parameters'
import { agentAcl, authSession, user } from '@shared/lib/db/schema'

/**
 * Per agent, the ids of the people who can open it: its members (any role,
 * Viewers too, as AgentRead lets them in) and every admin, who can open any
 * agent. One statement for all agents in the batch. A person removed from
 * an agent drops out on the next read, even if their tab still reports.
 *
 * Callers authorize the reader on every agent first.
 */
export async function peopleWhoCanOpen(agentSlugs: readonly string[]): Promise<Map<string, string[]>> {
  const slugs = [...new Set(agentSlugs)]
  if (slugs.length === 0) return new Map()
  const audience = new Map(slugs.map(slug => [slug, new Set<string>()]))
  const rows = await presenceAudienceQuery(slugs).all()
  for (const row of rows) {
    if (row.agentSlug === null) {
      for (const people of audience.values()) people.add(row.userId)
    } else {
      audience.get(row.agentSlug)?.add(row.userId)
    }
  }
  return new Map([...audience].map(([slug, people]) => [slug, [...people]]))
}

// Look up memberships by agent instead of probing the ACL for every user.
// An admin applies to the entire batch. The per-agent sets above also cover
// admins with explicit memberships, so UNION ALL needs no deduplication sort.
export function presenceAudienceQuery(slugs: readonly string[]) {
  const admins = db.select({ userId: user.id, agentSlug: sql<string | null>`null` })
    .from(user)
    .where(eq(user.role, 'admin'))
  const members = db.select({ userId: agentAcl.userId, agentSlug: agentAcl.agentSlug })
    .from(agentAcl)
    .where(inList(agentAcl.agentSlug, slugs))
  return admins.unionAll(members)
}

/**
 * Check both ends at delivery, probing only this stream's reader and the
 * reporters. The reader needs the same live login that opened the stream
 * and a direct grant. An implicit admin can report even without a grant.
 */
export async function authorizedPresenceMovers(agentSlug: string, reader: string, sessionId: string, reporters: readonly string[]): Promise<Set<string>> {
  try {
    const rows = await db.select({ id: user.id, grant: agentAcl.role, expiresAt: authSession.expiresAt }).from(user)
      .innerJoin(authSession, and(eq(authSession.id, sessionId), eq(authSession.userId, reader)))
      .leftJoin(agentAcl, and(eq(agentAcl.userId, user.id), eq(agentAcl.agentSlug, agentSlug)))
      .where(and(
        inList(user.id, [reader, ...reporters]),
        eq(user.status, 'active'),
        or(isNull(user.banned), eq(user.banned, false)),
        or(eq(agentAcl.agentSlug, agentSlug), eq(user.role, 'admin')),
      )).all()
    // A slow query can outlive the login that opened the stream.
    if (!rows.some(row => row.id === reader && row.grant && row.expiresAt.getTime() > Date.now())) return new Set()
    return new Set(rows.map(row => row.id))
  } catch {
    // Drizzle errors can include session and participant IDs in the bound parameters.
    throw new Error('Presence authorization query failed')
  }
}
