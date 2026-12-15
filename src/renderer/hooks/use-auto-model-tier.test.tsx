// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AutoModelTier } from '@shared/lib/llm-provider/auto-model'
import { useAutoModelTier } from './use-auto-model-tier'

const api = vi.hoisted(() => ({ fetch: vi.fn() }))
vi.mock('@renderer/lib/api', () => ({ apiFetch: api.fetch }))

type Args = Parameters<typeof useAutoModelTier>[0]
const base: Args = { agentSlug: 'sales', message: '', attachments: [], enabled: true }
const answer = (tier: AutoModelTier | null) => ({ ok: true, json: async () => ({ tier }) })
const asked = () => api.fetch.mock.calls.map(([, init]) => JSON.parse(init.body).message)

function mount(args: Partial<Args> = {}) {
  const client = new QueryClient()
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  const view = renderHook((props: Args) => useAutoModelTier(props), { initialProps: { ...base, ...args }, wrapper })
  return { ...view, client, type: (message: string, more: Partial<Args> = {}) => view.rerender({ ...base, ...args, ...more, message }) }
}
async function wait(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  // The query tells its readers on the next tick.
  await act(async () => { await vi.advanceTimersByTimeAsync(1) })
}

beforeEach(() => {
  vi.useFakeTimers()
  api.fetch.mockReset().mockResolvedValue(answer('strongest'))
})
afterEach(() => vi.useRealTimers())

