// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { apiFetch } from '@renderer/lib/api'
import { CapabilityReviewRequestItem } from './request'

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
}))

vi.mock('@renderer/lib/api', () => ({
  apiFetch: vi.fn(),
}))

let isOwner = true
vi.mock('@renderer/context/user-context', () => ({
  useUser: () => ({ canAdminAgent: () => isOwner }),
}))

vi.mock('@renderer/components/ui/popover', () => ({
  Popover: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  PopoverTrigger: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}))

function renderCard(onComplete = vi.fn()) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CapabilityReviewRequestItem
        toolUseId="wf-1"
        capability="workflows"
        toolName="Workflow"
        input={{ name: 'audit', script: 'export const meta = {}' }}
        sessionId="s1"
        agentSlug="helper"
        onComplete={onComplete}
      />
    </QueryClientProvider>,
  )
  return onComplete
}

const ok = () => new Response(JSON.stringify({ success: true }), { status: 200 })

beforeEach(() => {
  isOwner = true
  vi.mocked(apiFetch).mockReset()
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('CapabilityReviewRequestItem', () => {
  it('saves an agent-wide allow, then approves this launch for the session', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok())
    const onComplete = renderCard()

    fireEvent.click(screen.getByTestId('capability-review-always-allow-agent'))

    await waitFor(() => expect(onComplete).toHaveBeenCalled())
    expect(vi.mocked(apiFetch).mock.calls).toEqual([
      ['/api/agents/helper/capabilities', expect.objectContaining({ method: 'PUT', body: JSON.stringify({ workflows: 'allow' }) })],
      ['/api/agents/helper/sessions/s1/capability-review', expect.objectContaining({ body: JSON.stringify({ toolUseId: 'wf-1', capability: 'workflows', scope: 'session', alwaysForAgent: true }) })],
    ])
  })

  it('leaves the launch pending when the agent policy cannot be saved', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }))
    const onComplete = renderCard()

    fireEvent.click(screen.getByTestId('capability-review-always-allow-agent'))

    // Back to pending: the buttons work again and nothing was approved.
    await waitFor(() => expect(screen.getByTestId('capability-review-always-allow-agent')).toBeEnabled())
    expect(screen.getByTestId('capability-review-request')).toBeInTheDocument()
    expect(apiFetch).toHaveBeenCalledTimes(1)
    expect(onComplete).not.toHaveBeenCalled()
  })

  it('still offers the session grant from the menu', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(ok())
    const onComplete = renderCard()

    fireEvent.click(screen.getByTestId('capability-review-allow-session'))

    await waitFor(() => expect(onComplete).toHaveBeenCalled())
    expect(vi.mocked(apiFetch).mock.calls[0][1]).toMatchObject({ body: JSON.stringify({ toolUseId: 'wf-1', capability: 'workflows', scope: 'session' }) })
  })

  it('offers only the session grant to someone who cannot change the agent', () => {
    isOwner = false
    renderCard()

    expect(screen.queryByTestId('capability-review-always-allow-agent')).not.toBeInTheDocument()
    expect(screen.getByText('Allow for this session')).toBeInTheDocument()
  })
})
