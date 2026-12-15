// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { TooltipProvider } from '@renderer/components/ui/tooltip'

const state = vi.hoisted(() => ({ steps: [{ provider: 'github' }] as { provider: string }[] }))
vi.mock('@renderer/hooks/use-finished-setup', () => ({
  useFinishedSetup: () => ({ data: { steps: state.steps }, refetch: vi.fn(async () => {}) }),
  useSetChannelDeferred: () => ({ mutate: vi.fn(), isPending: false }),
}))
vi.mock('@renderer/hooks/use-agent-integrations', () => ({
  useAgentIntegrations: () => ({ data: [] }),
  useAvailableAgentIntegrationProviders: () => ({ data: [{ provider: 'github' }] }),
}))
vi.mock('@renderer/components/agent-integrations/channel-setup-dialog', () => ({
  ChannelSetupDialog: ({ target }: { target: { provider: { slug: string } } }) => <div role="dialog">{target.provider.slug} setup</div>,
  channelSetupTarget: (provider: unknown) => ({ provider }),
}))
import { HomeFinishSetup } from './home-finish-setup'
const home = () => <TooltipProvider><HomeFinishSetup agentSlug="a" isOwner /></TooltipProvider>

it('keeps the setup open on its last step after the finished setup drops off the reminder', () => {
  const { rerender } = render(home())
  fireEvent.click(screen.getByRole('button', { name: /Finish setup/ }))
  expect(screen.getByRole('dialog')).toHaveTextContent('github setup')
  state.steps = []
  rerender(home())
  expect(screen.queryByText('Finish setting up this agent')).toBeNull()
  expect(screen.getByRole('dialog')).toHaveTextContent('github setup')
})