describe('judging a message as it is written', () => {
  it('asks once typing pauses, for the text as it is then', async () => {
    const { result, type } = mount()
    type('build me a')
    await wait(400)
    type('build me a new dashboard')
    await wait(400)
    expect(api.fetch).not.toHaveBeenCalled()
    await wait(200)
    expect(asked()).toEqual(['build me a new dashboard'])
    expect(api.fetch.mock.calls[0][0]).toBe('/api/agents/sales/suggest-model-tier')
    expect(result.current.tier).toBe('strongest')
  })

  it('keeps the last answer while more is typed, and drops it when the text is cleared', async () => {
    const { result, type } = mount({ message: 'build me a dashboard' })
    await wait(600)
    expect(result.current).toMatchObject({ tier: 'strongest', deciding: false })
    let finish!: (value: unknown) => void
    api.fetch.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    type('build me a dashboard? no, is amplitude connected')
    expect(result.current.tier).toBe('strongest')
    await wait(600)
    expect(result.current).toMatchObject({ tier: 'strongest', deciding: true })
    await act(async () => finish(answer('fast')))
    await wait(0)
    expect(result.current).toMatchObject({ tier: 'fast', deciding: false })
    type('')
    expect(result.current.tier).toBeNull()
  })

  it('judges the text again for another agent, without showing the last one’s answer', async () => {
    const { result, type } = mount({ message: 'run the weekly report' })
    await wait(600)
    expect(result.current.tier).toBe('strongest')
    api.fetch.mockResolvedValue(answer('fast'))
    type('run the weekly report', { agentSlug: 'finance' })
    expect(result.current.tier).toBeNull()
    await wait(600)
    expect(api.fetch.mock.calls.map(([url]) => url)).toEqual(['/api/agents/sales/suggest-model-tier', '/api/agents/finance/suggest-model-tier'])
    expect(result.current.tier).toBe('fast')
  })

  it('waits while the agent may still change, then asks at once, for that agent only', async () => {
    const { result, type } = mount({ message: 'run the weekly report', hold: true })
    await wait(2000)
    expect(api.fetch).not.toHaveBeenCalled()
    expect(result.current).toMatchObject({ tier: null, deciding: false })
    // Off for a moment while the new agent's models load: the pause is not served twice.
    type('run the weekly report', { agentSlug: 'finance', hold: false, enabled: false })
    type('run the weekly report', { agentSlug: 'finance', hold: false })
    await wait(0)
    await wait(0)
    expect(api.fetch.mock.calls.map(([url]) => url)).toEqual(['/api/agents/finance/suggest-model-tier'])
    expect(result.current.tier).toBe('strongest')
  })

  it('says nothing about a word or two, and nothing at all while it is off', async () => {
    const { result, type } = mount({ message: 'hello there' })
    await wait(1000)
    type('a message that holds a password', { enabled: false })
    await wait(1000)
    expect(api.fetch).not.toHaveBeenCalled()
    expect(await result.current.decide('  ')).toBeNull()
    expect(api.fetch).not.toHaveBeenCalled()
  })

  it('counts words in languages that do not put spaces between them', async () => {
    mount({ message: '来年の営業戦略を設計してください' })
    await wait(600)
    expect(asked()).toEqual(['来年の営業戦略を設計してください'])
  })

  it('reads both ends of a long paste: the request can come after it', async () => {
    mount({ message: `Notes from the call. ${'We talked about the roadmap. '.repeat(400)} Design a strategy from these notes.` })
    await wait(600)
    const [message] = asked()
    expect(message.length).toBeLessThanOrEqual(6000)
    expect(message).toMatch(/^Notes from the call\..*\[…\].*Design a strategy from these notes\.$/s)
  })

  it('keeps no copy of the text per keystroke, on or off', () => {
    for (const enabled of [true, false]) {
      const { type, client } = mount({ enabled })
      const text = 'please look into why the dashboard is slow'
      for (let i = 1; i <= text.length; i++) type(text.slice(0, i))
      expect(client.getQueryCache().getAll().length).toBe(1)
      expect(JSON.stringify(client.getQueryCache().getAll().map((query) => query.queryKey))).not.toContain('please')
    }
  })

  it('counts an attachment, by name', async () => {
    mount({ message: 'review', attachments: ['lease.pdf'] })
    await wait(600)
    expect(JSON.parse(api.fetch.mock.calls[0][1].body)).toEqual({ message: 'review', attachments: ['lease.pdf'] })
  })

  it('names the connection, whose guidance is followed, and asks again on another', async () => {
    const { type } = mount({ message: 'review the contract', llmProviderId: 'api' })
    await wait(600)
    expect(JSON.parse(api.fetch.mock.calls[0][1].body)).toEqual({ message: 'review the contract', attachments: [], llmProviderId: 'api' })
    type('review the contract', { llmProviderId: 'plan' })
    await wait(600)
    expect(api.fetch.mock.calls.map(([, init]) => JSON.parse(init.body).llmProviderId)).toEqual(['api', 'plan'])
  })

  it('has no tier when the request fails', async () => {
    api.fetch.mockResolvedValue({ ok: false })
    const { result } = mount({ message: 'build me a dashboard' })
    await wait(600)
    expect(result.current).toMatchObject({ tier: null, deciding: false })
  })
})

describe('deciding for a send', () => {
  it('uses the answer it has for the same text', async () => {
    const { result } = mount({ message: 'build me a dashboard' })
    await wait(600)
    let tier: unknown
    await act(async () => { tier = await result.current.decide(' build me a dashboard ') })
    expect(tier).toBe('strongest')
    expect(api.fetch).toHaveBeenCalledTimes(1)
  })

  it('asks again for text typed since, however short, without waiting for a pause', async () => {
    const { result, type } = mount({ message: 'build me a dashboard' })
    await wait(600)
    type('hi')
    api.fetch.mockResolvedValue(answer('fast'))
    let tier: unknown
    await act(async () => { tier = await result.current.decide('hi') })
    expect(tier).toBe('fast')
    expect(asked()).toEqual(['build me a dashboard', 'hi'])
  })

  it('waits 1.5 seconds at most', async () => {
    api.fetch.mockReturnValue(new Promise(() => {}))
    const { result } = mount({ message: 'build me a dashboard' })
    let tier: unknown = 'pending'
    act(() => { void result.current.decide('build me a dashboard').then((value) => { tier = value }) })
    expect(result.current.deciding).toBe(true)
    await wait(1400)
    expect(tier).toBe('pending')
    await wait(200)
    expect(tier).toBeUndefined()
  })
})
