import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Hono } from 'hono'
import { randomUUID } from 'node:crypto'
import { mutateSettings } from '@shared/lib/config/settings'
import { backgroundSettled } from '@shared/lib/background'
import type { GlobalFeedEvent } from '@shared/lib/notifications/global-feed'

// The store and the error reporter are the real ones, except where a test
// says what the next report's write does, or reads what was signaled.
const fake = vi.hoisted(() => ({
  nextReport: null as (() => Promise<{ changedAgents: readonly string[] }>) | null,
  captureMessage: vi.fn(),
  captureException: vi.fn(),
}))
vi.mock('@shared/lib/presence/presence-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/lib/presence/presence-store')>()
  const reportPresence: typeof actual.reportPresence = (...args) => {
    const override = fake.nextReport
    fake.nextReport = null
    return override ? override() : actual.reportPresence(...args)
  }
  return { ...actual, reportPresence }
})
vi.mock('@shared/lib/error-reporting', async (importOriginal) => ({
  ...await importOriginal<typeof import('@shared/lib/error-reporting')>(),
  captureMessage: fake.captureMessage,
  captureException: fake.captureException,
}))

let directory: string
let db: typeof import('@shared/lib/db')
let authModule: typeof import('@shared/lib/auth')
let members: typeof import('@shared/lib/services/agent-members-service')
let feedRoute: typeof import('../lib/notifications-feed')
let app: Hono

const agentSlug = '0123456789'
const privateAgent = 'private-agent'
/** A second shared agent: `user` is a member of both, `viewer` of the first only. */
const otherAgent = 'other-agent'
const KNOWN_SESSION = 'session-known'
const people: Record<string, { id: string; token: string }> = {}

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-presence-'))
  for (const slug of [agentSlug, privateAgent, otherAgent]) fs.mkdirSync(path.join(directory, 'agents', slug), { recursive: true })
  vi.stubEnv('SUPERAGENT_DATA_DIR', directory)
  vi.stubEnv('AUTH_MODE', 'true')
  vi.stubEnv('AUTH_PROVIDERS_JSON', '[]')
  vi.stubEnv('BETTER_AUTH_SECRET', 'presence-test-secret-0123456789abcdef0123456789abcdef')
  db = await import('@shared/lib/db')
  await db.openDatabase()
  await mutateSettings((s) => {
    s.auth = { signupMode: 'open', requireAdminApproval: false }
  })
  authModule = await import('@shared/lib/auth')
  members = await import('@shared/lib/services/agent-members-service')
  feedRoute = await import('../lib/notifications-feed')
  const { Authenticated } = await import('../middleware/auth')
  const { default: presence, agentPresenceBatch } = await import('./presence')
  // The route asks the agent whether a session is its own. These agents have
  // no live actor here, so the registry answers for one known session.
  const { agentRegistry } = await import('@shared/lib/agent-actor/registry')
  vi.spyOn(agentRegistry, 'get').mockReturnValue({
    sessions: { isKnown: async (id: string) => id === KNOWN_SESSION },
  } as ReturnType<typeof agentRegistry.get>)
  app = new Hono()
  app.use('/api/agents/*', Authenticated())
  app.route('/api/agents/presence/batch', agentPresenceBatch)
  app.route('/api/presence', presence)
  // The first account of a fresh install is the admin.
  for (const name of ['admin', 'owner', 'user', 'viewer', 'outsider']) {
    const result = await (await authModule.getAuth()).api.signUpEmail({ body: { name, email: `${name}@example.test`, password: 'PresenceTesting123!' } })
    people[name] = { id: result.user.id, token: result.token! }
  }
  const { agentAcl, agents } = await import('@shared/lib/db/schema')
  await db.db.insert(agents).values([agentSlug, privateAgent, otherAgent].map((slug) => ({ slug, name: slug, createdAt: new Date(0), runtime: 'local' }))).run()
  for (const [index, role] of ['owner', 'user', 'viewer'].entries()) {
    await db.db.insert(agentAcl).values({ id: randomUUID(), userId: people[role].id, agentSlug, role: role as 'owner' | 'user' | 'viewer', createdAt: new Date(index * 1000) }).run()
  }
  await db.db.insert(agentAcl).values({ id: randomUUID(), userId: people.outsider.id, agentSlug: privateAgent, role: 'owner', createdAt: new Date(0) }).run()
  await db.db.insert(agentAcl).values({ id: randomUUID(), userId: people.user.id, agentSlug: otherAgent, role: 'owner', createdAt: new Date(0) }).run()
})
afterAll(async () => {
  authModule.resetAuth()
  await db.closeDatabase()
  vi.unstubAllEnvs()
  fs.rmSync(directory, { recursive: true, force: true })
})

