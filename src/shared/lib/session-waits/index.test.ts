import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppDatabase } from '../db/drivers/types'
import { createTestDatabase, type TestDatabase } from '../db/testing/create-test-database'
import { judgeCallee, LOST_AFTER_MS, sessionWaits, type CalleeLook, type SessionWaitData } from '.'

let testDb: AppDatabase
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))

const SINCE = 1_000_000
const NOW = SINCE + 10 * 60_000

const wait = (overrides: Partial<SessionWaitData> = {}): SessionWaitData => ({
  waiter: { type: 'session', agentSlug: 'a', sessionId: 's1' },
  on: { kind: 'agent-session', agentSlug: 'b', sessionId: 's9' },
  since: SINCE,
  cardsBefore: [],
  noted: [],
  ...overrides,
})

const idle = (overrides: Partial<CalleeLook> = {}): CalleeLook => ({ running: false, asks: [], lastActivityAt: NOW, waits: [], cards: [], ...overrides })

describe('what a waiter hears about its callee', () => {
  it('a pause while the callee\'s turn waits on a person, or for a call held on a card since the row opened, but not on a request it had open before the row', () => {
    expect(judgeCallee(wait({ cardsBefore: ['old'] }), idle({ running: true, asks: ['old', 'new'] }), undefined, NOW)).toEqual({ kind: 'paused', causes: ['person'] })
    expect(judgeCallee(wait({ cardsBefore: ['old'] }), idle({ running: true, asks: ['old'] }), undefined, NOW)).toEqual({ kind: 'running' })
    expect(judgeCallee(wait({ cardsBefore: ['old'] }), idle({ cards: ['old', 'new'] }), { outcome: 'completed', at: NOW }, NOW)).toEqual({ kind: 'paused', causes: ['person'] })
    expect(judgeCallee(wait({ cardsBefore: ['old'] }), idle({ cards: ['old'] }), { outcome: 'completed', at: NOW }, NOW)).toEqual({ kind: 'finished', outcome: 'completed' })
  })

  it('a pause for a wake the callee set since the prompt, but not for one it held before, nor while it runs', () => {
    expect(judgeCallee(wait(), idle({ waits: [{ cause: 'wake', openedAt: SINCE + 1 }] }), { outcome: 'completed', at: NOW }, NOW)).toEqual({ kind: 'paused', causes: ['wake'] })
    expect(judgeCallee(wait(), idle({ waits: [{ cause: 'wake', openedAt: SINCE - 1 }] }), { outcome: 'completed', at: NOW }, NOW)).toEqual({ kind: 'finished', outcome: 'completed' })
    expect(judgeCallee(wait(), idle({ running: true, waits: [{ cause: 'wake', openedAt: SINCE + 1 }] }), { outcome: 'completed', at: NOW }, NOW)).toEqual({ kind: 'running' })
  })

  it('lost: idle with no settle heard, only once a minute has passed', () => {
    expect(judgeCallee(wait(), idle({ lastActivityAt: NOW - LOST_AFTER_MS + 1_000 }), undefined, NOW)).toEqual({ kind: 'running' })
    expect(judgeCallee(wait(), idle({ lastActivityAt: NOW - LOST_AFTER_MS - 1_000 }), undefined, NOW)).toEqual({ kind: 'finished', outcome: 'lost' })
  })
})

describe('a settle heard before the pause ended', () => {
  it('answers once nothing holds the callee, the settle just heard first', () => {
    const before = wait({ settled: { outcome: 'failed', error: 'boom', at: NOW } })
    expect(judgeCallee(before, idle({ lastActivityAt: NOW - LOST_AFTER_MS - 1_000 }), undefined, NOW)).toEqual({ kind: 'finished', outcome: 'failed', error: 'boom' })
    expect(judgeCallee(before, idle(), { outcome: 'completed', at: NOW }, NOW)).toEqual({ kind: 'finished', outcome: 'completed' })
    expect(judgeCallee(before, idle({ waits: [{ cause: 'wake', openedAt: SINCE + 1 }] }), undefined, NOW)).toEqual({ kind: 'paused', causes: ['wake'] })
  })
})

describe('the waits touching an agent', () => {
  let handle: TestDatabase
  beforeEach(async () => {
    handle = await createTestDatabase()
    testDb = handle.db
  })
  afterEach(async () => {
    await handle.close()
  })

  it('are the rows with its session at either end, not an agent whose slug starts the same', async () => {
    await sessionWaits.open(wait())
    await sessionWaits.open(wait({ waiter: { type: 'session', agentSlug: 'b', sessionId: 's9' }, on: { kind: 'agent-session', agentSlug: 'a', sessionId: 's2' } }))
    await sessionWaits.open(wait({ waiter: { type: 'session', agentSlug: 'ab', sessionId: 's3' }, on: { kind: 'agent-session', agentSlug: 'b', sessionId: 's8' } }))

    expect((await sessionWaits.touching('a')).map(({ waiter }) => waiter.agentSlug).sort()).toEqual(['a', 'b'])
  })

  it('replaces the row a waiter holds on the same session with a new one: new id, its own data', async () => {
    const first = await sessionWaits.open(wait({ noted: ['wake'], notice: { text: 'old', outcome: 'completed' } }))
    const second = await sessionWaits.open(wait({ since: SINCE + 1 }))

    expect(second.id).not.toBe(first.id)
    expect(await sessionWaits.get(first.id)).toBeNull()
    expect(await sessionWaits.heldBy(wait().waiter)).toMatchObject([{ id: second.id, since: SINCE + 1, noted: [] }])
    expect(await sessionWaits.heldBy(wait().waiter)).not.toMatchObject([{ notice: expect.anything() }])
  })
})
