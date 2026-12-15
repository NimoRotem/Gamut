// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Dialog, DialogContent } from '@renderer/components/ui/dialog'
import { agentIntegrationKeys } from '@renderer/hooks/use-agent-integrations'
import { fakeLoginWindow } from '@renderer/test/fake-login-window'
import { makeChatIntegration } from './test-factories'
const mocks = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock('@renderer/lib/api', () => ({ apiFetch: mocks.request }))
vi.mock('@renderer/lib/oauth-popup', () => import('@renderer/test/fake-login-window'))
vi.mock('@renderer/hooks/use-agents', () => ({ useAgent: () => ({ data: { name: 'Release Assistant' } }) }))
import { GitHubSetupForm, GitHubConnectionSettings } from './github-setup'
let client: QueryClient
let connected: boolean
let failAuthorization: boolean
const onClose = vi.fn()
const integration = () => ({ ...makeChatIntegration(), id: 'github-1', agentSlug: 'a', provider: 'github', settings: connected ? { botLogin: 'triage-helper-42[bot]' } : {}, hasCredentials: connected, authorizationPendingUntil: connected ? undefined : Date.now() + 900000 })
const creates = () => mocks.request.mock.calls.filter(([url, options]) => url === '/api/agent-integrations/agents/a' && options?.method === 'POST')
const checks = () => mocks.request.mock.calls.filter(([url]) => url === '/api/agent-integrations/github-1/finish-setup')
function renderForm() { return render(<QueryClientProvider client={client}><Dialog open><DialogContent><GitHubSetupForm agentSlug="a" onClose={onClose} /></DialogContent></Dialog></QueryClientProvider>) }
beforeEach(() => {
  vi.clearAllMocks(); connected = false; failAuthorization = false
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  mocks.request.mockImplementation(async (url: string) => {
    if (url.includes('/providers/github/setup?')) return Response.json({ transports: ['relay'] })
    if (url.endsWith('/authorize')) return failAuthorization ? Response.json({ error: 'Relay unavailable' }, { status: 400 }) : Response.json({ url: 'https://host.test/api/agent-integrations/providers/github/launch?state=valid' })
    return Response.json(integration())
  })
})
afterEach(() => client.clear())
// The account is chosen first; creating the app is the step after it.
const next = () => fireEvent.click(screen.getByTestId('integration-setup-next'))
it('uses the shared modal and creates nothing until the user continues', async () => {
  renderForm()
  expect(screen.getByTestId('integration-setup-wizard')).toBeInTheDocument()
  // Their own account unless they say otherwise, with no name to type for it.
  expect(screen.getByRole('radio', { name: 'Your personal account' })).toBeChecked()
  expect(screen.queryByLabelText('Organization name')).toBeNull()
  next()
  await waitFor(() => expect(screen.getByRole('button', { name: 'Connect GitHub' })).toBeEnabled())
  expect(screen.getByRole('textbox', { name: 'App name' })).toHaveValue('Release Assistant')
  expect(creates()).toHaveLength(0)
})
it('previews how to use GitHub before installation without marking setup complete', () => {
  renderForm()
  fireEvent.click(screen.getByRole('button', { name: 'Using GitHub' }))
  expect(screen.getByText('Installing the app completes setup.')).toBeVisible()
  expect(screen.getByRole('blockquote')).toHaveTextContent('@your-app-handle could you add a test for this case?')
  expect(screen.getByRole('button', { name: 'Done' })).toBeDisabled()
  expect(creates()).toHaveLength(0)
})
it('finishes setup on installation and shows a sample comment with the installed app’s handle', async () => {
  renderForm()
  fireEvent.click(screen.getByRole('radio', { name: 'An organization' }))
  // An organization needs its name before the setup can move on.
  expect(screen.getByTestId('integration-setup-next')).toBeDisabled()
  fireEvent.change(screen.getByLabelText('Organization name'), { target: { value: ' team ' } })
  next()
  await waitFor(() => expect(screen.getByRole('button', { name: 'Connect GitHub' })).toBeEnabled())
  fireEvent.change(screen.getByRole('textbox', { name: 'App name' }), { target: { value: 'Triage Bot' } })
  fireEvent.click(screen.getByRole('button', { name: 'Connect GitHub' }))
  await waitFor(() => expect(fakeLoginWindow.navigate).toHaveBeenCalledWith(expect.stringContaining('/providers/github/launch?state=')))
  expect(JSON.parse(creates()[0][1].body)).toMatchObject({ provider: 'github', name: 'Triage Bot', config: { organization: 'team' } })
  expect(onClose).not.toHaveBeenCalled()
  connected = true
  await client.invalidateQueries({ queryKey: agentIntegrationKeys.detail('github-1') })
  await waitFor(() => expect(screen.getByTestId('integration-setup-step')).toHaveAttribute('data-step', '3'))
  expect(screen.getByText('GitHub is connected.')).toBeVisible()
  expect(screen.getByText(/ask your agent in Gamut to read code or open a pull request/)).toBeVisible()
  expect(screen.getByRole('blockquote')).toHaveTextContent('@triage-helper-42 could you add a test for this case?')
  expect(fakeLoginWindow.close).toHaveBeenCalled()
  expect(onClose).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: 'Done' })).toBeEnabled()
  fireEvent.click(screen.getByRole('button', { name: 'Done' }))
  expect(onClose).toHaveBeenCalledOnce()
})
it('retries setup on the same row after a failed authorization launch', async () => {
  failAuthorization = true; renderForm()
  next()
  await waitFor(() => expect(screen.getByRole('button', { name: 'Connect GitHub' })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: 'Connect GitHub' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Relay unavailable')
  failAuthorization = false
  fireEvent.click(screen.getByRole('button', { name: 'Finish setup' }))
  await waitFor(() => expect(fakeLoginWindow.navigate).toHaveBeenCalled())
  expect(creates()).toHaveLength(1)
})
it('sends someone who skipped ahead back for the organization’s name, and forgets a name once the choice is their own account', async () => {
  renderForm()
  fireEvent.click(screen.getByRole('radio', { name: 'An organization' }))
  fireEvent.click(screen.getByRole('button', { name: 'Create the app' }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Connect GitHub' })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: 'Connect GitHub' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Enter the organization’s name first.')
  expect(screen.getByTestId('integration-setup-step')).toHaveAttribute('data-step', '1')
  expect(creates()).toHaveLength(0)
  fireEvent.change(screen.getByLabelText('Organization name'), { target: { value: 'team' } })
  fireEvent.click(screen.getByRole('radio', { name: 'Your personal account' }))
  next()
  fireEvent.click(screen.getByRole('button', { name: 'Connect GitHub' }))
  await waitFor(() => expect(creates()).toHaveLength(1))
  expect(JSON.parse(creates()[0][1].body).config).toEqual({})
})

it('shows the connected bot identity and reuses the same authorization flow for reconnect', async () => {
  render(<QueryClientProvider client={client}><GitHubConnectionSettings integration={{ ...makeChatIntegration(), id: 'github-1', agentSlug: 'a', provider: 'github', settings: { botLogin: 'release-helper[bot]', account: 'team', appUrl: 'https://github.com/apps/release-helper' } }} /></QueryClientProvider>)
  expect(screen.getByText('GitHub Account')).toBeInTheDocument()
  expect(screen.getByText('release-helper[bot] · team')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Reconnect GitHub' }))
  await waitFor(() => expect(fakeLoginWindow.navigate).toHaveBeenCalledWith(expect.stringContaining('/providers/github/launch')))
  expect(creates()).toHaveLength(0)
  expect(checks()).toHaveLength(0)
})

it('resumes a half-made setup at creating the app and authorizes the saved row', async () => {
  render(<QueryClientProvider client={client}><Dialog open><DialogContent><GitHubSetupForm agentSlug="a" onClose={onClose} integration={{ ...integration(), name: 'Triage Bot', settings: { organization: 'team' } }} /></DialogContent></Dialog></QueryClientProvider>)
  expect(screen.getByTestId('integration-setup-step')).toHaveAttribute('data-step', '2')
  expect(screen.getByRole('textbox', { name: 'App name' })).toHaveValue('Triage Bot')
  await waitFor(() => expect(screen.getByRole('button', { name: 'Finish setup' })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: 'Finish setup' }))
  await waitFor(() => expect(fakeLoginWindow.navigate).toHaveBeenCalled())
  expect(mocks.request).toHaveBeenCalledWith('/api/agent-integrations/github-1/authorize', expect.anything())
  expect(creates()).toHaveLength(0)
  expect(checks()).toHaveLength(0)
})

it('asks GitHub as soon as a setup waiting on an owner is on screen, and again on Check again, without reopening GitHub', async () => {
  const waiting = { ...integration(), authorizationPendingUntil: undefined, settings: { installRequested: true, appUrl: 'https://github.com/apps/release-helper' } }
  mocks.request.mockImplementation(async (url: string) => url.includes('/providers/github/setup?') ? Response.json({ transports: ['relay'] }) : Response.json(connected ? integration() : waiting))
  render(<QueryClientProvider client={client}><Dialog open><DialogContent><GitHubSetupForm agentSlug="a" onClose={onClose} integration={waiting} /></DialogContent></Dialog></QueryClientProvider>)
  expect(await screen.findByText('Waiting for an owner to approve it on GitHub.')).toBeVisible()
  expect(screen.getByText('You can close this. It connects on its own.')).toBeVisible()
  expect(screen.getByRole('link', { name: 'View GitHub App' })).toHaveAttribute('href', 'https://github.com/apps/release-helper')
  await waitFor(() => expect(checks()).toHaveLength(1))
  connected = true
  fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
  await waitFor(() => expect(screen.getByTestId('integration-setup-step')).toHaveAttribute('data-step', '3'))
  expect(checks()).toHaveLength(2)
  expect(fakeLoginWindow.navigate).not.toHaveBeenCalled()
})

it('offers Check again beside Reconnect on the settings card while an owner’s approval is pending, and shows a failed check until one succeeds', async () => {
  mocks.request.mockImplementationOnce(async () => Response.json({ error: 'GitHub is unavailable' }, { status: 502 }))
  render(<QueryClientProvider client={client}><GitHubConnectionSettings integration={{ ...makeChatIntegration(), id: 'github-1', agentSlug: 'a', provider: 'github', hasCredentials: false, settings: { installRequested: true } }} /></QueryClientProvider>)
  expect(await screen.findByText('Waiting for an owner to approve it on GitHub.')).toBeVisible()
  expect(screen.getByText('It connects on its own.')).toBeVisible()
  expect(await screen.findByText('GitHub is unavailable')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Reconnect GitHub' })).toBeEnabled()
  fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
  await waitFor(() => expect(checks()).toHaveLength(2))
  await waitFor(() => expect(screen.queryByText('GitHub is unavailable')).toBeNull())
})
