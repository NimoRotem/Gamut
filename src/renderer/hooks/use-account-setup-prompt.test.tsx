// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { apiFetchMock } = vi.hoisted(() => ({ apiFetchMock: vi.fn() }))
vi.mock('@renderer/lib/api', () => ({ apiFetch: apiFetchMock, apiJson: vi.fn() }))
vi.mock('@renderer/components/settings/scope-policy-editor', () => ({
  ScopePolicyEditor: ({ accountId, onOpenChange, onSaved }: { accountId: string; onOpenChange: (open: boolean) => void; onSaved?: () => void }) => (
    <>
      <button onClick={() => onOpenChange(false)}>Cancel {accountId}</button>
      <button onClick={() => { onSaved?.(); onOpenChange(false) }}>Save {accountId}</button>
    </>
  ),
}))

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useAccountSetupPrompt } from './use-account-setup-prompt'

const accounts = [
  { id: 'a1', toolkitSlug: 'github', displayName: 'Work' },
  { id: 'a2', toolkitSlug: 'github', displayName: 'Personal' },
  { id: 'a3', toolkitSlug: 'github', displayName: 'Side' },
]
let rules: Record<string, Array<{ scope: string }> | 'error'>
let asked: string[]

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })

async function renderPrompt(options?: Parameters<typeof useAccountSetupPrompt>[0]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  let prompt!: ReturnType<typeof useAccountSetupPrompt>
  function Host() {
    prompt = useAccountSetupPrompt(options)
    return <>{prompt.dialog}</>
  }
  render(<QueryClientProvider client={client}><Host /></QueryClientProvider>)
  await waitFor(() => {
    expect(client.getQueryData(['connected-accounts'])).toBeDefined()
    expect(client.getQueryData(['user-settings'])).toBeDefined()
  })
  return () => prompt
}

beforeEach(() => {
  rules = { a1: [], a2: [], a3: [] }
  asked = []
  apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/api/connected-accounts') return json({ accounts })
    if (url === '/api/user-settings') {
      if (init?.method === 'PUT') asked = JSON.parse(String(init.body)).accountSetupAsked
      return json({ accountSetupAsked: asked })
    }
    const found = rules[url.split('/').pop()!]
    return found === 'error' ? new Response('{}', { status: 500 }) : json({ policies: found })
  })
})

afterEach(() => {
  cleanup()
  apiFetchMock.mockReset()
})

describe('useAccountSetupPrompt', () => {
  it('holds the hand-off until the dialog is answered, then never asks about that account again', async () => {
    const prompt = await renderPrompt()
    let handedOff = false
    act(() => { void prompt().askOnce(['a1']).then(() => { handedOff = true }) })

    const cancel = await screen.findByText('Cancel a1')
    expect(handedOff).toBe(false)
    fireEvent.click(cancel)
    await waitFor(() => expect(handedOff).toBe(true))
    await waitFor(() => expect(asked).toEqual(['a1']))

    await act(() => prompt().askOnce(['a1']))
    expect(screen.queryByText(/Cancel/)).toBeNull()
  })

  it('skips a failed lookup and a chosen setup, but still asks about an account with only a remembered action', async () => {
    rules = { a1: 'error', a2: [{ scope: '*read' }], a3: [{ scope: 'repo' }] }
    const prompt = await renderPrompt()

    act(() => { void prompt().askOnce(['a1', 'a2', 'a3']) })
    await screen.findByText('Cancel a3')
    expect(screen.queryByText('Cancel a1')).toBeNull()
    expect(screen.queryByText('Cancel a2')).toBeNull()
  })

  it('tells its host when the dialog saves', async () => {
    const onSaved = vi.fn()
    const prompt = await renderPrompt({ onSaved })
    act(() => { void prompt().askOnce(['a1']) })

    fireEvent.click(await screen.findByText('Save a1'))
    expect(onSaved).toHaveBeenCalledTimes(1)
  })

  it('asks about one account at a time when hand-offs overlap', async () => {
    const prompt = await renderPrompt()
    let settled = 0
    act(() => {
      for (const ids of [['a1'], ['a1'], ['a2']]) void prompt().askOnce(ids).then(() => { settled++ })
    })

    fireEvent.click(await screen.findByText('Cancel a1'))
    fireEvent.click(await screen.findByText('Cancel a2'))
    await waitFor(() => expect(settled).toBe(3))
    expect(screen.queryByText(/Cancel/)).toBeNull()
  })
})
