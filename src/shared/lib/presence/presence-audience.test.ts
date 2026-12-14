// @libsql-must-pass
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sql } from 'drizzle-orm'
import { agentAcl, user } from '../db/schema'
import { createTestDatabase, type TestDatabase } from '../db/testing/create-test-database'
import { peopleWhoCanOpen, presenceAudienceQuery } from './presence-audience'

let handle: TestDatabase
vi.mock('../db', () => ({ get db() { return handle.db } }))

beforeEach(async () => { handle = await createTestDatabase() })
afterEach(async () => { await handle.close() })

describe('presence audience', () => {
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
