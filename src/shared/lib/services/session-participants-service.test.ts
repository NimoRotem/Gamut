// @libsql-must-pass
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { and, asc, eq, inArray, isNotNull, min, sql } from 'drizzle-orm'
import * as schema from '../db/schema'
import type { AppDatabase } from '../db/drivers/types'
import { createTestDatabase, type TestDatabase } from '../db/testing/create-test-database'

let testDb: AppDatabase
let handle: TestDatabase

vi.mock('../db', () => ({
  get db() { return testDb },
}))

import { getAgentsWaitingOnSessions, getSessionRosters, sessionRostersQuery, type SessionRoster } from './session-participants-service'
import { sessionWaits } from '../session-waits'
import { getSessionNotificationRecipientIds } from './notification-service'
import { getUserSummaries } from './user-profile-service'

/**
 * What the sessions route did before the single read, statement for statement:
 * the rows in IN lists of 500 session ids, then the users.
 */
async function participantsBeforeSingleRead(agentSlug: string, sessionIds: readonly string[]) {
  const ids = [...new Set(sessionIds)]
  const rows: { sessionId: string; userId: string }[] = []
  for (let i = 0; i < ids.length; i += 500) {
    const firstAt = min(schema.messageAuthor.createdAt)
    const found = await testDb
      .select({ sessionId: schema.messageAuthor.sessionId, userId: schema.messageAuthor.userId, firstAt })
      .from(schema.messageAuthor)
      .where(and(
        eq(schema.messageAuthor.agentSlug, agentSlug),
        inArray(schema.messageAuthor.sessionId, ids.slice(i, i + 500)),
        isNotNull(schema.messageAuthor.userId),
      ))
      .groupBy(schema.messageAuthor.sessionId, schema.messageAuthor.userId)
      .orderBy(asc(firstAt), asc(schema.messageAuthor.userId))
      .all()
    for (const row of found) if (row.userId) rows.push({ sessionId: row.sessionId, userId: row.userId })
  }
  const profiles = await getUserSummaries(rows.map(row => row.userId))
  const bySession = new Map<string, unknown[]>()
  for (const row of rows) {
    const profile = profiles.get(row.userId)
    if (!profile) continue
    const list = bySession.get(row.sessionId)
    if (list) list.push(profile)
    else bySession.set(row.sessionId, [profile])
  }
  return bySession
}

/** Statements sent to the driver from here on: every one is prepared by the drizzle session. */
function countStatements(): () => number {
  const prepare = vi.spyOn((testDb as unknown as { session: { prepareQuery(): unknown } }).session, 'prepareQuery')
  return () => prepare.mock.calls.length
}

/** Each session with its people in order, as the route serializes them. */
const shape = (result: Map<string, unknown[]>) => [...result].sort(([a], [b]) => a.localeCompare(b))

/** Each session's people as profiles, without when they last wrote: what the old statements answered. */
function profiles(result: Map<string, SessionRoster>) {
  return new Map([...result].map(([sessionId, roster]) => [
    sessionId,
    roster.people.map(({ lastWroteAt: _at, lastMessageId: _id, ...profile }) => profile),
  ]))
}

/** One session's roster, empty when nobody wrote in it. */
async function rosterOf(agentSlug: string, sessionId: string): Promise<SessionRoster> {
  return (await getSessionRosters(agentSlug, [sessionId])).get(sessionId) ?? { people: [], agents: [] }
}

/**
 * `count` sessions of agent-a: every fifth has no author row, every seventh
 * only an integration's, the rest one to three people writing several times;
 * agent-b holds rows under the same session ids, written by someone else.
 */
