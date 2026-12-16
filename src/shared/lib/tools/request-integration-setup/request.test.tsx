// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderWithProviders as render } from '@renderer/test/test-utils'
import type { ReactNode } from 'react'
import { IntegrationSetupRequestItem } from './request'
import { IntegrationSetupDialogHost } from './setup-dialog-host'

const mockApiFetch = vi.fn()
vi.mock('@renderer/lib/api', () => ({
  apiFetch: (...args: unknown[]) => mockApiFetch(...args),
}))

let isOwner = true
vi.mock('@renderer/context/user-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('@renderer/context/user-context')>(),
  useUser: () => ({ canAdminAgent: () => isOwner, canUseAgent: () => true }),
}))

// The provider forms have tests of their own; this card only chooses and seeds one.
let integrations: unknown[] | undefined = []
vi.mock('@renderer/hooks/use-agent-integrations', async (importOriginal) => ({
  ...await importOriginal<typeof import('@renderer/hooks/use-agent-integrations')>(),
  useAgentIntegrations: () => ({ data: integrations, isLoading: !integrations }),
}))
vi.mock('@renderer/components/agent-integrations/agent-integration-setup-dialog', () => ({
  AgentIntegrationSetupDialog: ({ provider, initial }: { provider: { slug: string } | null; initial?: unknown }) =>
    provider ? <div data-testid="setup-dialog">{provider.slug} {JSON.stringify(initial)}</div> : null,
}))

const props = {
  toolUseId: 'tu-setup',
  provider: 'platform-email',
  reason: 'So customers can email support requests to me',
  prefill: { name: 'Support Desk', localPart: 'support' },
  sessionId: 's-1',
  agentSlug: 'my-agent',
  onComplete: vi.fn(),
}

const host = (card: ReactNode) => <IntegrationSetupDialogHost agentSlug="my-agent">{card}</IntegrationSetupDialogHost>
const renderCard = (card: ReactNode) => render(host(card))

describe('IntegrationSetupRequestItem', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    isOwner = true
    integrations = []
  })

  it('opens the provider setup with the agent\'s suggestions', async () => {
    renderCard(<IntegrationSetupRequestItem {...props} />)
    expect(screen.getByText('Set up Email for this agent?')).toBeInTheDocument()
    expect(screen.getByText('So customers can email support requests to me')).toBeInTheDocument()

    await userEvent.click(screen.getByTestId('integration-setup-open-btn'))

    expect(screen.getByTestId('setup-dialog')).toHaveTextContent('platform-email {"name":"Support Desk","localPart":"support"}')
    expect(props.onComplete).not.toHaveBeenCalled()
  })

  it('keeps the setup open once the request is answered and its card leaves', async () => {
    const view = renderCard(<IntegrationSetupRequestItem {...props} />)
    await userEvent.click(screen.getByTestId('integration-setup-open-btn'))

    view.rerender(host(null))

    expect(screen.queryByTestId('integration-setup-request')).not.toBeInTheDocument()
    expect(screen.getByTestId('setup-dialog')).toHaveTextContent('platform-email')
  })

  it('waits for the agent\'s integrations before opening, so an unfinished setup is resumed', () => {
    integrations = undefined
    renderCard(<IntegrationSetupRequestItem {...props} />)
    expect(screen.getByTestId('integration-setup-open-btn')).toBeDisabled()
  })

  it('offers the setup to whoever may add that provider from the agent\'s page', () => {
    isOwner = false
    const { unmount } = renderCard(<IntegrationSetupRequestItem {...props} />)
    expect(screen.queryByTestId('integration-setup-open-btn')).not.toBeInTheDocument()
    expect(screen.getByText(/Only the agent's owner can set up Email/)).toBeInTheDocument()
    expect(screen.getByTestId('integration-setup-decline-btn')).toBeEnabled()
    unmount()

    // A chat bot is any user's to add.
    renderCard(<IntegrationSetupRequestItem {...props} provider="telegram" />)
    expect(screen.getByTestId('integration-setup-open-btn')).toBeEnabled()
  })

  it('hands the setup back to the agent', async () => {
    mockApiFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ success: true }) })
    renderCard(<IntegrationSetupRequestItem {...props} />)

    await userEvent.click(screen.getByTestId('integration-setup-do-it-btn'))

    await waitFor(() => expect(props.onComplete).toHaveBeenCalledOnce())
    const [url, init] = mockApiFetch.mock.calls[0]
    expect(url).toBe('/api/agents/my-agent/sessions/s-1/decline-integration-setup')
    expect(JSON.parse(init.body).declineReason).toMatch(/^The user wants you to set up Email yourself/)
    expect(screen.getByText('Agent setting it up...')).toBeInTheDocument()
  })

  it('declines through the session route', async () => {
    mockApiFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ success: true }) })
    renderCard(<IntegrationSetupRequestItem {...props} />)

    await userEvent.click(screen.getByTestId('integration-setup-decline-btn'))

    await waitFor(() => expect(props.onComplete).toHaveBeenCalledOnce())
    const [url, init] = mockApiFetch.mock.calls[0]
    expect(url).toBe('/api/agents/my-agent/sessions/s-1/decline-integration-setup')
    expect(JSON.parse(init.body)).toEqual({ toolUseId: 'tu-setup' })
  })
})
