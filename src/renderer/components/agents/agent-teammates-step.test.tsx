// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const state = vi.hoisted(() => ({
  members: [] as Array<Record<string, unknown>>,
  candidates: [] as Array<Record<string, unknown>>,
  posts: [] as Array<{ url: string; body: unknown }>,
  failNextInvite: false,
}))

vi.mock('@renderer/context/user-context', () => ({ useUser: () => ({ user: { id: 'ada' }, isAuthMode: true }) }))
vi.mock('@renderer/hooks/use-agent-members', () => ({
  useAgentMembers: () => ({ data: state.members, isLoading: false, isError: false, refetch: vi.fn() }),
}))
vi.mock('@renderer/lib/api', () => ({
  apiFetch: vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      state.posts.push({ url, body: JSON.parse(String(init.body)) })
      if (state.failNextInvite) {
        state.failNextInvite = false
        throw new Error('Connection lost')
      }
      return new Response(JSON.stringify({ ok: true }), { status: 201 })
    }
    return new Response(JSON.stringify(state.candidates))
  }),
}))

import { AgentTeammatesStep } from './agent-teammates-step'

function renderStep() {
  const invitePendingRef: React.MutableRefObject<(() => Promise<boolean>) | null> = { current: null }
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AgentTeammatesStep header={<h2>Should we bring in any teammates?</h2>} agentSlug="scout" invitePendingRef={invitePendingRef} />
    </QueryClientProvider>,
  )
  /** What the create flow's Done does first. */
  const invitePending = async () => {
    let sent = false
    await act(async () => { sent = await invitePendingRef.current!() })
    return sent
  }
  return { invitePending }
}

async function pick(name: string) {
  await userEvent.type(screen.getByTestId('invite-search-input'), name)
  await userEvent.click(await screen.findByRole('checkbox', { name: new RegExp(name) }))
}

beforeEach(() => {
  state.posts = []
  state.failNextInvite = false
  state.members = [{ id: 'ada', name: 'Ada Admin', email: 'ada@acme.test', image: null, role: 'owner' }]
  state.candidates = [
    { kind: 'user', id: 'dan-id', name: 'Dan Ortiz', email: 'dan@acme.test', image: null, notOnGamut: false },
  ]
})
afterEach(cleanup)

describe('AgentTeammatesStep', () => {
  it('lists who has the agent under the question, with typing already in the invite field', () => {
    renderStep()
    expect(screen.getByRole('heading', { name: 'Should we bring in any teammates?' })).toBeInTheDocument()
    expect(within(screen.getByTestId('access-entry-ada')).getByText('(You)')).toBeInTheDocument()
    expect(screen.getByTestId('invite-search-input')).toHaveFocus()
  })

  it('invites a picked teammate from its own Invite button', async () => {
    renderStep()
    await pick('Dan Ortiz')
    await userEvent.click(screen.getByTestId('invite-add-button'))
    await waitFor(() => expect(state.posts).toEqual([{ url: '/api/agents/scout/access', body: { userId: 'dan-id', role: 'user' } }]))
  })

  it('has nothing to send for Done when nobody is picked', async () => {
    const { invitePending } = renderStep()
    expect(await invitePending()).toBe(true)
    expect(state.posts).toEqual([])
  })

  it('sends the teammates picked and not yet invited for Done, and says when one did not go through', async () => {
    const { invitePending } = renderStep()
    await pick('Dan Ortiz')

    state.failNextInvite = true
    expect(await invitePending()).toBe(false)
    expect(await screen.findByRole('alert')).toHaveTextContent('Dan Ortiz: Connection lost')
    // Still picked, so the next Done tries again.
    expect(screen.getByRole('button', { name: 'Remove Dan Ortiz from invite' })).toBeInTheDocument()

    expect(await invitePending()).toBe(true)
    expect(state.posts.map(post => post.body)).toEqual([{ userId: 'dan-id', role: 'user' }, { userId: 'dan-id', role: 'user' }])
    expect(screen.queryByRole('button', { name: 'Remove Dan Ortiz from invite' })).toBeNull()
  })
})