const headers = (name: string | null) => ({ 'content-type': 'application/json', ...(name ? { authorization: `Bearer ${people[name].token}` } : {}) })
const tab = (name: string) => `tab-${name}-00000000`
function post(name: string | null, body: unknown) {
  return app.request('/api/presence', { method: 'POST', headers: headers(name), body: typeof body === 'string' ? body : JSON.stringify(body) })
}
const sessionOn = (slug: string, sessionId = KNOWN_SESSION) => ({ kind: 'session', agentSlug: slug, sessionId })
const sessionPlace = { kind: 'session', sessionId: KNOWN_SESSION }
const hereAt = (name: string, location: unknown, details?: unknown) => post(name, { state: 'here', tabId: tab(name), location, ...(details ? { details } : {}) })
const hereIn = (name: string, slug = agentSlug) => hereAt(name, sessionOn(slug))
const leave = (name: string) => post(name, { state: 'left', tabId: tab(name) })
type PersonRead = { order?: { generation: string; sequence: number }; since?: number; id: string; name: string; avatarColor: string; place: unknown; details?: unknown }
async function batch(name: string | null, agentSlugs: string[]) {
  const response = await app.request('/api/agents/presence/batch', { method: 'POST', headers: headers(name), body: JSON.stringify({ agentSlugs }) })
  return { status: response.status, body: response.ok ? await response.json() as Record<string, { status: number; here?: PersonRead[] }> : null }
}
const hereOn = async (reader: string, slug = agentSlug) => (await batch(reader, [slug])).body?.[slug]?.here ?? []

/** A notifications stream for one person: every feed event it would send. */
async function openFeed(name: string, token = people[name].token, tabId?: string) {
  const session = await (await authModule.getAuth()).api.getSession({ headers: new Headers({ authorization: 'Bearer ' + token }) })
  if (!session) throw new Error('Expected a signed-in user')
  const seen: GlobalFeedEvent[] = []
  const controller = new AbortController()
  await feedRoute.openNotificationsFeed({ tabId: tabId ?? tab(name), sessionId: session.session.id, user: { id: people[name].id }, deliver: event => seen.push(event), signal: controller.signal, onLoadError: () => { throw new Error('feed load failed') } })
  // Existing move tests represent a viewer already watching this agent.
  if (tabId === undefined) {
    const { announceInterest } = await import('@shared/lib/presence/presence-interest')
    announceInterest(people[name].id, session.session.id, { state: 'here', tabId: tab(name), sequence: 0,
      location: { kind: 'agent', agentSlug, page: 'home' } }, Date.now() + 75_000)
    await backgroundSettled()
  }
  return { presenceHints: () => seen.filter(event => event.type === 'agent_presence_changed'), close: () => controller.abort() }
}

