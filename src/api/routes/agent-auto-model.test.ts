import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono, type Context, type Next } from 'hono'
import { InMemoryFileOps } from '@shared/lib/agent-actor/testing/in-memory-file-ops'
import type { DecisionAnswer, DecisionRequest } from '@shared/lib/decision/types'
import type { AutoGuidance } from '@shared/lib/llm-provider/auto-model'

const state = vi.hoisted(() => ({
  experimentOn: true,
  configured: true,
  answer: null as DecisionAnswer | null,
  error: null as Error | null,
  requests: [] as DecisionRequest[],
  agent: null as unknown,
  guidance: null as AutoGuidance | null,
  guidanceAnswer: null as DecisionAnswer | null,
  guidanceAsks: [] as { id: string; viewer: unknown }[],
}))
vi.mock('../middleware/auth', () => ({
  AgentUser: () => async (c: Context, next: Next) =>
    c.req.header('x-test-role') === 'user' ? next() : c.json({ error: 'Forbidden' }, 403),
  getResolvedAgent: () => state.agent,
}))
vi.mock('@shared/lib/auth/config', () => ({ getCurrentUserId: () => 'alice' }))
vi.mock('@shared/lib/services/user-settings-service', () => ({
  isExperimentEnabled: async (_userId: string, id: string) => id === 'auto-model' && state.experimentOn,
}))
vi.mock('@shared/lib/config/settings', () => ({ getSettings: async () => ({}) }))
vi.mock('@shared/lib/auth/mode', () => ({ isAuthMode: () => true }))
vi.mock('@shared/lib/llm-provider/connections', () => ({
  connectionAutoGuidance: async (id: string, viewer: unknown) => {
    state.guidanceAsks.push({ id, viewer })
    return state.guidance
  },
}))
vi.mock('@shared/lib/decision', () => ({
  configuredDecisionProviderFrom: () => state.configured
    ? {
        decideFrom: async (_settings: unknown, request: DecisionRequest) => {
          state.requests.push(request)
          if (state.error) throw state.error
          return { work: state.answer, ...(state.guidanceAnswer ? { guidance: state.guidanceAnswer } : {}) }
        },
      }
    : null,
}))

import { agentAutoModelRoutes } from './agent-auto-model'

const app = new Hono().route('/api/agents', agentAutoModelRoutes)

function ask(body: unknown, role = 'user') {
  return app.request('/api/agents/sales/suggest-model-tier', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-role': role },
    body: JSON.stringify(body),
  })
}

function work(probabilities: Record<string, number>): DecisionAnswer {
  const [best] = Object.entries(probabilities).sort(([, a], [, b]) => b - a)
  return { type: 'choice', choice: best[0], confidence: best[1], probabilities }
}

async function tierFor(answer: DecisionAnswer | null) {
  state.answer = answer
  return (await (await ask({ message: 'Run the follow-ups for today' })).json()).tier
}

