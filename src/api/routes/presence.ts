import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { zValidator } from '@hono/zod-validator'
import { resolveAgentSlugs } from '@shared/lib/agent-actor/agent-catalog'
import { ReduceRecordExhaustedError } from '@shared/lib/app-state'
import { defineFixedWindow } from '@shared/lib/app-state/fixed-window'
import { isAuthMode } from '@shared/lib/auth/mode'
import { getViewerUserId } from '@shared/lib/auth/ownership'
import {
  presenceBatchRequestSchema, presenceBatchResponseSchema, presenceLocationAgent, presenceReportSchema,
  type PresenceLocation, type PresentPerson,
} from '@shared/lib/presence/presence-schema'
import { peopleWhoCanOpen } from '@shared/lib/presence/presence-audience'
import { announcePresenceChanged, readPresence, reportPresence, signalPresenceReportDropped } from '@shared/lib/presence/presence-store'
import { getUserSummaries } from '@shared/lib/services/user-profile-service'
import { announceInterest } from '@shared/lib/presence/presence-interest'
import { Authenticated, getRequestSessionId, getMeetingParticipant, getReadableAgentIds, resolveReadableAgent } from '../middleware/auth'

// A report is a location, a tab id and at most 1 KB of details; a batch is at most 100 slugs.
const PRESENCE_BODY_MAX_BYTES = 32 * 1024

/**
 * Reports one person may post in a minute, over all their tabs. Honest use is
 * far below it: a visible tab reports twice a minute and once per change of
 * route or details, so eight tabs leave room for more than a hundred changes
 * a minute. Each report is a compare-and-set on the person's record and may
 * make everyone reading an agent refetch, which is what a flood would cost.
 */
export const PRESENCE_REPORTS_PER_MINUTE = 240
const presenceReportRateLimit = defineFixedWindow({ name: 'rate:presence-report', limit: PRESENCE_REPORTS_PER_MINUTE, windowMs: 60_000 })

type LocationCheck = { ok: true; location: PresenceLocation } | { ok: false; status: 403 | 404; error: string }

/**
 * A location on an agent counts only where the reporter could be: an agent
 * they can open (AgentRead, so Viewers too), and a session that is that
 * agent's own. Otherwise a report would show the caller in someone else's
 * agent, and announce on its channel. The slug is stored as the agent's id,
 * which every read is keyed by. A dashboard slug is not checked: it would
 * cost a workspace listing per heartbeat, and a slug no dashboard has is
 * shown nowhere.
 */
async function checkLocation(c: Context, location: PresenceLocation): Promise<LocationCheck> {
  if (location.kind === 'app') return { ok: true, location }
  const resolved = await resolveReadableAgent(c, location.agentSlug)
  if (!resolved.ok) return resolved
  if (location.kind === 'session' && !(await resolved.agent.sessions.isKnown(location.sessionId))) {
    return { ok: false, status: 404, error: 'Session not found' }
  }
  return { ok: true, location: { ...location, agentSlug: resolved.agent.slug } }
}

/**
 * POST /api/presence: a visible tab reports its location on an agent every
 * 30 s, when it moves or its details change, and says when it leaves
 * (docs/presence.md). Only the reporter's own record is written.
 *
 * Anyone who can open an agent is shown on it while they are there, Viewers
 * included. There is no way to be on an agent without being shown.
 */
const presence = new Hono()
presence.use('*', Authenticated())
presence.post('/',
  bodyLimit({ maxSize: PRESENCE_BODY_MAX_BYTES }),
  async (c) => {
    // One principal and nobody to show it to: accepted and dropped, so the
    // client needs no second code path. A meeting participant has no tab in
    // the app to report.
    if (!isAuthMode() || getMeetingParticipant(c)) return c.json({ ok: true })
    const userId = getViewerUserId(c)
    if (!userId) return c.json({ error: 'Unauthorized' }, 401)

    // An AppState failure is thrown: the report fails rather than going through uncounted.
    const hit = await presenceReportRateLimit.hit(presenceReportRateLimit.key(userId))
    if (!hit.admitted) return c.json({ error: 'Too many presence reports. Please slow down.' }, 429)

    const parsed = presenceReportSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'Invalid presence report' }, 400)
    let report = parsed.data
    if (report.state === 'here') {
      const checked = await checkLocation(c, report.location)
      if (!checked.ok) return c.json({ error: checked.error }, checked.status)
      report = { ...report, location: checked.location }
    }

    try {
      const { changedAgents, move, acceptedUntil } = await reportPresence(userId, report)
      const login = getRequestSessionId(c)
      if (login && acceptedUntil) announceInterest(userId, login, report, acceptedUntil)
      // The old agent and the new one when a tab moved between them; none for
      // a page outside any agent, which nobody reads yet.
      for (const agentSlug of changedAgents) announcePresenceChanged(agentSlug, move)
    } catch (error) {
      // This person's own tabs wrote at once more often than the write
      // retries. The tab reports again within 30 s, so this is a report not
      // kept, and not an error to hand the browser.
      if (!(error instanceof ReduceRecordExhaustedError)) throw error
      signalPresenceReportDropped('write-contended', report.state === 'here' ? presenceLocationAgent(report.location) : null)
    }
    return c.json({ ok: true })
  },
)
export default presence

/**
 * POST /api/agents/presence/batch: who is on each of the agents asked about,
 * and where. Collection route, shaped like the members batch: mounted after
 * Authenticated(), before /:id/* resolution, and each slug answers for itself
 * (200, 403 or 404). Profiles come with it, so a person who is here without
 * being a member (an admin) still has a name and a face.
 *
 * One query for the people who can open the readable agents, then one read of
 * their records. Of each record only the tabs on the agent asked about are
 * kept (`readPresence`), so a reader of one agent never learns where its
 * people are in another.
 */
export const agentPresenceBatch = new Hono().post('/',
  bodyLimit({ maxSize: PRESENCE_BODY_MAX_BYTES }),
  zValidator('json', presenceBatchRequestSchema),
  async (c) => {
    if (!isAuthMode()) return c.notFound()
    const resolved = [...await resolveAgentSlugs(c.req.valid('json').agentSlugs)]
    const ids = [...new Set(resolved.flatMap(([, id]) => id ? [id] : []))]
    const readable = await getReadableAgentIds(c, ids)
    const presence = await readPresence(await peopleWhoCanOpen([...readable]))
    const profiles = await getUserSummaries([...presence.values()].flatMap(here => here.map(entry => entry.userId)))
    const hereIn = (id: string): PresentPerson[] => (presence.get(id) ?? []).flatMap(({ userId, place, details, since, version }) => {
      // A person deleted since their last report has no profile, and is not here.
      const profile = profiles.get(userId)
      return profile
        ? [{ id: profile.id, name: profile.name, email: profile.email, image: profile.image, avatarColor: profile.avatarColor, place, since, version, ...(details ? { details } : {}) }]
        : []
    })
    return c.json(presenceBatchResponseSchema.parse(Object.fromEntries(resolved.map(([slug, id]) => [
      slug,
      !id ? { status: 404 } : !readable.has(id) ? { status: 403 } : { status: 200, here: hereIn(id) },
    ]))))
  },
)