describe('POST /api/presence', () => {
  it.each(['owner', 'user', 'viewer', 'admin'])('shows a %s who has the session open, to anyone who can open the agent', async (name) => {
    expect((await hereIn(name)).status).toBe(200)
    expect(await hereOn('viewer')).toContainEqual({ id: people[name].id, name, email: `${name}@example.test`, image: null, avatarColor: expect.any(String), place: sessionPlace, since: expect.any(Number), order: expect.objectContaining({ generation: expect.any(String) }) })
    expect((await leave(name)).status).toBe(200)
    expect((await hereOn('viewer')).some(person => person.id === people[name].id)).toBe(false)
  })

  it.each(['viewer', 'admin'])('renews the session for a signed-in %s with one lookup beyond authentication', async (name) => {
    const displaySlug = `launch-${agentSlug}`
    expect((await hereIn(name, displaySlug)).status).toBe(200)
    await backgroundSettled()
    const select = vi.spyOn(db.getDb(), 'select')
    try {
      expect((await post(name, { state: 'left', tabId: tab('unused') })).status).toBe(200)
      const authReads = select.mock.calls.length
      select.mockClear()
      expect((await hereIn(name, displaySlug)).status).toBe(200)
      expect(select).toHaveBeenCalledTimes(authReads + 1)
    } finally {
      select.mockRestore()
    }
    expect((await hereOn('owner')).map(person => person.name)).toEqual([name])
  })

  it('refuses a location on an agent the reporter cannot open, signed out, and on an agent that does not exist', async () => {
    expect((await hereIn('outsider')).status).toBe(403)
    expect((await post(null, { state: 'here', tabId: tab('nobody'), location: sessionOn(agentSlug) })).status).toBe(401)
    expect((await hereIn('viewer', 'does-not-exist')).status).toBe(404)
    expect(await hereOn('owner')).toEqual([])
  })

  it('answers 404 for a session that is not this agent\'s, and shows nobody', async () => {
    expect((await hereAt('user', sessionOn(agentSlug, 'someone-elses-session'))).status).toBe(404)
    expect(await hereOn('owner')).toEqual([])
  })

  it('accepts any page of an agent, its home included', async () => {
    expect((await hereAt('viewer', { kind: 'agent', agentSlug, page: 'home' })).status).toBe(200)
    expect((await hereOn('owner')).map(person => [person.name, person.place])).toEqual([['viewer', { kind: 'agent', page: 'home' }]])
  })

  it('accepts a dashboard', async () => {
    expect((await hereAt('viewer', { kind: 'dashboard', agentSlug, dashboardSlug: 'revenue' })).status).toBe(200)
    expect((await hereOn('owner')).map(person => [person.name, person.place])).toEqual([['viewer', { kind: 'dashboard', dashboardSlug: 'revenue' }]])
  })

  it('accepts a page outside any agent, and shows it on none', async () => {
    expect((await hereAt('outsider', { kind: 'app', page: 'notifications' })).status).toBe(200)
    const { body } = await batch('admin', [agentSlug, privateAgent, otherAgent])
    expect(Object.values(body ?? {}).flatMap(answer => answer.here ?? [])).toEqual([])
  })

  it('gives readers the details the tab added', async () => {
    expect((await hereAt('user', sessionOn(agentSlug), { typing: true })).status).toBe(200)
    expect((await hereOn('viewer')).map(person => person.details)).toEqual([{ typing: true }])
  })

  it.each([
    ['not JSON', '{'],
    ['no state', { tabId: tab('user'), location: sessionOn(agentSlug) }],
    ['an unknown state', { state: 'lurking', tabId: tab('user'), location: sessionOn(agentSlug) }],
    ['here without a location', { state: 'here', tabId: tab('user') }],
    ['the old per-agent place', { state: 'here', tabId: tab('user'), place: sessionPlace }],
    ['an unknown kind of location', { state: 'here', tabId: tab('user'), location: { kind: 'settings' } }],
    ['a session without its agent', { state: 'here', tabId: tab('user'), location: sessionPlace }],
    ['a session location without its id', { state: 'here', tabId: tab('user'), location: { kind: 'session', agentSlug } }],
    ['details over the size cap', { state: 'here', tabId: tab('user'), location: sessionOn(agentSlug), details: { note: 'x'.repeat(2000) } }],
    ['details that nest', { state: 'here', tabId: tab('user'), location: sessionOn(agentSlug), details: { cursor: { x: 1, y: 2 } } }],
    ['no tab id', { state: 'here', location: sessionOn(agentSlug) }],
    ['an oversized tab id', { state: 'here', tabId: 'x'.repeat(65), location: sessionOn(agentSlug) }],
  ])('rejects a report with %s', async (_name, body) => {
    expect((await post('user', body)).status).toBe(400)
    expect(await hereOn('owner')).toEqual([])
  })

  it('keeps one person to a few tabs however many tab ids they send, and everyone else still shows', async () => {
    const { PRESENCE_TABS_PER_PERSON_MAX } = await import('@shared/lib/presence/presence-schema')
    for (let i = 0; i < 40; i++) {
      expect((await post('viewer', { state: 'here', tabId: `flood-tab-${i}-0000`, location: { kind: 'dashboard', agentSlug, dashboardSlug: `board-${i}` } })).status).toBe(200)
    }
    expect((await hereIn('owner')).status).toBe(200)
    const here = await hereOn('user')
    expect(here.filter(person => person.id === people.viewer.id)).toHaveLength(PRESENCE_TABS_PER_PERSON_MAX)
    expect(here.some(person => person.id === people.owner.id)).toBe(true)
  })

  it('answers 429 once a person is past their reports for the minute, and still serves everyone else', async () => {
    const { PRESENCE_REPORTS_PER_MINUTE } = await import('./presence')
    for (let i = 0; i < PRESENCE_REPORTS_PER_MINUTE; i++) expect((await hereIn('viewer')).status).toBe(200)
    const refused = await hereIn('viewer')
    expect(refused.status).toBe(429)
    expect(await refused.json()).toEqual({ error: 'Too many presence reports. Please slow down.' })
    expect((await hereIn('owner')).status).toBe(200)
  })

  it('answers a report whose write lost every retry as not kept, not as an error, and signals it', async () => {
    const { ReduceRecordExhaustedError } = await import('@shared/lib/app-state')
    fake.captureMessage.mockClear()
    fake.nextReport = () => Promise.reject(new ReduceRecordExhaustedError('changed under 64 updates in a row'))
    const response = await hereIn('user')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    expect(fake.captureMessage.mock.calls).toEqual([['Presence report dropped: write-contended', {
      level: 'warning',
      tags: { service: 'presence', operation: 'report', reason: 'write-contended', agentSlug },
    }]])
    // Nothing that names a person, a tab or a session leaves with the signal.
    expect(JSON.stringify(fake.captureMessage.mock.calls)).not.toMatch(new RegExp(`${people.user.id}|${tab('user')}|${KNOWN_SESSION}`))
  })

  it('still fails when the store fails some other way', async () => {
    fake.nextReport = () => Promise.reject(new Error('backend down'))
    expect((await hereIn('user')).status).toBe(500)
  })
})

