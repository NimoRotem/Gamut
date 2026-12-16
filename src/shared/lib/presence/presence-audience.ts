/**
 * Whose presence records a read of an agent looks at: the people who can
 * open it now. Presence is stored per person, so "who is on agent X" starts
 * from X's people, not from a record of X.
 */
import { eq, sql } from 'drizzle-orm'
import { db } from '@shared/lib/db'
import { inList } from '@shared/lib/db/bound-parameters'
import { agentAcl, user } from '@shared/lib/db/schema'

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