beforeEach(async () => {
  const files = new InMemoryFileOps()
  await files.putDoc('.claude/skills/draft-followup-email/SKILL.md', '---\ndescription: Drafts follow-ups\n---')
  await files.putDoc('.claude/skills/call-scorecard/SKILL.md', '---\ndescription: Scores calls\n---')
  Object.assign(state, {
    experimentOn: true, configured: true, error: null, requests: [],
    answer: work({ quick: 0.1, task: 0.8, deep: 0.1 }),
    guidance: null, guidanceAnswer: null, guidanceAsks: [],
    agent: { name: 'Sales', description: 'Runs the sales process.', files },
  })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('the tier of model a message needs', () => {
  it('judges the message by what the agent is and can do', async () => {
    const res = await ask({ message: '  Run the follow-ups for today ', attachments: ['notes.pdf'] })
    expect(await res.json()).toEqual({ tier: 'balanced' })
    expect(state.requests[0].state).toEqual({
      message: 'Run the follow-ups for today\n\n[Attached files:]\n- notes.pdf',
      agent: { name: 'Sales', description: 'Runs the sales process.', skills: ['call-scorecard', 'draft-followup-email'] },
    })
  })

  it('leans to the strongest model, and to the fast one only when it is clear', async () => {
    expect(await tierFor(work({ quick: 0.1, task: 0.6, deep: 0.3 }))).toBe('strongest')
    expect(await tierFor(work({ quick: 0.2, task: 0.51, deep: 0.29 }))).toBe('balanced')
    expect(await tierFor(work({ quick: 0.6, task: 0.3, deep: 0.1 }))).toBe('fast')
    expect(await tierFor(work({ quick: 0.59, task: 0.31, deep: 0.1 }))).toBe('balanced')
  })

  it('reads shares, so a provider that scales every probability down gets the same answer', async () => {
    expect(await tierFor(work({ quick: 0.01, task: 0.05, deep: 0.04 }))).toBe('strongest')
    expect(await tierFor(work({ quick: 0.08, task: 0.01, deep: 0.01 }))).toBe('fast')
  })

  it('has no tier when the decision model refuses, fails or is not set up', async () => {
    expect(await tierFor({ type: 'refused' })).toBeNull()
    expect(await tierFor(work({ quick: 0, task: 0, deep: 0 }))).toBeNull()
    state.error = new Error('down')
    expect(await tierFor(work({ deep: 1 }))).toBeNull()
    state.configured = false
    expect(await tierFor(work({ deep: 1 }))).toBeNull()
  })

  it('asks nothing about an empty message', async () => {
    expect(await (await ask({ message: '  ' })).json()).toEqual({ tier: null })
    expect(state.requests).toEqual([])
  })

  it('works for an agent with no skills yet', async () => {
    state.agent = { name: 'Untitled', files: new InMemoryFileOps() }
    expect(await (await ask({ message: 'Build me a sales agent' })).json()).toEqual({ tier: 'balanced' })
    expect(state.requests[0].state).toMatchObject({ agent: { name: 'Untitled', skills: [] } })
  })

  it('is for people who can use the agent and turned the experiment on', async () => {
    expect((await ask({ message: 'Hello there agent' }, 'viewer')).status).toBe(403)
    state.experimentOn = false
    expect((await ask({ message: 'Hello there agent' })).status).toBe(404)
    expect(state.requests).toEqual([])
  })

  describe('with the person’s guidance', () => {
    const guided = async (guidanceAnswer: DecisionAnswer | null) => {
      state.guidanceAnswer = guidanceAnswer
      return (await (await ask({ message: 'Run the follow-ups for today', llmProviderId: 'conn-1' })).json()).tier
    }
    beforeEach(() => {
      state.guidance = { text: 'Opus for anything about pricing.', models: { fast: 'Haiku 5', balanced: 'Sonnet 5', strongest: 'Opus 5' } }
    })

    it('asks about it apart from the work, naming the connection’s models', async () => {
      await guided(work({ fast: 0.1, balanced: 0.1, strongest: 0.1, none: 0.7 }))
      expect(state.guidanceAsks).toEqual([{ id: 'conn-1', viewer: { userId: 'alice', admin: false } }])
      expect(state.requests[0].state).toMatchObject({ guidance: 'Opus for anything about pricing.' })
      expect(Object.keys(state.requests[0].questions)).toEqual(['work', 'guidance'])
      expect(state.requests[0].questions.guidance).toMatchObject({
        type: 'choice',
        options: { fast: 'Haiku 5 (the Fast model)', balanced: 'Sonnet 5 (the Balanced model)', strongest: 'Opus 5 (the Strongest model)' },
      })
    })

    it('decides where it clearly covers the message, and leaves the rest to the judgment', async () => {
      expect(await guided(work({ fast: 0.05, balanced: 0.05, strongest: 0.6, none: 0.3 }))).toBe('strongest')
      expect(await guided(work({ fast: 0.7, balanced: 0.1, strongest: 0.1, none: 0.1 }))).toBe('fast')
      // The work alone says balanced.
      expect(await guided(work({ fast: 0.05, balanced: 0.05, strongest: 0.1, none: 0.8 }))).toBe('balanced')
      expect(await guided(work({ fast: 0.1, balanced: 0.1, strongest: 0.45, none: 0.35 }))).toBe('balanced')
      expect(await guided({ type: 'refused' })).toBe('balanced')
      expect(await guided(null)).toBe('balanced')
    })

    it('is not asked about without a connection, or one the person cannot use', async () => {
      expect(await tierFor(work({ quick: 0.1, task: 0.8, deep: 0.1 }))).toBe('balanced')
      expect(state.guidanceAsks).toEqual([])
      state.guidance = null
      await guided(null)
      expect(Object.keys(state.requests[1].questions)).toEqual(['work'])
      expect(state.requests[1].state).not.toHaveProperty('guidance')
    })

    it('offers each model once, and is not asked about when it names none', async () => {
      state.guidance = { text: 'Opus for pricing.', models: { fast: 'Haiku 5', balanced: 'Opus 5' } }
      expect(await guided(work({ fast: 0.1, balanced: 0.8, none: 0.1 }))).toBe('balanced')
      expect(Object.keys(state.requests[0].questions.guidance.type === 'choice' ? state.requests[0].questions.guidance.options : {}))
        .toEqual(['fast', 'balanced', 'none'])
      state.guidance = { text: 'Opus for pricing.', models: {} }
      await guided(null)
      expect(Object.keys(state.requests[1].questions)).toEqual(['work'])
    })
  })

  it('refuses a body that is not a message', async () => {
    expect((await ask({ text: 'hi' })).status).toBe(400)
    expect((await ask({ message: 'x'.repeat(6001) })).status).toBe(400)
  })
})