describe('POST /api/agents/presence/batch', () => {
  it('answers each agent for itself: readable, forbidden, unknown', async () => {
    await hereIn('user')
    const { status, body } = await batch('viewer', [agentSlug, privateAgent, 'does-not-exist'])
    expect(status).toBe(200)
    expect(body?.[agentSlug]).toMatchObject({ status: 200, here: [{ id: people.user.id }] })
    expect(body?.[privateAgent]).toEqual({ status: 403 })
    expect(body?.['does-not-exist']).toEqual({ status: 404 })
  })

  it('never shows a reader where someone is on an agent the reader cannot open', async () => {
    // `user` can open both agents and is in the other one; `viewer` can open the first only.
    expect((await hereAt('user', sessionOn(otherAgent, KNOWN_SESSION))).status).toBe(200)
    const { body } = await batch('viewer', [agentSlug, otherAgent])
    expect(body?.[agentSlug]).toEqual({ status: 200, here: [] })
    expect(body?.[otherAgent]).toEqual({ status: 403 })
    expect(JSON.stringify(body)).not.toContain(KNOWN_SESSION)
    // Someone who can open the other agent sees them there.
    expect((await hereOn('admin', otherAgent)).map(person => person.id)).toEqual([people.user.id])
  })

  it('lists people in the order they arrived', async () => {
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now')
    try {
      for (const [index, name] of ['viewer', 'owner', 'user'].entries()) {
        clock.mockReturnValue(now + index)
        await hereIn(name)
      }
    } finally { clock.mockRestore() }
    expect((await hereOn('admin')).map(person => person.name)).toEqual(['viewer', 'owner', 'user'])
  })

  it('gives each person their stored color, so a face is drawn the same here as everywhere else', async () => {
    const { user } = await import('@shared/lib/db/schema')
    const { eq } = await import('drizzle-orm')
    // Not the column's default, so the answer can only be the stored value.
    await db.db.update(user).set({ avatarColor: 'tonal-pink' }).where(eq(user.id, people.user.id)).run()
    await hereIn('user')
    expect((await hereOn('viewer')).map(person => [person.id, person.avatarColor])).toEqual([[people.user.id, 'tonal-pink']])
  })

  it('refuses a signed-out caller and a malformed request', async () => {
    expect((await batch(null, [agentSlug])).status).toBe(401)
    expect((await batch('viewer', [])).status).toBe(400)
    expect((await batch('viewer', Array.from({ length: 101 }, (_, i) => `agent-${i}`))).status).toBe(400)
  })
})

