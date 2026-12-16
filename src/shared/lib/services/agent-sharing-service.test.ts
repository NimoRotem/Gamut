// @libsql-must-pass
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { agentAcl, agents, user } from '@shared/lib/db/schema'
import { listAgentMembersByAgent } from './agent-members-service'
import { changeAgentShare, listAgentShares } from './agent-sharing-service'
import { deleteTargetGrant, evaluate, getPolicy, setPolicy } from './x-agent-policy-service'

let handle: TestDatabase
vi.mock('@shared/lib/db', () => ({ get db() { return handle.db } }))
beforeEach(async () => { handle = await createTestDatabase() })
afterEach(async () => { await handle.close() })

it('keeps member and share lookups within the D1 parameter limit for 180 agents', async () => {
  const slugs = Array.from({ length: 180 }, (_, index) => `agent-${index}`)
  const createdAt = new Date()
  await handle.db.insert(agents).values({ slug: 'caller', name: 'Caller', createdAt }).run()
  await handle.db.insert(user).values({ id: 'viewer', name: 'Viewer', email: 'viewer@example.test' }).run()
  await handle.db.insert(agentAcl).values({ id: 'grant', userId: 'viewer', agentSlug: 'caller', role: 'owner', createdAt }).run()
  await setPolicy('caller', 'invoke', 'agent-179', 'allow')

  const { session } = handle.db as unknown as { session: { prepareQuery(query: { params: unknown[] }): unknown } }
  const prepare = vi.spyOn(session, 'prepareQuery')
  try {
    const members = await listAgentMembersByAgent([...slugs, 'caller'])
    const shares = await listAgentShares(slugs, 'viewer')
    expect(members.caller.map(member => member.id)).toEqual(['viewer'])
    expect(shares['agent-179'].direct.map(agent => agent.slug)).toEqual(['caller'])
    for (const [query] of prepare.mock.calls) expect(query.params.length).toBeLessThanOrEqual(100)
  } finally {
    prepare.mockRestore()
  }
})

it('counts visible direct grants and resolves inherited access only for the open roster', async () => {
  const now = new Date()
  const slugs = ['target', 'direct', 'inherited', 'private', 'suppressed', 'reader', 'unrelated']
  await handle.db.insert(agents).values(slugs.map(slug => ({ slug, name: slug, createdAt: now }))).run()
  await handle.db.insert(user).values(['viewer', 'owner', 'guest'].map(id => ({ id, name: id, email: id + '@example.test' }))).run()
  const acl = async (userId: string, slug: string, role: 'owner' | 'user' | 'viewer') =>
    handle.db.insert(agentAcl).values({ id: userId + slug, userId, agentSlug: slug, role, createdAt: now }).run()
  for (const slug of slugs.filter(s => s !== 'private')) await acl('viewer', slug, 'viewer')
  for (const slug of ['direct', 'inherited', 'private', 'suppressed']) await acl('owner', slug, 'owner')
  await acl('owner', 'target', 'user')
  await acl('guest', 'target', 'viewer')
  await acl('guest', 'reader', 'owner')
  for (const slug of slugs) await setPolicy(slug, 'invoke', null, 'allow')
  await setPolicy('reader', 'read', 'target', 'allow')
  await setPolicy('direct', 'read', 'target', 'allow')
  await setPolicy('suppressed', 'invoke', 'target', 'review')

  const stack = await listAgentShares(['target'], 'viewer')
  expect(stack.target.direct.map(a => [a.slug, a.role])).toEqual([['direct', 'user'], ['reader', 'viewer']])
  expect(stack.target.global).toEqual([])
  const open = await listAgentShares(['target'], 'viewer', true)
  expect(open.target.direct).toEqual(stack.target.direct)
  expect(open.target.global.map(a => a.slug)).toEqual(['inherited'])
})

it('edits only this direction, preserves restrictions, and removes only direct grants', async () => {
  await setPolicy('target', 'read', 'caller', 'block')
  await setPolicy('caller', 'read', null, 'allow')
  await setPolicy('caller', 'invoke', null, 'allow')
  await changeAgentShare('caller', 'target', 'user')
  expect(await evaluate('caller', 'invoke', 'target')).toBe('allow')
  await changeAgentShare('caller', 'target', 'viewer')
  expect(await evaluate('caller', 'invoke', 'target')).toBe('review')
  expect(await deleteTargetGrant('caller', 'invoke', 'target')).toBe(0)
  await changeAgentShare('caller', 'target', 'remove')
  expect(await getPolicy('caller', 'read', 'target')).toBeNull()
  expect(await evaluate('caller', 'read', 'target')).toBe('allow')
  expect(await evaluate('caller', 'invoke', 'target')).toBe('review')
  expect(await evaluate('target', 'read', 'caller')).toBe('block')

  await changeAgentShare('other', 'target', 'viewer')
  await setPolicy('other', 'invoke', null, 'allow')
  expect(await evaluate('other', 'invoke', 'target')).toBe('review')

  await setPolicy('caller', 'invoke', 'target', 'block')
  await changeAgentShare('caller', 'target', 'viewer')
  await changeAgentShare('caller', 'target', 'remove')
  expect(await evaluate('caller', 'invoke', 'target')).toBe('block')
})

it('lists a caller allowed to message this agent by name though its owners have no role here, and only that', async () => {
  const now = new Date()
  const slugs = ['target', 'named', 'named-reader', 'everyone']
  await handle.db.insert(agents).values(slugs.map(slug => ({ slug, name: slug, createdAt: now }))).run()
  await handle.db.insert(user).values(['viewer', 'stranger'].map(id => ({ id, name: id, email: id + '@example.test' }))).run()
  const acl = (userId: string, slug: string, role: 'owner' | 'viewer') =>
    handle.db.insert(agentAcl).values({ id: userId + slug, userId, agentSlug: slug, role, createdAt: now }).run()
  for (const slug of slugs) await acl('viewer', slug, 'viewer')
  for (const slug of slugs.slice(1)) await acl('stranger', slug, 'owner')
  await changeAgentShare('named', 'target', 'user')
  await setPolicy('named-reader', 'read', 'target', 'allow')
  await setPolicy('everyone', 'invoke', null, 'allow')

  const open = await listAgentShares(['target'], 'viewer', true)
  // Reading still needs the owners' role on the target, and so does the allow for all agents.
  expect(open.target.direct).toEqual([expect.objectContaining({ slug: 'named', role: 'user', readDecision: 'block' })])
  expect(open.target.global).toEqual([])
})
