import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono, type Context, type Next } from 'hono'
import type { ResourceLevel } from '@shared/lib/container/resource-levels'

const LEVELS: ResourceLevel[] = [
  { id: 'default', cpu: 2, memory: '2g' },
  { id: '4c-8g', cpu: 4, memory: '8g' },
]

const state = vi.hoisted(() => ({
  saved: new Map<string, string | null>(),
  calls: [] as string[],
  invalidateFailures: 0,
}))

vi.mock('../middleware/auth', () => ({
  AgentRead: () => async (_c: Context, next: Next) => next(),
  AgentAdmin: () => async (_c: Context, next: Next) => next(),
  getAgentId: () => 'sales',
  getResolvedAgent: () => ({
    container: {
      invalidate: async () => {
        state.calls.push('invalidate')
        if (state.invalidateFailures > 0) {
          state.invalidateFailures -= 1
          throw new Error('The agent object did not answer')
        }
        return 'marked-stale'
      },
    },
  }),
}))
vi.mock('@shared/lib/auth/config', () => ({ getCurrentUserId: () => 'alice' }))
vi.mock('@shared/lib/config/settings', () => ({ getSettings: async () => ({}) }))
vi.mock('@shared/lib/agent-actor', () => ({
  containerHost: {
    resourceLevels: () => LEVELS,
    describeResourceLevels: async () => {
      state.calls.push('describe')
      return { levels: LEVELS, usesAppLimits: true }
    },
  },
  agents: {
    resourceLevel: async (slug: string) => state.saved.get(slug) ?? null,
    setResourceLevel: async (slug: string, levelId: string | null) => {
      state.calls.push(`save ${levelId}`)
      state.saved.set(slug, levelId)
    },
  },
}))
vi.mock('@shared/lib/services/audit-log-service', () => ({
  logAuditEvent: async () => { state.calls.push('audit') },
}))

import agentResourceLevel from './agent-resource-level'

const app = new Hono().route('/api/agents/sales/resource-level', agentResourceLevel)

function pick(levelId: string) {
  return app.request('/api/agents/sales/resource-level', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ levelId }),
  })
}

beforeEach(() => {
  state.saved.clear()
  state.calls = []
  state.invalidateFailures = 0
})

describe('PUT /api/agents/:id/resource-level', () => {
  it('saves the level, then marks the running container stale and audits the change', async () => {
    const res = await pick('4c-8g')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ levelId: '4c-8g', levels: LEVELS })
    expect(state.calls).toEqual(['save 4c-8g', 'invalidate', 'audit', 'describe'])
  })

  it('finishes on a retry a change whose invalidate failed after the save', async () => {
    state.invalidateFailures = 1
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await pick('4c-8g')).status).toBe(500)
    expect(state.saved.get('sales')).toBe('4c-8g')

    state.calls = []
    expect((await pick('4c-8g')).status).toBe(200)
    expect(state.calls).toEqual(['invalidate', 'audit', 'describe'])
  })

  it('stores the default level as no pick', async () => {
    state.saved.set('sales', '4c-8g')
    expect((await pick('default')).status).toBe(200)
    expect(state.saved.get('sales')).toBeNull()
  })

  it('refuses an unknown level without probing capacity', async () => {
    expect((await pick('64c-512g')).status).toBe(400)
    expect(state.calls).toEqual([])
  })
})