describe('the presence hint on the notifications stream', () => {
  it('links a move to the authorized snapshot without exposing the profile, tab or other agents', async () => {
    await hereIn('user')
    await post('user', { state: 'here', tabId: tab('elsewhere'), location: sessionOn(otherAgent) })
    const [viewer, implicitAdmin, outsider] = await Promise.all([openFeed('viewer'), openFeed('admin'), openFeed('outsider')])
    try {
      const [before] = await hereOn('viewer')
      await hereIn('user') // A quiet renewal must not break the chain.
      await hereAt('user', { kind: 'dashboard', agentSlug, dashboardSlug: 'board' })
      await backgroundSettled()
      const [after] = await hereOn('viewer')
      expect(before.order).toBeDefined()
      expect(after.order).toEqual({ generation: before.order!.generation, sequence: before.order!.sequence + 1 })
      expect(viewer.presenceHints()).toEqual([{
        type: 'agent_presence_changed', agentSlug,
        move: { userId: before.id, order: after.order, places: [{ since: after.since, place: after.place }] },
      }])
      expect(outsider.presenceHints()).toEqual([])
      expect(await hereOn('admin')).toEqual([after])
      expect(implicitAdmin.presenceHints()).toEqual([]) // The global feed follows direct memberships only.
    } finally {
      viewer.close()
      implicitAdmin.close()
      outsider.close()
    }
  })

  it('shares only this agent’s places, with plain hints for details and crossing agents', async () => {
    await hereIn('user')
    await post('user', { state: 'here', tabId: tab('second'), location: sessionOn(agentSlug) })
    const viewer = await openFeed('viewer')
    try {
      await hereAt('user', { kind: 'agent', agentSlug, page: 'home' })
      expect(await hereOn('viewer')).toHaveLength(2)
      await hereIn('user', otherAgent)
      await hereAt('user', sessionOn(agentSlug), { typing: true })
      await backgroundSettled()
      expect(viewer.presenceHints()).toHaveLength(3)
      expect(viewer.presenceHints().filter(e => !e.move)).toHaveLength(2)
      expect(viewer.presenceHints().find(e => e.move)?.move).toMatchObject({
        places: expect.arrayContaining([expect.objectContaining({ place: sessionPlace }), expect.objectContaining({ place: { kind: 'agent', page: 'home' } })]),
      })
    } finally { viewer.close() }
  })

  it('checks a burst once per stream and drops moves overtaken by revocation', async () => {
    const { announcePresenceChanged } = await import('@shared/lib/presence/presence-store')
    const audience = await import('@shared/lib/presence/presence-audience')
    const { publishCollaborationEvent } = await import('@shared/lib/services/collaboration-events')
    const viewer = await openFeed('viewer')
    const check = vi.spyOn(audience, 'authorizedPresenceMovers')
    try {
      const move = { order: { generation: 'bbbbbbbbbbbbbbbb', sequence: 1 }, places: [{ since: Date.now(), place: { kind: 'session' as const, sessionId: KNOWN_SESSION } }] }
      for (const name of ['user', 'admin', 'outsider']) announcePresenceChanged(agentSlug, { ...move, userId: people[name].id })
      await backgroundSettled()
      expect(check).toHaveBeenCalledTimes(1)
      expect(viewer.presenceHints().map(event => event.move)).toEqual(['user', 'admin'].map(name => ({ ...move, userId: people[name].id })))

      // The old query result is no longer safe once a membership notice lands.
      const pending = Promise.withResolvers<Set<string>>()
      check.mockReturnValueOnce(pending.promise)
      announcePresenceChanged(agentSlug, { ...move, userId: people.user.id })
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(2))
      publishCollaborationEvent([people.viewer.id], { type: 'agent_access_revoked', agentSlug })
      await Promise.resolve()
      pending.resolve(new Set([people.user.id]))
      await backgroundSettled()
      expect(viewer.presenceHints()).toHaveLength(2)
    } finally {
      check.mockRestore()
      viewer.close()
    }
  })

  it('stops sending locations to a signed-out stream even when another session keeps the grant', async () => {
    const { authSession } = await import('@shared/lib/db/schema')
    const { eq } = await import('drizzle-orm')
    const second = await (await authModule.getAuth()).api.signInEmail({ body: { email: 'viewer@example.test', password: 'PresenceTesting123!' } })
    await hereIn('user')
    const active = await openFeed('viewer')
    const signedOut = await openFeed('viewer', second.token)
    try {
      await db.db.delete(authSession).where(eq(authSession.token, second.token)).run()
      await hereAt('user', { kind: 'agent', agentSlug, page: 'home' })
      await backgroundSettled()
      expect(active.presenceHints()).toHaveLength(1)
      expect(signedOut.presenceHints()).toEqual([])
    } finally {
      active.close()
      signedOut.close()
    }
  })

  it('withholds moves on both open streams after revocation even if the access notice is lost', async () => {
    const { agentAcl } = await import('@shared/lib/db/schema')
    const { eq } = await import('drizzle-orm')
    await hereIn('user')
    const [first, second, owner] = await Promise.all([openFeed('viewer'), openFeed('viewer'), openFeed('owner')])
    const [grant] = await db.db.delete(agentAcl).where(eq(agentAcl.userId, people.viewer.id)).returning()
    try {
      await hereAt('user', { kind: 'agent', agentSlug, page: 'home' })
      await backgroundSettled()
      expect(owner.presenceHints()).toHaveLength(1)
      expect([...first.presenceHints(), ...second.presenceHints()]).toEqual([])
    } finally {
      first.close()
      second.close()
      owner.close()
      await db.db.insert(agentAcl).values(grant).run()
    }
  })

  it('reaches the people who can open the agent and nobody else, once per change', async () => {
    const [viewer, outsider] = await Promise.all([openFeed('viewer'), openFeed('outsider')])
    try {
      await hereIn('user')
      await backgroundSettled()
      await vi.waitFor(() => expect(viewer.presenceHints()).toMatchObject([{ type: 'agent_presence_changed', agentSlug, move: { userId: people.user.id, order: { sequence: 0 } } }]))
      expect(outsider.presenceHints()).toEqual([])

      // A renewal changes nothing anyone can see: no second hint.
      await hereIn('user')
      await backgroundSettled()
      expect(viewer.presenceHints()).toHaveLength(1)

      await leave('user')
      await backgroundSettled()
      await vi.waitFor(() => expect(viewer.presenceHints()).toHaveLength(2))
      expect(outsider.presenceHints()).toEqual([])
    } finally {
      viewer.close()
      outsider.close()
    }
  })

  it('announces a move from one agent to another on both, and a page outside every agent on neither', async () => {
    // `user` can open both agents, so their stream follows both channels.
    const [mover, viewer] = await Promise.all([openFeed('user'), openFeed('viewer')])
    const slugs = (hints: GlobalFeedEvent[]) => hints.map(hint => (hint as { agentSlug: string }).agentSlug).sort()
    try {
      await hereIn('user')
      await backgroundSettled()
      await vi.waitFor(() => expect(slugs(mover.presenceHints())).toEqual([agentSlug]))

      await hereIn('user', otherAgent)
      await backgroundSettled()
      await vi.waitFor(() => expect(slugs(mover.presenceHints())).toEqual([agentSlug, agentSlug, otherAgent].sort()))
      // The viewer hears that someone left their agent, and nothing of the other.
      await vi.waitFor(() => expect(slugs(viewer.presenceHints())).toEqual([agentSlug, agentSlug]))

      await hereAt('user', { kind: 'app', page: 'notifications' })
      await backgroundSettled()
      await vi.waitFor(() => expect(slugs(mover.presenceHints())).toEqual([agentSlug, agentSlug, otherAgent, otherAgent].sort()))
      // Now outside every agent: moving between such pages announces nothing.
      await hereAt('user', { kind: 'app', page: 'home' })
      await backgroundSettled()
      expect(mover.presenceHints()).toHaveLength(4)
      expect(viewer.presenceHints()).toHaveLength(2)
    } finally {
      mover.close()
      viewer.close()
    }
  })

  it('stops reaching someone whose access was revoked, who can no longer read or report, and drops them off at once', async () => {
    // The owner's stream is the control: once the hint has reached it, it has
    // been sent, and the revoked viewer either got it too or never will.
    const [viewer, owner] = await Promise.all([openFeed('viewer'), openFeed('owner')])
    try {
      // The viewer has the session open when they lose access.
      expect((await hereIn('viewer')).status).toBe(200)
      expect((await hereOn('owner')).map(person => person.id)).toEqual([people.viewer.id])
      expect(await members.removeMember(agentSlug, people.viewer.id)).toBe('done')
      await members.notifyAgentMembersChanged(agentSlug, people.viewer.id)
      await backgroundSettled()
      // Their tab still has its location, but they are no longer among the agent's people.
      expect(await hereOn('owner')).toEqual([])
      // The stream reloads its agents on the membership hint.
      await vi.waitFor(async () => expect((await batch('viewer', [agentSlug])).body?.[agentSlug]).toEqual({ status: 403 }))

      const before = viewer.presenceHints().length
      await hereIn('user')
      await backgroundSettled()
      await vi.waitFor(() => expect(owner.presenceHints().at(-1)).toMatchObject({ type: 'agent_presence_changed', agentSlug, move: { userId: people.user.id } }))
      expect(viewer.presenceHints()).toHaveLength(before)
      expect((await hereIn('viewer')).status).toBe(403)
    } finally {
      viewer.close()
      owner.close()
    }
  })
})