async function seedMixed(count: number): Promise<string[]> {
  const people = ['ann', 'bob', 'cat']
  const ids = Array.from({ length: count }, (_, i) => `s-${String(i).padStart(5, '0')}`)
  const rows: (typeof schema.messageAuthor.$inferInsert)[] = []
  ids.forEach((sessionId, i) => {
    rows.push({ id: `other-${i}`, sessionId, agentSlug: 'agent-b', userId: 'dan', createdAt: new Date(1) })
    if (i % 5 === 0) return
    if (i % 7 === 0) {
      rows.push({ id: `int-${i}`, sessionId, agentSlug: 'agent-a', integrationId: 'int-1', display: '{}', createdAt: new Date(10) })
      return
    }
    for (let m = 0; m < 4; m++) {
      // Later sessions start with a different person, and two people can share a first instant.
      const userId = people[(i + m) % (1 + (i % 3))]!
      rows.push({ id: `m-${i}-${m}`, sessionId, agentSlug: 'agent-a', userId, createdAt: new Date(1000 + (m >> 1)) })
    }
  })
  for (let i = 0; i < rows.length; i += 100) await testDb.insert(schema.messageAuthor).values(rows.slice(i, i + 100)).run()
  return ids
}

let seq = 0
async function authored(sessionId: string, userId: string | null, at: number, agentSlug = 'agent-a') {
  seq++
  await testDb.insert(schema.messageAuthor).values({
    id: `m-${seq}`,
    sessionId,
    agentSlug,
    userId,
    ...(userId ? {} : { integrationId: 'int-1', display: '{}' }),
    createdAt: new Date(at),
  }).run()
}

