import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { backgroundSettled } from '@shared/lib/background'
import { agents } from '@shared/lib/db/schema'

let handle: TestDatabase
vi.mock('@shared/lib/db', () => ({ get db() { return handle.db } }))

import app from './index'
import {
  clearAgentCapabilityOverride,
  getAgentCapabilitySettings,
  getSettings,
  mutateSettings,
} from '@shared/lib/config/settings'

// Mounted from index.ts beside the agent router: assert against the real app so
// the agent router's ResolveAgent() is proven to run in front of it.
describe('/api/agents/:id/capabilities', () => {
  beforeEach(async () => {
    handle = await createTestDatabase()
    await handle.db.insert(agents).values([
      { slug: 'helper', name: 'Helper', createdAt: new Date() },
      { slug: 'other', name: 'Other', createdAt: new Date() },
    ])
  })
  afterEach(async () => {
    await backgroundSettled()
    await handle.close()
  })

  const put = (slug: string, body: unknown) => app.request(`/api/agents/${slug}/capabilities`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

  it('follows the global policy until an override is set', async () => {
    const res = await app.request('/api/agents/helper/capabilities')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      global: { subagents: 'allow', workflows: 'review' },
      override: {},
      effective: { subagents: 'allow', workflows: 'review' },
    })
  })

  it('sets one agent\'s override without touching the global policy or other agents', async () => {
    const res = await put('helper', { workflows: 'allow' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ override: { workflows: 'allow' }, effective: { subagents: 'allow', workflows: 'allow' } })

    expect(await getAgentCapabilitySettings('helper')).toEqual({ subagents: 'allow', workflows: 'allow' })
    expect(await getAgentCapabilitySettings('other')).toEqual({ subagents: 'allow', workflows: 'review' })
    expect((await getSettings()).agentCapabilities).toEqual({ subagents: 'allow', workflows: 'review' })
  })

  it('can be stricter than the global policy, and the global policy shows through cleared keys', async () => {
    await put('helper', { subagents: 'block', workflows: 'allow' })
    await mutateSettings((s) => { s.agentCapabilities = { subagents: 'allow', workflows: 'block' } })
    expect(await getAgentCapabilitySettings('helper')).toEqual({ subagents: 'block', workflows: 'allow' })

    const res = await put('helper', { workflows: null })
    expect(await res.json()).toMatchObject({ override: { subagents: 'block' }, effective: { subagents: 'block', workflows: 'block' } })

    await put('helper', { subagents: null })
    expect((await getSettings()).agentCapabilityOverrides).toEqual({})
  })

  it('rejects unknown policies and keys', async () => {
    expect((await put('helper', { workflows: 'always' })).status).toBe(400)
    expect((await put('helper', { browsing: 'allow' })).status).toBe(400)
    expect((await getSettings()).agentCapabilityOverrides).toBeUndefined()
  })

  it('answers 404 for an agent that does not exist', async () => {
    expect((await app.request('/api/agents/missing/capabilities')).status).toBe(404)
    expect((await put('missing', { workflows: 'allow' })).status).toBe(404)
  })

  it('drops a deleted agent\'s overrides so a reused slug starts on the global policy', async () => {
    await put('helper', { workflows: 'allow' })
    await put('other', { workflows: 'block' })
    await clearAgentCapabilityOverride('helper')
    expect((await getSettings()).agentCapabilityOverrides).toEqual({ other: { workflows: 'block' } })
  })

  it('ignores a stored override value it does not recognize instead of honoring it', async () => {
    await mutateSettings((s) => {
      s.agentCapabilityOverrides = { helper: { workflows: 'yolo', subagents: 'review' } } as never
    })
    expect(await getAgentCapabilitySettings('helper')).toEqual({ subagents: 'review', workflows: 'review' })
  })

  it('does not treat inherited object keys as agent slugs', async () => {
    expect(await getAgentCapabilitySettings('constructor')).toEqual({ subagents: 'allow', workflows: 'review' })
  })
})
