import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { backgroundSettled } from '@shared/lib/background'
import { agentFeedChannel, globalFeed } from '@shared/lib/notifications/global-feed'
import {
  PRESENCE_HEARTBEAT_MS, PRESENCE_MIN_RENEW_MS, PRESENCE_TABS_PER_PERSON_MAX, PRESENCE_TTL_MS,
  presenceReportSchema, type PresenceDetails, type PresenceLocation,
} from './presence-schema'
import { announcePresenceChanged, readPresence, reportPresence, signalPresenceReportDropped } from './presence-store'

vi.mock('@shared/lib/auth/mode', () => ({ isAuthMode: () => true }))
const captureMessage = vi.hoisted(() => vi.fn())
vi.mock('@shared/lib/error-reporting', () => ({ captureMessage }))

const T0 = Date.parse('2026-12-07T12:00:00Z')
const session = (sessionId: string, agentSlug = 'agent-a'): PresenceLocation => ({ kind: 'session', agentSlug, sessionId })
const dashboard = (dashboardSlug: string, agentSlug = 'agent-a'): PresenceLocation => ({ kind: 'dashboard', agentSlug, dashboardSlug })
const tabId = (tab: string) => `tab-${tab}-0000`
const here = (userId: string, tab: string, location: PresenceLocation, details?: PresenceDetails) =>
  reportPresence(userId, { state: 'here', tabId: tabId(tab), location, ...(details ? { details } : {}) })
const left = (userId: string, tab: string) => reportPresence(userId, { state: 'left', tabId: tabId(tab) })

/** Everyone in these tests can open both agents unless a test says otherwise. */
const EVERYONE = ['sam', 'maya', 'priya']
/** Who is where on an agent, as "user@place", in the order the read lists them. */
const present = async (agentSlug = 'agent-a', audience = EVERYONE) =>
  ((await readPresence(new Map([[agentSlug, audience]]))).get(agentSlug) ?? []).map(p => `${p.userId}@${'sessionId' in p.place ? p.place.sessionId : 'dashboardSlug' in p.place ? p.place.dashboardSlug : p.place.page}`)