describe('getSessionRosters', () => {
  async function agentAuthored(sessionId: string, authorAgentSlug: string, at: number, agentSlug = 'agent-a') {
    seq++
    await testDb.insert(schema.messageAuthor).values({ id: `m-${seq}`, sessionId, agentSlug, authorAgentSlug, billedUserId: 'ann', createdAt: new Date(at) }).run()
  }

  beforeEach(async () => {
    handle = await createTestDatabase()
    testDb = handle.db
    for (const id of ['ann', 'bob', 'cat']) {
      await testDb.insert(schema.user).values({ id, name: id.toUpperCase(), email: `${id}@co.com`, emailVerified: true }).run()
    }
    const at = new Date(0)
    await testDb.insert(schema.agents).values([
      { slug: 'agent-a', name: 'Revenue', avatarColor: 'tonal-blue', avatarShape: 'circle', createdAt: at },
      { slug: 'agent-b', name: 'Support Triage', avatarColor: 'tonal-brown', avatarShape: 'triangle', createdAt: at },
    ]).run()
  })

  afterEach(async () => {
    await handle.close()
  })

  it('reads notification IDs in one statement, once per writer who is still a member', async () => {
    await testDb.insert(schema.agentAcl).values(['ann', 'bob', 'cat'].map(userId => ({
      id: userId, agentSlug: 'agent-a', userId, role: 'user' as const, createdAt: new Date(0),
    }))).run()
    await authored('s1', 'cat', 100)
    await authored('s1', 'bob', 150)
    await authored('s1', 'cat', 160)
    await authored('s1', null, 180)
    await agentAuthored('s1', 'agent-b', 200) // Ann was billed but did not write.
    await authored('s1', 'ann', 250, 'agent-b')
    await authored('s2', 'ann', 260)

    const statements = countStatements()
    expect(await getSessionNotificationRecipientIds('agent-a', 's1')).toEqual(['cat', 'bob'])
    expect(statements()).toBe(1)
    await testDb.delete(schema.agentAcl).where(eq(schema.agentAcl.userId, 'cat')).run()
    expect(await getSessionNotificationRecipientIds('agent-a', 's1')).toEqual(['bob'])
    await testDb.delete(schema.user).where(eq(schema.user.id, 'bob')).run()
    expect(await getSessionNotificationRecipientIds('agent-a', 's1')).toEqual([])
  })

  it('lists each person once, in the order they first wrote', async () => {
    await authored('s1', 'bob', 100)
    await authored('s1', 'ann', 200)
    await authored('s1', 'bob', 300)
    await authored('s2', 'cat', 50)

    const result = await getSessionRosters('agent-a', ['s1', 's2'])
    expect(result.get('s1')?.people.map(p => p.id)).toEqual(['bob', 'ann'])
    expect(result.get('s1')?.people[0]).toMatchObject({ name: 'BOB', email: 'bob@co.com' })
    expect(result.get('s2')?.people.map(p => p.id)).toEqual(['cat'])
  })

  it('leaves out integration authors, other agents and sessions not asked for', async () => {
    await authored('s1', null, 100)
    await authored('s1', 'ann', 200, 'agent-b')
    await authored('s3', 'ann', 300)

    const result = await getSessionRosters('agent-a', ['s1'])
    expect(result.size).toBe(0)
  })

  it('leaves out the person billed for a message another agent sent', async () => {
    await testDb.insert(schema.messageAuthor).values({ id: 'm-agent', sessionId: 's1', agentSlug: 'agent-a', billedUserId: 'ann', authorAgentSlug: 'agent-b', createdAt: new Date(100) }).run()
    await authored('s1', 'bob', 200)

    const result = await getSessionRosters('agent-a', ['s1'])
    expect(result.get('s1')?.people.map(p => p.id)).toEqual(['bob'])
  })

  it('reads a list longer than the named-id cap', async () => {
    const ids = Array.from({ length: 1201 }, (_, i) => `s-${i}`)
    await authored('s-1200', 'ann', 100)
    const result = await getSessionRosters('agent-a', ids)
    expect(result.get('s-1200')?.people.map(p => p.id)).toEqual(['ann'])
  })

  it('reads nothing for no sessions', async () => {
    await authored('s1', 'ann', 100)
    const statements = countStatements()

    expect((await getSessionRosters('agent-a', [])).size).toBe(0)
    expect(statements()).toBe(0)
  })

  // The route sends every listed id; 100 is the largest bounded list (?limit=).
  it.each([1, 10, 100, 101, 1500])('reads the people of %i sessions in one statement, as the chunked statements did', async (count) => {
    await testDb.insert(schema.user).values({ id: 'dan', name: 'DAN', email: 'dan@co.com', emailVerified: true }).run()
    const ids = await seedMixed(count)
    const statements = countStatements()

    const result = profiles(await getSessionRosters('agent-a', ids))

    expect(statements()).toBe(1)
    // The counter sees the statements this replaced: one per 500 ids, then the users if anyone wrote.
    const before = await participantsBeforeSingleRead('agent-a', ids)
    expect(statements()).toBe(1 + Math.ceil(count / 500) + (before.size ? 1 : 0))
    expect(shape(result)).toEqual(shape(before))
  })

  it.each([
    ['a named list', 40],
    ['the whole list', 400],
  ])('answers what the chunked statements did for part of an agent\'s sessions (%s)', async (_name, asked) => {
    await testDb.insert(schema.user).values([
      { id: 'dan', name: 'DAN', email: 'dan@co.com', emailVerified: true },
      { id: 'eve', name: 'Eve', email: 'eve@co.com', emailVerified: false, status: 'invited', avatarOverride: '/api/profile/images/0f8fad5b-d9cb-469f-a165-70867728950e.png' },
    ]).run()
    const all = await seedMixed(600)
    await authored(all[1]!, 'eve', 5)
    // Asked-for ids repeat, and some belong to no session at all.
    const ids = [...all.slice(0, asked), all[1]!, 'no-such-session']

    const result = profiles(await getSessionRosters('agent-a', ids))

    expect(shape(result)).toEqual(shape(await participantsBeforeSingleRead('agent-a', ids)))
    expect(result.get(all[1]!)?.[0]).toMatchObject({ id: 'eve', invited: true })
    expect([...result.keys()].every(id => ids.includes(id))).toBe(true)
    expect([...result.values()].flat().some(p => p.id === 'dan')).toBe(false)
    expect(result.has(all[0]!)).toBe(false)
    expect(result.has(all[asked]!)).toBe(false)
  })

  it.each([10, 400])('drops a deleted user from every session (%i sessions)', async (count) => {
    await testDb.insert(schema.user).values({ id: 'dan', name: 'DAN', email: 'dan@co.com', emailVerified: true }).run()
    const ids = await seedMixed(count)
    await testDb.delete(schema.user).where(eq(schema.user.id, 'ann')).run()

    const result = profiles(await getSessionRosters('agent-a', ids))

    expect([...result.values()].flat().some(p => p.id === 'ann')).toBe(false)
    expect(shape(result)).toEqual(shape(await participantsBeforeSingleRead('agent-a', ids)))
  })

  // The writer lookup reuses the grouped agent slug. D1 allows 100 bound parameters.
  it.each([1, 100])('binds one JSON array for %i session ids', (count) => {
    const ids = Array.from({ length: count }, (_, i) => `s-${i}`)
    expect(sessionRostersQuery('agent-a', new Set(ids)).toSQL().params).toEqual(['agent-a', JSON.stringify(ids), 'agent-a'])
  })

  it.each([101, 5000])('binds no session ids for %i of them', (count) => {
    const ids = new Set(Array.from({ length: count }, (_, i) => `s-${i}`))
    expect(sessionRostersQuery('agent-a', ids).toSQL().params).toEqual(['agent-a', 'agent-a'])
  })

  it.each([1, 100, 101])('uses the covering index to group writers and seek each latest message (%i ids)', async (count) => {
    const ids = new Set(Array.from({ length: count }, (_, i) => `s-${i}`))
    const plan = await testDb.all<{ detail: string }>(sql`explain query plan ${sessionRostersQuery('agent-a', ids).getSQL()}`)
    const details = plan.map(row => row.detail)
    expect(details).toContainEqual(expect.stringContaining('SEARCH message_author USING COVERING INDEX message_author_writer_latest_idx (agent_slug=?'))
    expect(details).toContainEqual(expect.stringContaining('SEARCH latest USING COVERING INDEX message_author_writer_latest_idx (agent_slug=? AND session_id=? AND user_id=? AND author_agent_slug=? AND created_at=?)'))
    expect(details.filter(detail => detail.includes('TEMP B-TREE'))).toEqual(['USE TEMP B-TREE FOR ORDER BY'])
    expect(details.some(detail => /^SEARCH user USING INDEX sqlite_autoindex_user_1 \(id=\?\)/.test(detail))).toBe(true)
    expect(details.some(detail => detail.startsWith('SCAN message_author') || detail.startsWith('SCAN user') || detail.startsWith('SCAN agents'))).toBe(false)
  })

  it('lists the people and the other agents that wrote, each once, in the order they first wrote', async () => {
    await authored('s1', 'bob', 100)
    await agentAuthored('s1', 'agent-b', 150)
    await authored('s1', 'ann', 200)
    await authored('s1', 'bob', 300)
    await agentAuthored('s1', 'agent-b', 400)

    const roster = await rosterOf('agent-a', 's1')

    expect(roster.people.map(p => p.id)).toEqual(['bob', 'ann'])
    expect(roster.people[0]).toMatchObject({ name: 'BOB', email: 'bob@co.com' })
    expect(roster.agents).toMatchObject([{ slug: 'agent-b', name: 'Support Triage', avatar: { color: 'tonal-brown', shape: 'triangle' } }])
  })

  it('gives each writer the time and id of their last message', async () => {
    await authored('s1', 'bob', 100)
    await agentAuthored('s1', 'agent-b', 150)
    await authored('s1', 'ann', 200)
    await authored('s1', 'bob', 300)
    const bobLast = `m-${seq}`
    await agentAuthored('s1', 'agent-b', 400)
    const agentLast = `m-${seq}`

    const roster = await rosterOf('agent-a', 's1')

    expect(roster.people.map(p => [p.id, p.lastWroteAt, p.lastMessageId])).toEqual([
      ['bob', new Date(300).toISOString(), bobLast],
      ['ann', new Date(200).toISOString(), `m-${seq - 2}`],
    ])
    expect(roster.agents.map(a => [a.slug, a.lastWroteAt, a.lastMessageId])).toEqual([['agent-b', new Date(400).toISOString(), agentLast]])
  })

  it('seeks the latest message only within the same agent, session and writer, even at a tied time', async () => {
    const common = { agentSlug: 'agent-a', sessionId: 's1', createdAt: new Date(100) }
    await testDb.insert(schema.messageAuthor).values([
      { ...common, id: 'a', userId: 'ann' },
      { ...common, id: 'b', authorAgentSlug: 'agent-b' },
      { ...common, id: 'c', authorAgentSlug: 'agent-b' },
      { ...common, id: 'd', userId: 'ann', agentSlug: 'agent-b' },
      { ...common, id: 'e', userId: 'ann', sessionId: 's2' },
      { ...common, id: 'f', userId: 'bob' },
    ]).run()

    const roster = await rosterOf('agent-a', 's1')
    expect(roster.people.map(person => person.lastMessageId)).toEqual(['a', 'f'])
    expect(roster.agents.map(agent => agent.lastMessageId)).toEqual(['c'])
  })

  it('names one last message when two were written in the same instant', async () => {
    await authored('s1', 'ann', 100)
    await authored('s1', 'ann', 100)

    const [ann] = (await rosterOf('agent-a', 's1')).people

    // Ties break on the id, so the answer does not change between reads.
    expect(ann?.lastMessageId).toBe([`m-${seq - 1}`, `m-${seq}`].sort().at(-1))
    expect((await rosterOf('agent-a', 's1')).people[0]?.lastMessageId).toBe(ann?.lastMessageId)
  })

  it('leaves out the session\'s own agent, integrations, and the person billed for an agent\'s message', async () => {
    await agentAuthored('s1', 'agent-a', 100)
    await authored('s1', null, 200)
    await agentAuthored('s1', 'agent-b', 300)

    const roster = await rosterOf('agent-a', 's1')

    expect(roster.people).toEqual([])
    expect(roster.agents.map(a => a.slug)).toEqual(['agent-b'])
  })

  it('leaves out other sessions and the same session id under another agent', async () => {
    await authored('s2', 'ann', 100)
    await authored('s1', 'cat', 100, 'agent-b')

    expect(await rosterOf('agent-a', 's1')).toEqual({ people: [], agents: [] })
  })

  it('leaves out an agent that has been deleted', async () => {
    await agentAuthored('s1', 'agent-gone', 100)
    await authored('s1', 'ann', 200)

    const roster = await rosterOf('agent-a', 's1')

    expect(roster.agents).toEqual([])
    expect(roster.people.map(p => p.id)).toEqual(['ann'])
  })

  it('keeps each session\'s writers and last messages apart', async () => {
    await authored('s1', 'ann', 100)
    const annInS1 = `m-${seq}`
    await agentAuthored('s2', 'agent-b', 150)
    await authored('s2', 'ann', 200)
    const annInS2 = `m-${seq}`
    await authored('s1', 'bob', 300)

    const result = await getSessionRosters('agent-a', ['s1', 's2'])

    expect(result.get('s1')?.people.map(p => [p.id, p.lastMessageId])).toEqual([['ann', annInS1], ['bob', `m-${seq}`]])
    expect(result.get('s1')?.agents).toEqual([])
    expect(result.get('s2')?.people.map(p => [p.id, p.lastMessageId])).toEqual([['ann', annInS2]])
    expect(result.get('s2')?.agents.map(a => a.slug)).toEqual(['agent-b'])
  })

  it('answers a session only other agents wrote in', async () => {
    await agentAuthored('s1', 'agent-b', 100)

    expect((await getSessionRosters('agent-a', ['s1'])).get('s1')).toMatchObject({ people: [], agents: [{ slug: 'agent-b' }] })
  })
})


