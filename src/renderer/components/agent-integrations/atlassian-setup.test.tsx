// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Dialog, DialogContent } from '@renderer/components/ui/dialog'
import { makeChatIntegration } from './test-factories'
const mocks = vi.hoisted(() => ({ request: vi.fn(), navigate: vi.fn() }))
vi.mock('@renderer/lib/api', () => ({ apiFetch: mocks.request }))
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => mocks.navigate }))
import { AtlassianSetup, AtlassianConnectionSettings, AtlassianDeliverySettings, AtlassianPeopleSettings } from './atlassian-setup'
let client: QueryClient
const integration = { ...makeChatIntegration(), id: 'atlassian-1', provider: 'atlassian', agentSlug: 'a', settings: { site: 'acme.atlassian.net', accountId: 'agent-id', displayName: 'Agent' } }
const withWebhook = { ...integration, settings: { ...integration.settings, webhook: { url: 'https://relay.test/hook', secretSaved: false, status: 'waiting' } } }
const patches = () => mocks.request.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([, init]) => JSON.parse(init.body))
async function connectThroughWizard(relay = true, close = vi.fn(), created = vi.fn()) {
  render(<QueryClientProvider client={client}><Dialog open><DialogContent><AtlassianSetup agentSlug="a" onClose={close} onIntegrationCreated={created} /></DialogContent></Dialog></QueryClientProvider>)
  for (let i = 0; i < 2; i++) fireEvent.click(screen.getByRole('button', { name: 'Next' }))
  for (const [label, value] of [['Site', 'acme.atlassian.net'], ['Client ID', 'client'], ['Client secret', 'secret']]) fireEvent.change(screen.getByLabelText(label), { target: { value } })
  if (relay) await screen.findAllByText('Send Jira events')
  else await waitFor(() => expect(client.getQueryData(['webhook-relay'])).toEqual({ available: false }))
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
  return { close, created }
}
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
  expect(mocks.request.mock.calls.filter(([url]) => !String(url).includes('webhook-relay'))).toEqual([])
  for (let i = 0; i < 2; i++) fireEvent.click(screen.getByRole('button', { name: 'Next' }))
  for (const [label, value] of [['Site', 'acme.atlassian.net'], ['Client ID', 'client'], ['Client secret', 'secret']]) fireEvent.change(screen.getByLabelText(label), { target: { value } })
  expect(screen.getByLabelText('Client secret')).toHaveAttribute('type', 'password')
  await screen.findAllByText('Send Jira events')
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
  await waitFor(() => expect(patches()).toEqual([{ settings: { webhooks: true } }]))
  expect(JSON.parse(mocks.request.mock.calls.find(([, init]) => init?.method === 'POST')![1].body)).toMatchObject({ provider: 'atlassian', config: { site: 'acme.atlassian.net', clientId: 'client', clientSecret: 'secret' } })
  expect(close).not.toHaveBeenCalled()
})
it('offers the Jira webhook as the step after Connect, and saves its secret before finishing', async () => {
  mocks.request.mockImplementation(async (url: string) => Response.json(url.includes('webhook-relay') ? { available: true } : withWebhook))
  const { close, created } = await connectThroughWizard()
  expect(await screen.findByText('https://relay.test/hook')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  fireEvent.change(screen.getByLabelText('Webhook secret from Jira'), { target: { value: ' jira-secret ' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(created).toHaveBeenCalledWith('atlassian-1'))
  expect(patches()).toEqual([{ settings: { webhooks: true } }, { settings: { webhookSecret: 'jira-secret' } }])
  expect(close).toHaveBeenCalled()
})
it('lets the admin skip the webhook and keep tools only, and skips the step without a relay', async () => {
  mocks.request.mockImplementation(async (url: string) => Response.json(url.includes('webhook-relay') ? { available: true } : withWebhook))
  const skipped = await connectThroughWizard()
  fireEvent.click(await screen.findByRole('button', { name: 'Set up later (tools only)' }))
  await waitFor(() => expect(skipped.created).toHaveBeenCalledWith('atlassian-1'))
  expect(patches()).toEqual([{ settings: { webhooks: true } }, { settings: { webhooks: false } }])
  cleanup(); client.clear(); vi.clearAllMocks()
  mocks.request.mockImplementation(async (url: string) => Response.json(url.includes('webhook-relay') ? { available: false } : integration))
  const direct = await connectThroughWizard(false)
  await waitFor(() => expect(direct.created).toHaveBeenCalledWith('atlassian-1'))
  expect(patches()).toEqual([])
})
it('lets the admin retry turning webhooks on when that fails after Connect', async () => {
  let enabled = false, failed = false
  mocks.request.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.includes('webhook-relay')) return Response.json({ available: true })
    if (init?.method === 'PATCH') {
      if (!failed) { failed = true; return Response.json({ error: 'Relay unreachable' }, { status: 502 }) }
      enabled = true
    }
    return Response.json(enabled ? withWebhook : integration)
  })
  await connectThroughWizard()
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
  expect(await screen.findByText('https://relay.test/hook')).toBeVisible()
  expect(patches()).toEqual([{ settings: { webhooks: true } }, { settings: { webhooks: true } }])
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
it('lists people waiting to start the agent for the owner to approve, and turns approval off', async () => {
  const at = '2026-12-15T10:00:00.000Z'
  const entry = (id: string, status: string, name: string) => ({ id, integrationId: 'atlassian-1', externalChatId: `${id}-account`, status, title: name, firstUserName: name, firstMessagePreview: '@Agent help', requestedAt: at })
  mocks.request.mockImplementation(async (url: string) => Response.json(url.endsWith('/access') ? [entry('waiting', 'pending', 'Stranger'), entry('first', 'allowed', 'Owner')] : { ok: true }))
  const people = { ...integration, settings: { ...integration.settings, requireApproval: true } }
  const view = (canManageAccess: boolean) => <QueryClientProvider client={client}><AtlassianPeopleSettings integration={people} canManageAccess={canManageAccess} /></QueryClientProvider>
  const { rerender } = render(view(false))
  expect(screen.queryByText('People')).toBeNull()
  rerender(view(true))
  expect(await screen.findByText('Waiting for approval')).toBeVisible()
  expect(screen.getByText('@Agent help')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Block' })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
  await waitFor(() => expect(mocks.request).toHaveBeenCalledWith('/api/agent-integrations/atlassian-1/access/waiting/approve', expect.objectContaining({ method: 'POST' })))
  fireEvent.click(screen.getByRole('switch'))
  await waitFor(() => expect(patches()).toEqual([{ requireApproval: false }]))
})
