import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DecisionAnswer, DecisionRequest } from '@shared/lib/decision/types'

const decision = vi.hoisted(() => ({
  configured: true,
  answer: null as DecisionAnswer | null,
  error: null as Error | null,
  requests: [] as DecisionRequest[],
}))
vi.mock('@shared/lib/config/settings', () => ({ getSettings: async () => ({}) }))
vi.mock('@shared/lib/decision', () => ({
  configuredDecisionProviderFrom: () => decision.configured
    ? {
        decideFrom: async (_settings: unknown, request: DecisionRequest) => {
          decision.requests.push(request)
          if (decision.error) throw decision.error
          return { agent: decision.answer }
        },
      }
    : null,
}))

import { SUGGEST_AGENT_MAX_OPTIONS, suggestAgent, type AgentCandidate } from './suggest-agent'

const todo = { todo: { title: 'Reply to the Acme invoice email', description: 'Confirm the due date.' } }
const agents: AgentCandidate[] = [
  { slug: 'email-triage', name: 'Email Triage', description: 'Sorts and answers email.', lastActivityAt: new Date('2026-12-01') },
  { slug: 'finance-bot', name: 'Finance Bot', description: 'Handles invoices and payments.', lastActivityAt: new Date('2026-12-05') },
  { slug: 'web-researcher', name: 'Web Researcher', lastActivityAt: null },
]

function choice(probabilities: Record<string, number>): DecisionAnswer {
  const [best] = Object.entries(probabilities).sort(([, a], [, b]) => b - a)
  return { type: 'choice', choice: best[0], confidence: best[1], probabilities }
}

beforeEach(() => {
  decision.configured = true
  decision.answer = null
  decision.error = null
  decision.requests = []
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('suggestAgent', () => {
  it('asks about a todo as a todo and a message as a message, reading both ends of a long one', async () => {
    decision.answer = choice({ 'finance-bot': 0.9, 'email-triage': 0.1 })
    await suggestAgent(todo, agents)
    expect(decision.requests[0].state).toEqual(todo)
    expect(decision.requests[0].questions.agent.instructions).toContain('todo')
    expect(await suggestAgent({ message: `Notes. ${'We talked. '.repeat(900)} Pay this invoice.` }, agents)).toBe('finance-bot')
    const { message } = decision.requests[1].state as { message: string }
    expect(message).toMatch(/^Notes\..*Pay this invoice\.$/s)
    expect(message.length).toBeLessThanOrEqual(6000)
    expect(decision.requests[1].questions.agent.instructions).toContain('`message`')
  })

  it('suggests the top agent when it is at least twice as likely as the next', async () => {
    decision.answer = choice({ 'finance-bot': 0.7, 'email-triage': 0.25, 'web-researcher': 0.05 })
    expect(await suggestAgent(todo, agents)).toBe('finance-bot')
    expect(decision.requests[0].questions.agent).toMatchObject({
      type: 'choice',
      options: {
        'finance-bot': 'Finance Bot: Handles invoices and payments.',
        'email-triage': 'Email Triage: Sorts and answers email.',
        'web-researcher': 'Web Researcher',
      },
    })
  })

  it('judges the lead by ratio, so a provider that scales every probability down still suggests', async () => {
    decision.answer = choice({ 'finance-bot': 0.07, 'email-triage': 0.025, 'web-researcher': 0.005 })
    expect(await suggestAgent(todo, agents)).toBe('finance-bot')
  })

  it('suggests nothing when no agent clearly leads', async () => {
    decision.answer = choice({ 'finance-bot': 0.5, 'email-triage': 0.4, 'web-researcher': 0.1 })
    expect(await suggestAgent(todo, agents)).toBeNull()
  })

  it('suggests nothing when the model refuses, fails or picks an agent it was not offered', async () => {
    decision.answer = { type: 'refused' }
    expect(await suggestAgent(todo, agents)).toBeNull()
    decision.answer = choice({ 'deleted-agent': 0.9, 'finance-bot': 0.1 })
    expect(await suggestAgent(todo, agents)).toBeNull()
    decision.error = new Error('Platform decision request failed (500)')
    expect(await suggestAgent(todo, agents)).toBeNull()
  })

  it('asks nothing without a decision model: no summarizer fallback', async () => {
    decision.configured = false
    decision.answer = choice({ 'finance-bot': 0.9, 'email-triage': 0.1 })
    expect(await suggestAgent(todo, agents)).toBeNull()
    expect(decision.requests).toEqual([])
  })

  it('offers only the most recently used agents, and asks nothing without agents', async () => {
    const many = Array.from({ length: SUGGEST_AGENT_MAX_OPTIONS + 5 }, (_, i) => ({
      slug: `agent-${i}`, name: `Agent ${i}`, lastActivityAt: new Date(Date.UTC(2026, 0, i + 1)),
    }))
    decision.answer = choice({ 'agent-24': 0.9, 'agent-23': 0.1 })
    await suggestAgent(todo, many)
    const offered = Object.keys((decision.requests[0].questions.agent as { options: Record<string, string> }).options)
    expect(offered).toHaveLength(SUGGEST_AGENT_MAX_OPTIONS)
    expect(offered).not.toContain('agent-4')

    expect(await suggestAgent(todo, [])).toBeNull()
    expect(decision.requests).toHaveLength(1)
  })
})
