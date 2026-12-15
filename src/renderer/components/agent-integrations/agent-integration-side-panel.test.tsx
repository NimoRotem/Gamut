// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { AgentIntegrationSidePanel } from './agent-integration-side-panel'
import { makeChatIntegration } from './test-factories'

vi.mock('./integration-status-card', () => ({ IntegrationStatusCard: () => <div data-testid="status-card" /> }))
vi.mock('./integration-settings-card', () => ({ IntegrationSettingsCard: () => <div data-testid="settings-card" /> }))
vi.mock('./integration-settings-controls', () => ({ IntegrationModelEffort: () => <div data-testid="model-card" /> }))
vi.mock('./channel-setup-dialog', () => ({ ChannelSetupDialog: ({ target }: { target: { integrationId?: string } }) => <div role="dialog">steps on {target.integrationId}</div> }))

describe('AgentIntegrationSidePanel', () => {
  it('shows Status, Settings and Model for managers', () => {
    render(<AgentIntegrationSidePanel integration={makeChatIntegration()} canManage canManageAccess />)
    expect(screen.getByTestId('status-card')).toBeInTheDocument()
    expect(screen.getByTestId('settings-card')).toBeInTheDocument()
    expect(screen.getByTestId('model-card')).toBeInTheDocument()
  })
  it('hides the manager cards for viewers', () => {
    render(<AgentIntegrationSidePanel integration={makeChatIntegration()} canManage={false} canManageAccess={false} />)
    expect(screen.queryByTestId('status-card')).not.toBeInTheDocument()
    expect(screen.queryByTestId('settings-card')).not.toBeInTheDocument()
    expect(screen.queryByTestId('model-card')).not.toBeInTheDocument()
  })
  it('sends a setup left halfway to its setup steps instead of the connection cards', () => {
    const integration = makeChatIntegration({ id: 'half', provider: 'slack', hasCredentials: false,
      slack: { botTokenSaved: false, appTokenSaved: false, signingSecretSaved: false, webhook: { url: 'https://relay.test/h', status: 'pending' } } })
    const view = render(<AgentIntegrationSidePanel integration={integration} canManage canManageAccess />)
    fireEvent.click(screen.getByRole('button', { name: 'Finish setup' }))
    expect(screen.getByRole('dialog')).toHaveTextContent('steps on half')
    // Connecting removes the card; the steps stay open for their last screen.
    view.rerender(<AgentIntegrationSidePanel integration={{ ...integration, hasCredentials: true }} canManage canManageAccess />)
    expect(screen.queryByRole('button', { name: 'Finish setup' })).toBeNull()
    expect(screen.getByRole('dialog')).toHaveTextContent('steps on half')
  })
})
