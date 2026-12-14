// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { PublicAgentIntegration } from '@shared/lib/agent-integrations/public'
import { ChannelSetupDialog, channelSetupTarget } from './channel-setup-dialog'
import type { SetUpLater } from './integration-setup-wizard'
import type { IntegrationSetupProvider } from './setup-types'

vi.mock('./agent-integration-setup-dialog', () => ({
  AgentIntegrationSetupDialog: ({ provider, integration, allowDefer, startOver }: {
    provider: IntegrationSetupProvider; integration?: PublicAgentIntegration; allowDefer?: boolean; startOver?: SetUpLater
  }) => <div>
    <p>{integration ? `${provider.label} steps on ${integration.id}` : `new ${provider.label} setup`}</p>
    {allowDefer && <p>later offered</p>}
    {startOver && <button onClick={startOver.onClick}>Start over</button>}
  </div>,
}))
const remove = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('@renderer/hooks/use-agent-integrations', async original => ({ ...await original(), useDeleteAgentIntegration: () => ({ mutateAsync: remove, isPending: false }) }))

afterEach(cleanup)

const provider: IntegrationSetupProvider = { slug: 'slack', label: 'Slack', description: '', Setup: () => null }
const pending = { id: 'pending-slack', provider: 'slack', hasCredentials: false } as PublicAgentIntegration

it('reopens the setup steps on the unfinished installation, offering later unless another installation completes the channel', () => {
  const target = { provider, integrationId: pending.id }
  const view = render(<ChannelSetupDialog agentSlug="a" target={target} integrations={[pending]} onClose={vi.fn()} />)
  expect(screen.getByText('Slack steps on pending-slack')).toBeInTheDocument()
  expect(screen.getByText('later offered')).toBeInTheDocument()
  const connected = { ...pending, id: 'connected-slack', hasCredentials: true }
  view.rerender(<ChannelSetupDialog agentSlug="a" target={target} integrations={[pending, connected]} onClose={vi.fn()} />)
  expect(screen.queryByText('later offered')).toBeNull()
})

it('starts over: drops the unfinished installation and opens a new setup', async () => {
  const onClose = vi.fn()
  render(<ChannelSetupDialog agentSlug="a" target={{ provider, integrationId: pending.id }} integrations={[pending]} onClose={onClose} />)
  fireEvent.click(screen.getByRole('button', { name: 'Start over' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Start over' }))
  expect(await screen.findByText('new Slack setup')).toBeInTheDocument()
  expect(remove).toHaveBeenCalledWith({ id: pending.id, agentSlug: undefined })
  expect(onClose).not.toHaveBeenCalled()
})

it('leaves a once-connected installation to its reconnect card and starts a new setup instead', () => {
  const lost = { ...pending, id: 'lost-slack', connectedBefore: true }
  expect(channelSetupTarget(provider, [lost])).toEqual({ provider, integrationId: undefined })
  expect(channelSetupTarget(provider, [lost, pending])).toEqual({ provider, integrationId: pending.id })
})

it('offers no Start over where the page shows the installation itself', () => {
  render(<ChannelSetupDialog agentSlug="a" target={{ provider, integrationId: pending.id }} integrations={[pending]} onClose={vi.fn()} canStartOver={false} />)
  expect(screen.getByText('Slack steps on pending-slack')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Start over' })).toBeNull()
})