beforeEach(() => {
  // The store and the default LocalAppState backend both read Date.now().
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T0)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('presence store: writing your own record', () => {
  it('shows a person where they reported, and names the agent that changed', async () => {
    expect(await here('sam', '1', session('s1'))).toMatchObject({ changedAgents: ['agent-a'], move: { order: { sequence: 0 } } })
    expect(await present()).toEqual(['sam@s1'])
  })

  it('ignores arrivals overtaken by a leave and leaves overtaken by a return', async () => {
    const tab = tabId('1')
    const arrive = (sequence: number) => reportPresence('sam', { state: 'here', tabId: tab, sequence, location: session('s1') })
    const leave = () => reportPresence('sam', { state: 'left', tabId: tab, sequence: 2 })
    await leave()
    await arrive(1)
    expect(await present()).toEqual([])
    await arrive(3)
    await leave()
    expect(await present()).toEqual(['sam@s1'])
  })

  it('keeps agents apart', async () => {
    await here('sam', '1', session('s1'))
    expect(await present('agent-b')).toEqual([])
  })

  it('renews without naming any agent', async () => {
    await here('sam', '1', session('s1'))
    vi.setSystemTime(T0 + PRESENCE_HEARTBEAT_MS)
    expect(await here('sam', '1', session('s1'))).toEqual({ changedAgents: [] })
    // Renewed at 30 s, so still here at 30 s + 74 s.
    vi.setSystemTime(T0 + PRESENCE_HEARTBEAT_MS + PRESENCE_TTL_MS - 1000)
    expect(await present()).toEqual(['sam@s1'])
  })

  it('does not write a renewal that comes right after the last one', async () => {
    await here('sam', '1', session('s1'))
    vi.setSystemTime(T0 + PRESENCE_MIN_RENEW_MS - 1)
    await here('sam', '1', session('s1'))
    // Not renewed: the tab still runs out 75 s after the first report.
    vi.setSystemTime(T0 + PRESENCE_TTL_MS)
    expect(await present()).toEqual([])
  })

  it('stops showing a person whose tab stopped reporting, by the clock', async () => {
    await here('sam', '1', session('s1'))
    vi.setSystemTime(T0 + PRESENCE_TTL_MS - 1)
    expect(await present()).toEqual(['sam@s1'])
    vi.setSystemTime(T0 + PRESENCE_TTL_MS)
    expect(await present()).toEqual([])
  })

  it('names the agent of a tab of theirs that ran out when they next report', async () => {
    await here('sam', '1', session('s1'))
    await here('sam', '2', session('s9', 'agent-b'))
    vi.setSystemTime(T0 + PRESENCE_HEARTBEAT_MS)
    await here('sam', '2', session('s9', 'agent-b'))
    vi.setSystemTime(T0 + PRESENCE_TTL_MS)
    // Tab 2's renewal is what drops tab 1, whose laptop lid closed.
    expect(await here('sam', '2', session('s9', 'agent-b'))).toEqual({ changedAgents: ['agent-a'] })
  })

  it('counts a person once per place however many tabs they have there', async () => {
    await here('sam', '1', session('s1'))
    expect(await here('sam', '2', session('s1'))).toEqual({ changedAgents: [] })
    expect(await present()).toEqual(['sam@s1'])
  })

  it('keeps a person here until their last tab leaves', async () => {
    await here('sam', '1', session('s1'))
    await here('sam', '2', session('s1'))
    expect(await left('sam', '1')).toEqual({ changedAgents: [] })
    expect(await present()).toEqual(['sam@s1'])
    expect(await left('sam', '2')).toMatchObject({ changedAgents: ['agent-a'], move: { places: [] } })
    expect(await present()).toEqual([])
  })

  it('shows a person in two places when their tabs are in two places', async () => {
    await here('sam', '1', session('s1'))
    expect(await here('sam', '2', dashboard('revenue'))).toMatchObject({ changedAgents: ['agent-a'], move: { places: [{ since: T0 }, { since: T0 }] } })
    expect(await present()).toEqual(['sam@revenue', 'sam@s1'])
  })

  it('moves a tab within an agent in one write', async () => {
    await here('sam', '1', session('s1'))
    expect(await here('sam', '1', dashboard('revenue'))).toMatchObject({
      changedAgents: ['agent-a'], move: { userId: 'sam', places: [{ place: { kind: 'dashboard', dashboardSlug: 'revenue' } }] },
    })
    expect(await present()).toEqual(['sam@revenue'])
  })

  it('names both agents when a tab moves from one to another', async () => {
    await here('sam', '1', session('s1'))
    expect(await here('sam', '1', session('s9', 'agent-b'))).toEqual({ changedAgents: ['agent-a', 'agent-b'] })
    expect(await present('agent-a')).toEqual([])
    expect(await present('agent-b')).toEqual(['sam@s9'])
  })

  it('names no agent for a page outside every agent, and the old agent when a tab goes there', async () => {
    expect(await here('sam', '1', { kind: 'app', page: 'notifications' })).toEqual({ changedAgents: [] })
    expect(await here('sam', '1', session('s1'))).toMatchObject({ changedAgents: ['agent-a'], move: { order: { sequence: 0 } } })
    expect(await here('sam', '1', { kind: 'app', page: 'home' })).toMatchObject({ changedAgents: ['agent-a'], move: { places: [] } })
    expect(await present()).toEqual([])
  })

  it('shows any page of an agent, its home included', async () => {
    expect(await here('sam', '1', { kind: 'agent', agentSlug: 'agent-a', page: 'home' })).toMatchObject({ changedAgents: ['agent-a'], move: { order: { sequence: 0 } } })
    expect(await present()).toEqual(['sam@home'])
  })

  it('ignores "left" from a tab that was never here', async () => {
    await here('sam', '1', session('s1'))
    expect(await left('sam', '9')).toEqual({ changedAgents: [] })
    // Another person's report never touches Sam's record, whatever tab id it names.
    expect(await left('maya', '1')).toEqual({ changedAgents: [] })
    expect(await present()).toEqual(['sam@s1'])
  })

  it('keeps one person to a bounded number of tabs, replacing the one that runs out soonest', async () => {
    for (let i = 0; i < PRESENCE_TABS_PER_PERSON_MAX; i++) {
      vi.setSystemTime(T0 + i * 1000)
      await here('sam', `${i}`, session(`s${i}`))
    }
    // Tab 0 is renewed, so tab 1 is now the one that runs out soonest.
    vi.setSystemTime(T0 + PRESENCE_TABS_PER_PERSON_MAX * 1000 + PRESENCE_MIN_RENEW_MS)
    await here('sam', '0', session('s0'))
    await here('sam', 'new', session('s-new'))
    const sams = await present()
    expect(sams).toHaveLength(PRESENCE_TABS_PER_PERSON_MAX)
    expect(sams).toContain('sam@s-new')
    expect(sams).toContain('sam@s0')
    expect(sams).not.toContain('sam@s1')
  })

  it('does not let one person\'s flood of tab ids touch anyone else', async () => {
    await here('maya', '1', session('s1'))
    for (let i = 0; i < 100; i++) await here('sam', `${i}`, session(`s${i}`))
    expect(await present()).toContain('maya@s1')
  })

  it('loses no report when one person\'s tabs report at once', async () => {
    await Promise.all(Array.from({ length: 12 }, (_, i) => here('sam', `${i}`, session(`s${i}`))))
    expect(await present()).toHaveLength(12)
  })

  it('names the agent when a tab\'s details change, and not when they come back the same in another order', async () => {
    expect(await here('sam', '1', session('s1'), { typing: true, draft: 'x' })).toEqual({ changedAgents: ['agent-a'] })
    vi.setSystemTime(T0 + 1000)
    expect(await here('sam', '1', session('s1'), { draft: 'x', typing: true })).toEqual({ changedAgents: [] })
    expect(await here('sam', '1', session('s1'), { typing: false, draft: 'x' })).toEqual({ changedAgents: ['agent-a'] })
    expect(await here('sam', '1', session('s1'))).toEqual({ changedAgents: ['agent-a'] })
  })
})

describe('presence store: reading an agent', () => {
  it('breaks equal arrival times by user id', async () => {
    await here('sam', '1', session('s1'))
    await here('maya', '1', session('s1'))
    expect(await present()).toEqual(['maya@s1', 'sam@s1'])
  })

  it('lists people in the order they arrived at their place, kept through renewals', async () => {
    await here('maya', '1', session('s1'))
    vi.setSystemTime(T0 + 1000)
    await here('sam', '1', session('s1'))
    vi.setSystemTime(T0 + PRESENCE_HEARTBEAT_MS)
    await here('maya', '1', session('s1'))
    expect(await present()).toEqual(['maya@s1', 'sam@s1'])
  })

  it('reads only the people it is told can open the agent', async () => {
    await here('sam', '1', session('s1'))
    await here('maya', '1', session('s1'))
    // Maya was removed from the agent: she is not in its audience, and drops off at once.
    expect(await present('agent-a', ['sam'])).toEqual(['sam@s1'])
  })

  it('never shows a location on another agent: Priya, a member of X now in Y, read by Sam on X', async () => {
    // Priya can open X and Y; Sam can open X only. Priya's one tab is in Y.
    await here('priya', '1', session('secret-plan', 'agent-y'))
    await here('priya', '2', { kind: 'app', page: 'notifications' })
    const read = await readPresence(new Map([['agent-x', ['priya', 'sam']]]))
    expect(read.get('agent-x')).toEqual([])
    expect(JSON.stringify([...read])).not.toMatch(/secret-plan|agent-y|notifications/)
  })

  it('shows a person\'s tab on the agent read and nothing of their tabs elsewhere', async () => {
    await here('priya', '1', session('s1', 'agent-x'))
    await here('priya', '2', session('secret-plan', 'agent-y'))
    const read = await readPresence(new Map([['agent-x', ['priya']]]))
    expect(read.get('agent-x')).toEqual([{ since: expect.any(Number), order: { generation: expect.any(String), sequence: 0 }, userId: 'priya', place: { kind: 'session', sessionId: 's1' } }])
    expect(JSON.stringify([...read])).not.toMatch(/secret-plan|agent-y/)
  })

  it('reads several agents in one call, each from its own audience', async () => {
    await here('sam', '1', session('s1'))
    await here('maya', '1', session('s9', 'agent-b'))
    const read = await readPresence(new Map([['agent-a', ['sam', 'maya']], ['agent-b', ['maya']], ['agent-c', []]]))
    expect([...read.keys()]).toEqual(['agent-a', 'agent-b', 'agent-c'])
    expect(read.get('agent-a')).toEqual([{ since: expect.any(Number), order: { generation: expect.any(String), sequence: 0 }, userId: 'sam', place: { kind: 'session', sessionId: 's1' } }])
    expect(read.get('agent-b')).toEqual([{ since: expect.any(Number), order: { generation: expect.any(String), sequence: 0 }, userId: 'maya', place: { kind: 'session', sessionId: 's9' } }])
    expect(read.get('agent-c')).toEqual([])
  })

  it('announces when a renewal changes which details readers see', async () => {
    await here('sam', '1', session('s1'), { typing: false })
    vi.setSystemTime(T0 + 1000)
    await here('sam', '2', session('s1'), { typing: true })
    vi.setSystemTime(T0 + PRESENCE_HEARTBEAT_MS)
    expect(await here('sam', '1', session('s1'), { typing: false })).toEqual({ changedAgents: ['agent-a'] })
  })

  it('gives a place the details of the person\'s tab renewed last there', async () => {
    await here('sam', '1', session('s1'), { typing: false })
    vi.setSystemTime(T0 + 1000)
    await here('sam', '2', session('s1'), { typing: true })
    const read = await readPresence(new Map([['agent-a', ['sam']]]))
    expect(read.get('agent-a')).toEqual([{ since: expect.any(Number), order: { generation: expect.any(String), sequence: 0 }, userId: 'sam', place: { kind: 'session', sessionId: 's1' }, details: { typing: true } }])
  })
})

describe('presence report schema', () => {
  const report = (details: unknown) => presenceReportSchema.safeParse({ state: 'here', tabId: tabId('1'), location: session('s1'), details }).success

  it('takes a few small named scalars as details', () => {
    expect(report({ typing: true, mode: 'edit', count: 2, none: null })).toBe(true)
  })

  it.each([
    ['an object value', { nested: { x: 1 } }],
    ['an array value', { list: [1, 2] }],
    ['a long string', { text: 'x'.repeat(257) }],
    ['too many keys', Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, i]))],
    ['more than 1 KB', Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`k${i}`, 'x'.repeat(200)]))],
    ['a key that is not a name', { 'a b': 1 }],
  ])('refuses details with %s', (_name, details) => {
    expect(report(details)).toBe(false)
  })

  it.each([
    ['a session without an agent', { kind: 'session', sessionId: 's1' }],
    ['an agent page without a page name', { kind: 'agent', agentSlug: 'agent-a' }],
    ['a page name that is an id', { kind: 'app', page: 'session/123' }],
    ['an unknown kind', { kind: 'settings' }],
  ])('refuses a location with %s', (_name, location) => {
    expect(presenceReportSchema.safeParse({ state: 'here', tabId: tabId('1'), location }).success).toBe(false)
  })
})

