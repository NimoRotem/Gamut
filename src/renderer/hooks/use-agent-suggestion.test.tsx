// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useAgentSuggestion } from './use-agent-suggestion'

// What to ask, and when, is covered through the todo dialog's hook (use-todos.test.tsx). This is `pending`.
const api = vi.hoisted(() => ({ fetch: vi.fn() }))
vi.mock('@renderer/lib/api', () => ({ apiFetch: api.fetch }))

const wait = async (ms: number) => {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  await act(async () => { await vi.advanceTimersByTimeAsync(1) })
}
function mount(message: string) {
  const client = new QueryClient()
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  return renderHook((props: { message: string }) => useAgentSuggestion('/api/agent-suggestion', props, true), { initialProps: { message }, wrapper })
}

beforeEach(() => {
  vi.useFakeTimers()
  api.fetch.mockReset().mockResolvedValue({ ok: true, json: async () => ({ suggestion: { agentSlug: 'finance' } }) })
})
afterEach(() => vi.useRealTimers())

it('is pending from the first key to the answer, and again once more is typed', async () => {
  const { result, rerender } = mount('reconcile the invoices')
  expect(result.current.pending).toBe(false)
  rerender({ message: 'reconcile the March invoices' })
  expect(result.current).toEqual({ agentSlug: null, deciding: false, pending: true })
  await wait(600)
  expect(result.current).toEqual({ agentSlug: 'finance', deciding: false, pending: false })
  rerender({ message: 'reconcile the March invoices today' })
  expect(result.current).toEqual({ agentSlug: null, deciding: false, pending: true })
})

it('is not left pending by a failure', async () => {
  api.fetch.mockResolvedValue({ ok: false })
  const { result } = mount('reconcile the March invoices')
  await wait(600)
  expect(result.current).toEqual({ agentSlug: null, deciding: false, pending: false })
})
