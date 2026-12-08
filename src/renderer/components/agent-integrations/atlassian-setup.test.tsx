// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Dialog, DialogContent } from '@renderer/components/ui/dialog'
import { makeChatIntegration } from './test-factories'
const mocks = vi.hoisted(() => ({ request: vi.fn(), navigate: vi.fn() }))
vi.mock('@renderer/lib/api', () => ({ apiFetch: mocks.request }))
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => mocks.navigate }))
import { AtlassianSetup, AtlassianConnectionSettings, AtlassianDeliverySettings } from './atlassian-setup'
let client: QueryClient
const integration = { ...makeChatIntegration(), id: 'atlassian-1', provider: 'atlassian', agentSlug: 'a', settings: { site: 'acme.atlassian.net', accountId: 'agent-id', displayName: 'Agent' } }
beforeEach(() => {
  vi.clearAllMocks()
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  mocks.request.mockImplementation(async (url: string) => Response.json(url.includes('webhook-relay') ? { available: true } : integration))
})
afterEach(() => client.clear())
it('shows every locked scope and sends credentials only when the admin connects', async () => {
  const created = vi.fn(), close = vi.fn()
  render(<QueryClientProvider client={client}><Dialog open><DialogContent><AtlassianSetup agentSlug="a" onClose={close} onIntegrationCreated={created} /></DialogContent></Dialog></QueryClientProvider>)
  const expectedScopes = ['read:me', 'read:account', 'read:jira-user', 'read:jira-work', 'write:jira-work', 'read:confluence-content.all', 'write:confluence-content', 'read:page:confluence', 'read:comment:confluence', 'write:comment:confluence', 'read:jira:agent-interface', 'write:jira:agent-interface', 'search:jira:agent-interface', 'read:confluence:agent-interface', 'write:confluence:agent-interface', 'search:confluence:agent-interface', 'search:rovo:agent-interface']
  for (const scope of expectedScopes) expect(screen.getByText(scope)).toBeVisible()
  expect(screen.getByText('Directory → Service accounts → Create service account')).toBeVisible()
  expect(screen.getByText('Jira User')).toBeVisible(); expect(screen.getByText('Confluence User')).toBeVisible()
  expect(mocks.request).not.toHaveBeenCalled()
  for (let i = 0; i < 2; i++) fireEvent.click(screen.getByRole('button', { name: 'Next' }))
  for (const [label, value] of [['Site', 'acme.atlassian.net'], ['Client ID', 'client'], ['Client secret', 'secret']]) fireEvent.change(screen.getByLabelText(label), { target: { value } })
  expect(screen.getByLabelText('Client secret')).toHaveAttribute('type', 'password')
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
  await waitFor(() => expect(created).toHaveBeenCalled())
  expect(JSON.parse(mocks.request.mock.calls[0][1].body)).toMatchObject({ provider: 'atlassian', config: { site: 'acme.atlassian.net', clientId: 'client', clientSecret: 'secret' } })
  expect(created).toHaveBeenCalledWith('atlassian-1')
  expect(close).toHaveBeenCalled()
})
it('resumes a paused integration when the revoked service account reconnects', async () => {
  render(<QueryClientProvider client={client}><AtlassianConnectionSettings integration={{ ...integration, reconnectRequired: true, healthMessage: 'Atlassian refused the credential.' }} /></QueryClientProvider>)
  expect(screen.getByRole('alert')).toHaveTextContent('Atlassian refused the credential.')
  for (const [label, value] of [['Site', 'acme.atlassian.net'], ['Client ID', 'client'], ['Client secret', 'secret']]) fireEvent.change(screen.getByLabelText(label), { target: { value } })
  fireEvent.click(screen.getByRole('button', { name: 'Reconnect account' }))
  await waitFor(() => expect(mocks.request).toHaveBeenCalledWith('/api/agent-integrations/atlassian-1', expect.objectContaining({ method: 'PATCH' })))
  expect(JSON.parse(mocks.request.mock.calls[0][1].body)).toMatchObject({ settings: { credentials: { clientId: 'client', clientSecret: 'secret' } }, status: 'active' })
})
it('offers explicit webhook setup without claiming verification', async () => {
  render(<QueryClientProvider client={client}><AtlassianDeliverySettings integration={integration} /></QueryClientProvider>)
  await waitFor(() => expect(screen.getByRole('button', { name: 'Set up webhooks' })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: 'Set up webhooks' }))
  await waitFor(() => expect(mocks.request).toHaveBeenCalledWith('/api/agent-integrations/atlassian-1', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ settings: { webhooks: true } }) })))
  expect(screen.queryByText('Webhook verified')).toBeNull()
})
it('shows webhook instructions, saves the secret pasted from Jira, and labels rejected and verified deliveries', async () => {
  const row = { ...integration, settings: { ...integration.settings, webhook: { url: 'https://relay.test/hook', secretSaved: false, status: 'waiting' } } }
  const { rerender } = render(<QueryClientProvider client={client}><AtlassianDeliverySettings integration={row} /></QueryClientProvider>)
  expect(screen.getByRole('alert')).toHaveTextContent('Paste the secret from Jira to receive events')
  for (const event of ['Comment created', 'Issue created', 'Issue updated', 'Issue deleted']) expect(screen.getByText(event)).toBeVisible()
  expect(screen.getByLabelText('Webhook secret from Jira')).toHaveAttribute('type', 'password')
  fireEvent.change(screen.getByLabelText('Webhook secret from Jira'), { target: { value: ' jira-secret ' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(mocks.request).toHaveBeenCalledWith('/api/agent-integrations/atlassian-1', expect.objectContaining({ body: JSON.stringify({ settings: { webhookSecret: 'jira-secret' } }) })))
  rerender(<QueryClientProvider client={client}><AtlassianDeliverySettings integration={{ ...row, settings: { ...row.settings, webhook: { ...row.settings.webhook, secretSaved: true, status: 'rejected' } } }} /></QueryClientProvider>)
  expect(screen.getByRole('alert')).toHaveTextContent('Paste the secret from Jira again')
  rerender(<QueryClientProvider client={client}><AtlassianDeliverySettings integration={{ ...row, settings: { ...row.settings, webhook: { ...row.settings.webhook, secretSaved: true, status: 'verified' } } }} /></QueryClientProvider>)
  expect(screen.getByRole('status')).toHaveTextContent('Webhook verified')
  fireEvent.click(screen.getByRole('button', { name: 'Remove webhooks' }))
  await waitFor(() => expect(mocks.request).toHaveBeenCalledWith('/api/agent-integrations/atlassian-1', expect.objectContaining({ body: JSON.stringify({ settings: { webhooks: false } }) })))
})
