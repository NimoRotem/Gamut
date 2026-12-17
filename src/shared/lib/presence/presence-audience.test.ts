// @libsql-must-pass
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sql } from 'drizzle-orm'
import { agentAcl, authSession, user } from '../db/schema'
import { createTestDatabase, type TestDatabase } from '../db/testing/create-test-database'
import { authorizedPresenceMovers, peopleWhoCanOpen, presenceAudienceQuery } from './presence-audience'

let handle: TestDatabase
vi.mock('../db', () => ({ get db() { return handle.db } }))

beforeEach(async () => { handle = await createTestDatabase() })
afterEach(async () => { await handle.close() })

describe('presence audience', () => {
  it('only sends locations to a current login belonging to this reader', async () => {
    const members = ['reader', 'other', 'banned']
    await handle.db.insert(user).values(members.map(id => ({
      id, name: id, email: `${id}@example.test`, banned: id === 'banned',
    }))).run()
    await handle.db.insert(agentAcl).values(members.map(id => ({
      id, userId: id, agentSlug: 'shared', role: 'viewer' as const, createdAt: new Date(),
    }))).run()
    await handle.db.insert(authSession).values(['reader', 'other', 'expired'].map(id => ({
      id, token: id, userId: id === 'other' ? 'other' : 'reader',
      expiresAt: id === 'expired' ? new Date(0) : new Date(Date.now() + 60_000),
    }))).run()
    const check = (sessionId: string) => authorizedPresenceMovers('shared', 'reader', sessionId, members)
    expect(await check('reader')).toEqual(new Set(['reader', 'other']))
    expect(await check('other')).toEqual(new Set())
    expect(await check('expired')).toEqual(new Set())

    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const pending = check('reader')
      vi.setSystemTime(Date.now() + 61_000)
      expect(await pending).toEqual(new Set())
    } finally { vi.useRealTimers() }
  })

  it('keeps query parameters out of authorization errors sent to background reporting', async () => {
    await handle.db.run(sql`drop table session`)
    const check = authorizedPresenceMovers('agent-id', 'reader-id', 'login-id', ['mover-id'])
    await expect(check).rejects.toMatchObject({ message: 'Presence authorization query failed' })
    await expect(check).rejects.not.toHaveProperty('cause')
  })

  it.each([1, 100])('looks up memberships by agent for a batch of %i', async (count) => {
    const slugs = Array.from({ length: count }, (_, i) => `agent-${i}`)
    const query = presenceAudienceQuery(slugs)
    expect(query.toSQL().params.length).toBeLessThanOrEqual(100)
    const plan = await handle.db.all<{ detail: string }>(sql`explain query plan ${query.getSQL()}`)
    expect(plan.map(row => row.detail)).toContainEqual(expect.stringMatching(/^SEARCH agent_acl USING .*INDEX agent_acl_agent_slug_idx/))
  })

  it('keeps members on their agents and includes an admin just once even when also a member', async () => {
    await handle.db.insert(user).values(['viewer', 'admin', 'other'].map(id => ({
      id, name: id, email: `${id}@example.test`, role: id === 'admin' ? 'admin' : 'user',
    }))).run()
    await handle.db.insert(agentAcl).values(['viewer', 'admin', 'other'].map(id => ({
      id, userId: id, agentSlug: id === 'other' ? 'private' : 'shared', role: 'viewer' as const, createdAt: new Date(),
    }))).run()
    const audience = await peopleWhoCanOpen(['shared', 'empty', 'shared'])
    expect(audience.get('shared')?.sort()).toEqual(['admin', 'viewer'])
    expect(audience.get('empty')).toEqual(['admin'])
    expect(audience.has('private')).toBe(false)
  })
})