describe('presence signals', () => {
  it('signals a dropped report with the agent and the reason, and nothing about who', () => {
    signalPresenceReportDropped('write-contended', 'agent-a')
    expect(captureMessage).toHaveBeenCalledWith('Presence report dropped: write-contended', {
      level: 'warning',
      tags: { service: 'presence', operation: 'report', reason: 'write-contended', agentSlug: 'agent-a' },
    })
  })

  it('sends older feed servers a compatibility hint without location data', async () => {
    const seen: unknown[] = []
    const subscription = await globalFeed.subscribe([agentFeedChannel('agent-a')], event => seen.push(event))
    try {
      await here('sam', '1', session('s1'))
      const { move } = await here('sam', '1', session('s2'))
      expect(move).toBeDefined()
      announcePresenceChanged('agent-a', move)
      await backgroundSettled()
      expect(seen).toEqual([{ type: 'agent_presence_changed', agentSlug: 'agent-a', legacyOnly: 'state' }])
    } finally { await subscription.unsubscribe() }
  })

  it('announces a change on the agent\'s feed channel, as a hint with no names', async () => {
    const seen: unknown[] = []
    const subscription = await globalFeed.subscribe([agentFeedChannel('agent-a')], event => seen.push(event))
    announcePresenceChanged('agent-a')
    await backgroundSettled()
    expect(seen).toEqual([{ type: 'agent_presence_changed', agentSlug: 'agent-a' }])
    await subscription.unsubscribe()
  })
})

