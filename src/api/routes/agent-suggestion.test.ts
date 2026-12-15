import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono, type Context, type MiddlewareHandler } from 'hono'

const state = vi.hoisted(() => ({
  experimentOn: true,
  usable: new Set<string>(),
  requests: [] as { state: unknown; questions: { agent: { options: Record<string, string> } } }[],
  probabilities: {} as Record<string, number>,
}))

vi.mock('@shared/lib/auth/config', () => ({ getCurrentUserId: () => 'alice' }))
vi.mock('../middleware/auth', () => ({
  Authenticated: (): MiddlewareHandler => async (c, next) => (c.req.header('Test-User') ? next() : c.json({ error: 'Unauthorized' }, 401)),
  canUseAgent: async (_c: Context, slug: string) => state.usable.has(slug),
}))
vi.mock('@shared/lib/services/user-settings-service', () => ({
  isExperimentEnabled: async (_userId: string, id: string) => id === 'dispatch-auto-agent' && state.experimentOn,
}))
vi.mock('@shared/lib/config/settings', () => ({ getSettings: async () => ({}) }))
vi.mock('@shared/lib/decision', () => ({
  configuredDecisionProviderFrom: () => ({
    decideFrom: async (_settings: unknown, request: (typeof state.requests)[number]) => {
      state.requests.push(request)
      const [[choice, confidence]] = Object.entries(state.probabilities).sort(([, a], [, b]) => b - a)
      return { agent: { type: 'choice', choice, confidence, probabilities: state.probabilities } }
    },
  }),
}))
vi.mock('@shared/lib/agent-actor', () => ({
  agents: {
    list: async () => ['finance', 'sales', 'private'].map((slug) => ({
      slug, name: slug, description: `Does ${slug}`, sessions: { summary: async () => ({ lastActivityAt: null }) },
    })),
  },
}))

import agentSuggestionRouter from './agent-suggestion'

const app = new Hono().route('/api/agent-suggestion', agentSuggestionRouter)
const suggest = (body: unknown, headers: Record<string, string> = { 'Test-User': 'alice' }) =>
  app.request('/api/agent-suggestion', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })

beforeEach(() => {
  state.experimentOn = true
  state.usable = new Set(['finance', 'sales'])
  state.requests = []
  state.probabilities = { finance: 0.9, sales: 0.1 }
})

describe('POST /api/agent-suggestion', () => {
  it('suggests the agent for a message, out of those the person can run', async () => {
    const res = await suggest({ message: ' Reconcile the March invoices ' })
    expect(await res.json()).toEqual({ suggestion: { agentSlug: 'finance' } })
    expect(state.requests).toHaveLength(1)
    expect(state.requests[0].state).toEqual({ message: 'Reconcile the March invoices' })
    expect(Object.keys(state.requests[0].questions.agent.options)).toEqual(['finance', 'sales'])
  })

  it('suggests nothing when no agent clearly leads', async () => {
    state.probabilities = { finance: 0.5, sales: 0.4 }
    expect(await (await suggest({ message: 'Reconcile the March invoices' })).json()).toEqual({ suggestion: null })
  })

  it('asks nothing without the experiment, a sign-in or a message', async () => {
    expect((await suggest({ message: '  ' })).status).toBe(400)
    expect((await suggest({ message: 'x'.repeat(6001) })).status).toBe(400)
    expect((await suggest({ message: 'Reconcile the invoices' }, {})).status).toBe(401)
    state.experimentOn = false
    expect((await suggest({ message: 'Reconcile the invoices' })).status).toBe(404)
    expect(state.requests).toEqual([])
  })
})
