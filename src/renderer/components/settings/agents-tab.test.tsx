// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const member = (id: string, role: string, invited?: true) => ({ id, name: id, email: `${id}@acme.test`, image: null, role, invited })
const avatar = { color: 'tonal-blue', shape: 'circle' }
const rosters: Record<string, unknown[]> = {
  sales: [
    member('vic', 'viewer'), member('ada', 'user'), member('pending', 'owner', true),
    member('ola', 'owner'), member('uma', 'user'), member('val', 'viewer'),
  ],
  billing: [],
  legal: [member('pending', 'owner', true)],
}

vi.mock('@renderer/hooks/use-agent-members', () => ({ useAgentMembers: (slug: string) => ({ data: rosters[slug], isError: slug === 'broken' }) }))
vi.mock('@renderer/hooks/use-agent-member-agents', () => ({ useAgentMemberAgents: () => [], useAgentShareRoster: () => ({ data: undefined }) }))
vi.mock('@renderer/components/agents/agent-share-rows', () => ({ AgentShareRows: () => null }))
vi.mock('@renderer/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@renderer/lib/env', () => ({ getApiBaseUrl: () => '' }))
vi.mock('@renderer/context/user-context', () => ({ useUser: () => ({ isAuthMode: true, isAdmin: true, canAdminAgent: () => false }) }))
vi.mock('@renderer/components/agents/agent-avatar/agent-avatar', () => ({ AgentAvatar: () => null }))
const { mockApiFetch, mockDeleteAgent, sharePopoverProps } = vi.hoisted(() => ({ mockApiFetch: vi.fn(), mockDeleteAgent: vi.fn(), sharePopoverProps: vi.fn() }))
vi.mock('@renderer/components/agents/agent-share-popover', () => ({
  AgentSharePopover: ({ trigger, ...props }: { trigger: ReactNode }) => { sharePopoverProps(props); return trigger },
}))
vi.mock('@renderer/lib/api', () => ({ apiFetch: mockApiFetch }))
vi.mock('@renderer/hooks/use-agents', () => ({
  useDeleteAgent: () => ({ mutateAsync: mockDeleteAgent }),
  useRouteAgentId: () => undefined,
}))

let slugs: string[] = []

import { AgentsTab } from './agents-tab'

beforeEach(() => {
  slugs = ['sales', 'billing', 'legal', 'loading', 'broken']
  mockApiFetch.mockReset().mockImplementation(async () => Response.json(slugs.map(slug => ({ slug, name: slug, avatar }))))
  mockDeleteAgent.mockReset()
  vi.stubGlobal('requestAnimationFrame', () => 1)
  vi.stubGlobal('cancelAnimationFrame', () => {})
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const renderTab = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <AgentsTab />
  </QueryClientProvider>,
)

describe('AgentsTab', () => {
  it("shows each live roster's joined members as Agent Home's stack", async () => {
    slugs.push('solo', 'crowd')
    rosters.solo = [member('ola', 'owner')]
    rosters.crowd = [...rosters.sales, member('zed', 'user')]
    renderTab()
    const sales = await screen.findByTestId('agent-members-sales')
    expect(sales).toHaveAccessibleName('5 members of sales')
    expect(within(sales).getAllByRole('img', { hidden: true })).toHaveLength(5)
    expect(sales).not.toHaveTextContent('members')
    expect(within(screen.getByTestId('agent-members-solo')).getAllByRole('img', { hidden: true })).toHaveLength(1)
    const crowd = screen.getByTestId('agent-members-crowd')
    expect(crowd).toHaveAccessibleName('6 members of crowd')
    expect(within(crowd).getAllByRole('img', { hidden: true })).toHaveLength(4)
    expect(within(crowd).getByTestId('agent-members-count-crowd')).toHaveTextContent(/^\+2$/)
    expect(within(screen.getByTestId('agent-members-billing')).getByText('No members')).toBeInTheDocument()
    expect(within(screen.getByTestId('agent-members-legal')).getByText('Invited, not joined yet')).toBeInTheDocument()
    expect(screen.queryByTestId('agent-members-loading')).not.toBeInTheDocument()
    expect(within(screen.getByTestId('agent-members-broken')).getByText('Could not load members')).toBeInTheDocument()
  })

  it('opens a roster whose Invite manages members only', async () => {
    renderTab()
    fireEvent.click(await screen.findByTestId('agent-members-sales'))
    expect(within(screen.getByTestId('agent-members-list-sales')).getAllByRole('listitem')).toHaveLength(5)
    expect(screen.getByTestId('agent-members-invite-sales')).toBeVisible()
    expect(sharePopoverProps).toHaveBeenCalledWith(expect.objectContaining({ agentSlug: 'sales', membersOnly: true }))
  })

  it("deletes an agent with no members from its row's menu and drops it from the list", async () => {
    mockDeleteAgent.mockImplementation(async (slug: string) => { slugs = slugs.filter(s => s !== slug) })
    renderTab()
    // Delete sits behind the row's three-dot menu, not on the row.
    const menu = await screen.findByTestId('agent-menu-billing')
    expect(menu).toHaveAccessibleName('Actions for billing')
    expect(screen.queryByTestId('agent-delete-billing')).not.toBeInTheDocument()
    fireEvent.click(menu)
    fireEvent.click(screen.getByTestId('agent-delete-billing'))
    expect(screen.getByRole('heading', { name: 'Delete billing?' })).toBeInTheDocument()

    const handle = screen.getByTestId('confirm-delete-agent-button')
    fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 0 })
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 0 })
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 400 })
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 400 })
    await act(async () => {})

    expect(mockDeleteAgent).toHaveBeenCalledWith('billing')
    await vi.waitFor(() => expect(screen.queryByTestId('agent-row-billing')).not.toBeInTheDocument())
    expect(screen.getByTestId('agent-row-sales')).toBeInTheDocument()
  })
})
