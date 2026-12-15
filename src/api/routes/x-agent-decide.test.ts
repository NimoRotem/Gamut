import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'

vi.mock('@shared/lib/proxy/token-store', () => ({
  validateProxyToken: async (token: string) => (token === 'agent-token' ? 'agent' : null),
}))

const decision = vi.hoisted(() => ({ requests: [] as unknown[], fail: false }))
vi.mock('@shared/lib/decision/decide', () => ({
  decide: async (request: unknown) => {
    decision.requests.push(request)
    if (decision.fail) throw new Error('summarizer unavailable')
    return { source: 'decision-model', answers: { answer: { type: 'yesno', probability: 0.92 } } }
  },
}))

const { default: router, MAX_STATE_CHARS, MAX_QUESTIONS } = await import('./x-agent-decide')
const app = new Hono().route('/api/x-agent/decide', router)

const yesno = { type: 'yesno', instructions: 'Does this command delete files outside /workspace?' }
const call = (body: unknown, token: string | null = 'agent-token') =>
  app.request('/api/x-agent/decide', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  })

beforeEach(() => {
  decision.requests = []
  decision.fail = false
})

describe('POST /api/x-agent/decide', () => {
  it('refuses a call without a valid agent token', async () => {
    expect((await call({ state: 'rm -rf /', questions: { answer: yesno } }, null)).status).toBe(401)
    expect((await call({ state: 'rm -rf /', questions: { answer: yesno } }, 'stolen')).status).toBe(401)
    expect(decision.requests).toEqual([])
  })

  it('answers with the decision result for text and for JSON state', async () => {
    const res = await call({ state: 'rm -rf /', questions: { answer: yesno } })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ source: 'decision-model', answers: { answer: { type: 'yesno', probability: 0.92 } } })

    const state = { tool_name: 'Bash', tool_input: { command: 'ls' } }
    const choice = { type: 'choice', instructions: 'Which kind of command is this?', options: { read: 'Reads files', write: 'Changes files' } }
    expect((await call({ state, questions: { kind: choice } })).status).toBe(200)
    expect(decision.requests).toEqual([
      { state: 'rm -rf /', questions: { answer: yesno } },
      { state, questions: { kind: choice } },
    ])
  })

  it('refuses a state over the size cap and too many or zero questions', async () => {
    expect((await call({ state: 'x'.repeat(MAX_STATE_CHARS + 1), questions: { answer: yesno } })).status).toBe(400)
    expect((await call({ state: { text: 'x'.repeat(MAX_STATE_CHARS) }, questions: { answer: yesno } })).status).toBe(400)
    const many = Object.fromEntries(Array.from({ length: MAX_QUESTIONS + 1 }, (_, i) => [`q${i}`, yesno]))
    expect((await call({ state: 'ls', questions: many })).status).toBe(400)
    expect((await call({ state: 'ls', questions: {} })).status).toBe(400)
    expect((await call({ state: 'ls', questions: { 'bad name': yesno } })).status).toBe(400)
    expect(decision.requests).toEqual([])
  })

  it('answers 502 when no model could answer', async () => {
    decision.fail = true

    const res = await call({ state: 'ls', questions: { answer: yesno } })

    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ error: 'Neither the decision model nor the summarizer model could answer.' })
  })
})