describe('heartbeat interest', () => {
  const report = (sequence: number, slug: string | null = agentSlug) =>
    post('user', { sequence, tabId: tab('watch'), ...(slug
      ? { state: 'here', location: { kind: 'agent', agentSlug: slug, page: 'home' } }
      : { state: 'left' }) })
  const connect = (id = tab('watch')) => openFeed('user', people.user.token, id)
  const plain = { type: 'agent_presence_changed', agentSlug }
  async function change() {
    const { announcePresenceChanged } = await import('@shared/lib/presence/presence-store')
    announcePresenceChanged(agentSlug, {
      userId: people.owner.id, order: { generation: 'bbbbbbbbbbbbbbbb', sequence: 1 },
      places: [{ since: Date.now(), place: { kind: 'session', sessionId: KNOWN_SESSION } }],
    })
    await backgroundSettled()
  }

  it('selects one tab, clears on hide, ignores a late arrival and restores on return', async () => {
    const [visible, other] = await Promise.all([connect(), connect(tab('other'))])
    const audience = await import('@shared/lib/presence/presence-audience')
    const check = vi.spyOn(audience, 'authorizedPresenceMovers')
    try {
      await report(1)
      await change()
      expect(visible.presenceHints().at(-1)?.move).toBeDefined()
      expect(other.presenceHints().at(-1)).toEqual(plain)
      expect(check).toHaveBeenCalledTimes(1)
      await report(3, null)
      await report(2)
      await change()
      expect(visible.presenceHints().at(-1)).toEqual(plain)
      expect(check).toHaveBeenCalledTimes(1)
      await report(4)
      await change()
      expect(visible.presenceHints().at(-1)?.move).toBeDefined()
    } finally { visible.close(); other.close(); check.mockRestore() }
  })

  it('uses plain hints after a missed signal or reconnect until a renewal arrives', async () => {
    await report(1)
    await backgroundSettled()
    const first = await connect()
    try {
      await change()
      expect(first.presenceHints()).toEqual([plain])
      await report(2)
      await change()
      expect(first.presenceHints().at(-1)?.move).toBeDefined()
    } finally { first.close() }
    const again = await connect()
    try {
      await change()
      expect(again.presenceHints()).toEqual([plain])
      await report(3)
      await change()
      expect(again.presenceHints().at(-1)?.move).toBeDefined()
    } finally { again.close() }
  })

  it('keeps logins separate even with identical tab ids, and supports a legacy stream', async () => {
    const login = await (await authModule.getAuth()).api.signInEmail({ body: { email: 'user@example.test', password: 'PresenceTesting123!' } })
    const [watcher, other, legacy] = await Promise.all([connect(), openFeed('user', login.token, tab('watch')), connect('')])
    try {
      await report(1)
      await change()
      expect(watcher.presenceHints().at(-1)?.move).toBeDefined()
      expect(other.presenceHints().at(-1)).toEqual(plain)
      expect(legacy.presenceHints().at(-1)).toEqual(plain)
    } finally { watcher.close(); other.close(); legacy.close() }
  })

  it('rejects a delayed routing message after switching agents, and expires a lost leave', async () => {
    const { appState } = await import('@shared/lib/app-state')
    const { interestChannel } = await import('@shared/lib/presence/presence-interest')
    const session = await (await authModule.getAuth()).api.getSession({ headers: new Headers(headers('user')) })
    const channel = interestChannel(people.user.id, session!.session.id, tab('watch'))
    const watcher = await connect()
    const clock = vi.spyOn(Date, 'now')
    try {
      await report(1)
      expect((await report(2, privateAgent)).status).toBe(403)
      await change()
      expect(watcher.presenceHints().at(-1)?.move).toBeDefined()
      await report(3, otherAgent)
      await backgroundSettled()
      for (const sequence of [1, 3]) {
        await appState().publish(channel, { type: 'presence_interest', agent: agentSlug, sequence, until: Date.now() + 75_000 })
      }
      await change()
      expect(watcher.presenceHints().at(-1)).toEqual(plain)
      await report(4)
      await change()
      expect(watcher.presenceHints().at(-1)?.move).toBeDefined()
      clock.mockReturnValue(Date.now() + 76_000)
      await change()
      expect(watcher.presenceHints().at(-1)).toEqual(plain)
      await report(5)
      await change()
      expect(watcher.presenceHints().at(-1)?.move).toBeDefined()
    } finally { clock.mockRestore(); watcher.close() }
  })

  it('drops a location if the tab leaves while authorization is pending', async () => {
    const audience = await import('@shared/lib/presence/presence-audience')
    const watcher = await connect()
    const pending = Promise.withResolvers<Set<string>>()
    const check = vi.spyOn(audience, 'authorizedPresenceMovers').mockReturnValueOnce(pending.promise)
    try {
      await report(1)
      const delayed = change()
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1))
      await report(2, null)
      await vi.waitFor(() => expect(watcher.presenceHints().length).toBeGreaterThan(1))
      pending.resolve(new Set([people.owner.id]))
      await delayed
      expect(watcher.presenceHints().every(event => !event.move)).toBe(true)
      await report(3)
      await change()
      expect(watcher.presenceHints().at(-1)?.move).toBeDefined()
    } finally { pending.resolve(new Set()); check.mockRestore(); watcher.close() }
  })

  it.each(['current', 'revoked'])('only hints a current stream after a failed lookup with a queued departure (%s)', async access => {
    const { announcePresenceChanged } = await import('@shared/lib/presence/presence-store')
    const audience = await import('@shared/lib/presence/presence-audience')
    const watcher = await connect()
    const pending = Promise.withResolvers<Set<string>>()
    const check = vi.spyOn(audience, 'authorizedPresenceMovers')
    try {
      await report(1)
      await backgroundSettled()
      const before = watcher.presenceHints().length
      check.mockClear().mockReturnValueOnce(pending.promise)
      const delayed = change()
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1))
      announcePresenceChanged(agentSlug, {
        userId: people.owner.id, order: { generation: 'bbbbbbbbbbbbbbbb', sequence: 2 }, places: [],
      })
      if (access === 'revoked') {
        const { publishCollaborationEvent } = await import('@shared/lib/services/collaboration-events')
        publishCollaborationEvent([people.user.id], { type: 'agent_access_revoked', agentSlug })
        await Promise.resolve()
      }
      const failure = new Error('Presence authorization query failed')
      pending.reject(failure)
      await delayed
      expect(watcher.presenceHints().slice(before)).toEqual(access === 'current' ? [plain] : [])
      expect(fake.captureException).toHaveBeenCalledWith(failure, expect.anything())
      if (access === 'revoked') return
      await change()
      expect(watcher.presenceHints().at(-1)?.move).toBeDefined()
    } finally { pending.resolve(new Set()); check.mockRestore(); watcher.close() }
  })

  it('falls back at the authorization queue limit and recovers on the next move', async () => {
    const { announcePresenceChanged } = await import('@shared/lib/presence/presence-store')
    const watcher = await connect()
    try {
      await report(1)
      await backgroundSettled()
      const before = watcher.presenceHints().length
      for (let i = 0; i < 65; i++) announcePresenceChanged(agentSlug, {
        userId: people.owner.id, order: { generation: 'bbbbbbbbbbbbbbbb', sequence: 1 },
        places: [{ since: Date.now(), place: { kind: 'session', sessionId: KNOWN_SESSION } }],
      })
      await backgroundSettled()
      expect(watcher.presenceHints().slice(before)).toEqual([plain])
      await change()
      expect(watcher.presenceHints().at(-1)?.move).toBeDefined()
    } finally { watcher.close() }
  })

  it('keeps one authorization in flight across repeated overflows and resumes after recovery', async () => {
    const { announcePresenceChanged } = await import('@shared/lib/presence/presence-store')
    const audience = await import('@shared/lib/presence/presence-audience')
    const watcher = await connect()
    const pending = Promise.withResolvers<Set<string>>()
    const check = vi.spyOn(audience, 'authorizedPresenceMovers')
    try {
      await report(1)
      await backgroundSettled()
      check.mockClear().mockReturnValueOnce(pending.promise)
      const before = watcher.presenceHints().length
      const delayed = change()
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1))
      for (let i = 0; i < 132; i++) announcePresenceChanged(agentSlug, {
        userId: people.owner.id, order: { generation: 'bbbbbbbbbbbbbbbb', sequence: i + 2 },
        places: [{ since: Date.now(), place: { kind: 'session', sessionId: KNOWN_SESSION } }],
      })
      pending.resolve(new Set([people.owner.id]))
      await delayed
      expect(check).toHaveBeenCalledTimes(1)
      expect(watcher.presenceHints().slice(before)).toEqual([plain])
      await change()
      expect(watcher.presenceHints().at(-1)?.move).toBeDefined()
    } finally { pending.resolve(new Set()); check.mockRestore(); watcher.close() }
  })

  it('disconnects a stalled idle stream without taking down a watcher during a flood', async () => {
    const { createSseFrameQueue, SSE_FRAME_QUEUE_LIMITS } = await import('../lib/sse-frame-queue')
    const { announcePresenceChanged } = await import('@shared/lib/presence/presence-store')
    const session = await (await authModule.getAuth()).api.getSession({ headers: new Headers(headers('user')) })
    const stalled = new AbortController()
    const release = Promise.withResolvers<void>()
    const overflow = vi.fn(() => stalled.abort())
    const queue = createSseFrameQueue({ write: () => release.promise, onOverflow: overflow })
    const watcher = await connect()
    try {
      await report(1)
      await backgroundSettled()
      await feedRoute.openNotificationsFeed({
        tabId: tab('idle'), user: { id: people.user.id }, sessionId: session!.session.id,
        signal: stalled.signal, deliver: event => queue.push(event), onLoadError: () => stalled.abort(),
      })
      queue.start()
      const before = watcher.presenceHints().length
      // A slow socket holds its first frame while both streams keep receiving
      // the same moves. The healthy stream should collapse batches of 65.
      for (let i = 0; i < SSE_FRAME_QUEUE_LIMITS.maxFrames + 100; i++) announcePresenceChanged(agentSlug, {
        userId: people.owner.id, order: { generation: 'bbbbbbbbbbbbbbbb', sequence: 1 },
        places: [{ since: Date.now(), place: { kind: 'session', sessionId: KNOWN_SESSION } }],
      })
      await vi.waitFor(() => expect(overflow).toHaveBeenCalledTimes(1))
      release.resolve()
      await backgroundSettled()
      expect(watcher.presenceHints().slice(before)).toContainEqual(plain)
      await change()
      expect(watcher.presenceHints().at(-1)?.move).toBeDefined()
      expect(overflow).toHaveBeenCalledTimes(1)
    } finally { release.resolve(); stalled.abort(); queue.close(); watcher.close() }
  })
})