describe('getAgentsWaitingOnSessions', () => {
  beforeEach(async () => {
    handle = await createTestDatabase()
    testDb = handle.db
    const at = new Date(0)
    await testDb.insert(schema.agents).values([
      { slug: 'agent-a', name: 'Revenue', avatarColor: 'tonal-blue', avatarShape: 'circle', createdAt: at },
      { slug: 'agent-b', name: 'Support Triage', avatarColor: 'tonal-brown', avatarShape: 'triangle', createdAt: at },
      { slug: 'agent-c', name: 'Scout', avatarColor: 'tonal-red', avatarShape: 'circle', createdAt: at },
    ]).run()
  })

  afterEach(async () => {
    await handle.close()
  })

  /** A session of `waiterAgent` invoked agent-a's `sessionId` and waits for its answer. */
  async function waitsOn(waiterAgent: string, waiterSession: string, sessionId = 's1') {
    await sessionWaits.open({
      waiter: { type: 'session', agentSlug: waiterAgent, sessionId: waiterSession },
      on: { kind: 'agent-session', agentSlug: 'agent-a', sessionId },
      since: 0, cardsBefore: [], noted: [],
    })
  }

  it('names each agent waiting on the session once, in the order its first wait opened, as the thread draws it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(1000)
      await waitsOn('agent-c', 'c1')
      vi.setSystemTime(2000)
      await waitsOn('agent-b', 'b1')
      vi.setSystemTime(3000)
      await waitsOn('agent-c', 'c2')
    } finally {
      vi.useRealTimers()
    }
    expect((await getAgentsWaitingOnSessions('agent-a', ['s1'])).get('s1')).toEqual([
      { slug: 'agent-c', name: 'Scout', avatar: { color: 'tonal-red', shape: 'circle' } },
      { slug: 'agent-b', name: 'Support Triage', avatar: { color: 'tonal-brown', shape: 'triangle' } },
    ])
  })

  it('leaves out the session\'s own agent, a deleted agent, and waits on other sessions', async () => {
    await waitsOn('agent-a', 'a2')
    await waitsOn('agent-gone', 'g1')
    await waitsOn('agent-b', 'b1', 's2')
    const waiting = await getAgentsWaitingOnSessions('agent-a', ['s1', 's2'])
    expect(waiting.has('s1')).toBe(false)
    expect(waiting.get('s2')?.map(agent => agent.slug)).toEqual(['agent-b'])
  })

  it('answers several sessions apart, in two statements, leaving out sessions not asked for', async () => {
    await waitsOn('agent-b', 'b1', 's1')
    await waitsOn('agent-c', 'c1', 's2')
    await waitsOn('agent-b', 'b2', 's3')
    const prepare = vi.spyOn((testDb as unknown as { session: { prepareQuery(): unknown } }).session, 'prepareQuery')

    const waiting = await getAgentsWaitingOnSessions('agent-a', ['s1', 's2', 'no-such-session'])

    // The waits on the agent's sessions, then the waiting agents' names and faces.
    expect(prepare.mock.calls.length).toBe(2)
    expect([...waiting.keys()].sort()).toEqual(['s1', 's2'])
    expect(waiting.get('s1')?.map(agent => agent.slug)).toEqual(['agent-b'])
    expect(waiting.get('s2')?.map(agent => agent.slug)).toEqual(['agent-c'])
  })

  it('leaves out waits on another agent\'s session of the same id', async () => {
    await sessionWaits.open({
      waiter: { type: 'session', agentSlug: 'agent-b', sessionId: 'b1' },
      on: { kind: 'agent-session', agentSlug: 'agent-c', sessionId: 's1' },
      since: 0, cardsBefore: [], noted: [],
    })
    expect((await getAgentsWaitingOnSessions('agent-a', ['s1'])).size).toBe(0)
  })

  it('reads nothing for no sessions', async () => {
    await waitsOn('agent-b', 'b1')
    const prepare = vi.spyOn((testDb as unknown as { session: { prepareQuery(): unknown } }).session, 'prepareQuery')
    expect((await getAgentsWaitingOnSessions('agent-a', [])).size).toBe(0)
    expect(prepare).not.toHaveBeenCalled()
  })
})