it('starts fresh after a legacy write or an exhausted server sequence', async () => {
  const { appState, defineNamespace } = await import('@shared/lib/app-state')
  const { presenceUserRecordSchema } = await import('./presence-schema')
  const { z } = await import('zod')
  const records = defineNamespace({
    name: 'presence:user', consistency: 'strong', schema: z.object({ tabs: z.array(z.unknown()) }),
    expiry: { ttlMs: PRESENCE_TTL_MS, onUpdate: 'reset' },
  })
  const generation = 'aaaaaaaaaaaa0000'
  for (const [id, fields] of [
    ['old', { version: generation }],
    ['limit', { order: { generation, sequence: Number.MAX_SAFE_INTEGER } }],
  ] as const) {
    await appState().insertIfAbsent(records.key(id), { tabs: [{
      tabId: tabId('1'), since: T0, expiresAt: T0 + PRESENCE_TTL_MS, location: session('A'), ...fields,
    }] })
    expect((await here(id, '1', session('B'))).move).toBeUndefined()
    const current = presenceUserRecordSchema.parse((await appState().get(records.key(id)))!.value)
    const order = current.tabs[0].order
    expect(order).toEqual({ generation: expect.not.stringMatching(/^aaaaaaaaaaaa0000$/), sequence: 0 })
    expect((await here(id, '1', session('C'))).move?.order).toEqual({ ...order, sequence: 1 })
  }
})
