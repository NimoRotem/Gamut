// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Dialog, DialogContent } from '@renderer/components/ui/dialog'
import type { PublicLinearIntegration } from '@shared/lib/task-manager-integrations/linear/public'
import { makeChatIntegration } from './test-factories'
import { agentIntegrationKeys } from '@renderer/hooks/use-agent-integrations'
import { fakeLoginWindow } from '@renderer/test/fake-login-window'
const mocks = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock('@renderer/lib/api', () => ({ apiFetch: mocks.request }))
vi.mock('@renderer/lib/oauth-popup', () => import('@renderer/test/fake-login-window'))
vi.mock('@renderer/hooks/use-agents', () => ({ useAgent: () => ({ data: { name: 'Release Assistant' } }) }))
import { LinearConnectionSettings, LinearIntegrationSettings, LinearSetupForm } from './linear-setup'
function integration(state: 'pending' | 'reconnect_needed' | 'connected' | 'setup_required'): PublicLinearIntegration {
  return { ...makeChatIntegration(), id: 'int-1', agentSlug: 'a', provider: 'linear', settings: { runOnStatusChange: false }, hasCredentials: state === 'connected',
    authorizationPendingUntil: state === 'pending' ? Date.now() + 900_000 : undefined,
    linear: {
      id: 'int-1', agentSlug: 'a', provider: 'linear', outbound: { available: false, message: null }, name: 'Helper', status: 'disconnected', errorMessage: null,
      identity: null, authorized: state === 'connected', authorizationState: state,
      authorizationMessage: state === 'reconnect_needed' ? 'Authorization expired. Start again to connect Linear.' : null,
      canReconnect: state !== 'setup_required', runOnStatusChange: false, webhook: null,
      setup: { creationUrl: 'https://linear.app/settings/api/applications/new', redirectUri: 'https://gamut.example/callback' },
    } }
}
function relayIntegration(state: 'pending' | 'reconnect_needed' | 'connected' | 'setup_required', secretSaved = false): PublicLinearIntegration {
  const base = integration(state)
  return { ...base, linear: { ...base.linear,
    webhook: { url: 'https://relay.test/v1/hooks/whep_1', resourceTypes: ['AppUserNotification', 'Comment', 'Issue'], secretSaved, secretRejected: false },
    setup: { ...base.linear.setup, creationUrl: 'https://linear.app/settings/api/applications/new?webhook.enabled=true' } } }
}
let client: QueryClient
let current: PublicLinearIntegration
let relayAvailable: boolean
let transports: string[]
let runningTransport: 'direct' | 'relay' | null
let rejectAuthorization: boolean
let authorizationCount: number
const onClose = vi.fn()
const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
function setupForm() { return render(<Dialog open><DialogContent><LinearSetupForm agentSlug="a" onClose={onClose} /></DialogContent></Dialog>, { wrapper }) }
function fillCredentials() {
  fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: 'client-id' } })
  fireEvent.change(screen.getByLabelText('Client secret'), { target: { value: 'client-secret' } })
}
const creates = () => mocks.request.mock.calls.filter(([url, options]) => url === '/api/agent-integrations/agents/a' && options?.method === 'POST')
beforeEach(() => {
  vi.clearAllMocks()
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  current = integration('setup_required'); rejectAuthorization = false; authorizationCount = 0
  relayAvailable = false; transports = ['direct', 'relay']; runningTransport = null
  mocks.request.mockImplementation(async (url: string, options?: { body?: string }) => {
    if (url.endsWith('/status')) return Response.json({ status: 'active', connected: runningTransport !== null, transport: runningTransport, provider: 'linear' })
    if (url === '/api/webhook-relay') return Response.json({ available: relayAvailable, unavailableReason: relayAvailable ? null : 'platform_disconnected', transport: 'idle', lastClaimAt: null })
    if (url.includes('/providers/linear/setup?')) return Response.json({ ...integration('setup_required').linear.setup, transports })
    if (url === '/api/agent-integrations/agents/a') {
      if (JSON.parse(options?.body ?? '{}').config?.webhooks === true) current = relayIntegration('setup_required')
      return Response.json(current)
    }
    if (url.endsWith('/authorize')) {
      authorizationCount++
      if (rejectAuthorization) return Response.json({ error: 'Authorization unavailable' }, { status: 500 })
      current = integration('pending')
      return Response.json({ url: `https://linear.app/oauth/authorize?state=attempt-${authorizationCount}` })
    }
    return Response.json(current)
  })
})

// A setup is one step per screen: creating the app, then pasting its keys. The rail goes to a step without
// doing what the step before it does (its button opens Linear).
const toKeys = () => fireEvent.click(screen.getByRole('button', { name: 'Paste the keys' }))
const toSecret = () => fireEvent.click(screen.getByRole('button', { name: 'Add the signing secret' }))
const createButton = () => screen.getByRole('button', { name: 'Create app in Linear' })
/** The setup has loaded once its one button can be pressed. */
const loaded = () => waitFor(() => expect(createButton()).toBeEnabled())

describe('Linear shared setup modal', () => {
  it('loads setup links without creating an account when opened or dismissed', async () => {
    const view = setupForm()
    await loaded()
    expect(screen.getByTestId('integration-setup-wizard')).toBeInTheDocument()
    expect(screen.getByLabelText('App name')).toHaveValue('Release Assistant')
    // One thing to do: the button in the footer. Nothing to open again until it has been opened.
    expect(screen.queryByRole('link', { name: 'Create app in Linear' })).toBeNull()
    toKeys()
    expect(screen.getByRole('button', { name: /^Connect$/ })).toBeDisabled()
    view.unmount()
    expect(creates()).toHaveLength(0)
    expect(fakeLoginWindow.prepare).not.toHaveBeenCalled()
  })
  it('keeps setup open through authorization and finishes only after the callback is observed', async () => {
    setupForm()
    await loaded()
    toKeys()
    fillCredentials()
    fireEvent.click(screen.getByRole('button', { name: /^Connect$/ }))
    expect(fakeLoginWindow.prepare).toHaveBeenCalledOnce()
    await waitFor(() => expect(fakeLoginWindow.navigate).toHaveBeenCalledWith(expect.stringContaining('state=attempt-1')))
    expect(creates()).toHaveLength(1)
    expect(screen.getByRole('status')).toHaveTextContent('Approve access in Linear')
    expect(screen.getByLabelText('Client secret')).toHaveValue('')
    expect(onClose).not.toHaveBeenCalled()
    current = integration('connected')
    await client.invalidateQueries({ queryKey: agentIntegrationKeys.detail('int-1') })
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(fakeLoginWindow.close).toHaveBeenCalled()
  })
  it('retries failed authorization on the same installation', async () => {
    rejectAuthorization = true
    setupForm()
    await loaded()
    toKeys()
    fillCredentials()
    fireEvent.click(screen.getByRole('button', { name: /^Connect$/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Authorization unavailable')
    rejectAuthorization = false
    fireEvent.click(screen.getByRole('button', { name: /^Connect$/ }))
    await waitFor(() => expect(fakeLoginWindow.navigate).toHaveBeenCalled())
    expect(creates()).toHaveLength(1)
    expect(authorizationCount).toBe(2)
  })
  it('keeps cancellation in the modal and retries with saved credentials', async () => {
    setupForm()
    await loaded()
    toKeys()
    fillCredentials()
    fireEvent.click(screen.getByRole('button', { name: /^Connect$/ }))
    await waitFor(() => expect(fakeLoginWindow.navigate).toHaveBeenCalled())
    current = integration('reconnect_needed')
    await client.invalidateQueries({ queryKey: agentIntegrationKeys.detail('int-1') })
    expect(await screen.findByRole('alert')).toHaveTextContent('Authorization expired')
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.queryByRole('link', { name: 'Open Linear again' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^Connect$/ }))
    await waitFor(() => expect(authorizationCount).toBe(2))
    const calls = mocks.request.mock.calls.filter(([url]) => url.endsWith('/authorize'))
    expect(JSON.parse(calls[1][1].body)).toEqual({})
    expect(creates()).toHaveLength(1)
  })
})

describe('Linear authorization recovery', () => {
  it('retries with saved credentials, replaces the link, and drops expired links', async () => {
    const view = render(<LinearConnectionSettings integration={integration('reconnect_needed')} />, { wrapper })
    expect(screen.getByRole('alert')).toHaveTextContent('Authorization expired')
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect account' }))
    await waitFor(() => expect(authorizationCount).toBe(1))
    expect(JSON.parse(mocks.request.mock.calls.find(([url]) => url.endsWith('/authorize'))![1].body)).toEqual({})
    view.rerender(<LinearConnectionSettings integration={integration('pending')} />)
    expect(await screen.findByRole('link', { name: 'Authorize in Linear' })).toHaveAttribute('href', expect.stringContaining('state=attempt-1'))
    fireEvent.click(screen.getByRole('button', { name: 'Start again' }))
    await waitFor(() => expect(screen.getByRole('link', { name: 'Authorize in Linear' })).toHaveAttribute('href', expect.stringContaining('state=attempt-2')))
    view.rerender(<LinearConnectionSettings integration={integration('reconnect_needed')} />)
    expect(screen.queryByRole('link', { name: 'Authorize in Linear' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Reconnect account' })).toBeEnabled()
  })
  it('allows credential correction after a failed attempt', async () => {
    render(<LinearConnectionSettings integration={integration('reconnect_needed')} />, { wrapper })
    fireEvent.click(screen.getByRole('button', { name: 'Edit app credentials' }))
    fillCredentials()
    fireEvent.click(screen.getByRole('button', { name: 'Continue to authorization' }))
    await waitFor(() => expect(authorizationCount).toBe(1))
    expect(JSON.parse(mocks.request.mock.calls.find(([url]) => url.endsWith('/authorize'))![1].body)).toEqual({ clientId: 'client-id', clientSecret: 'client-secret' })
  })
  it('can restart pending authorization after reloading the page', async () => {
    render(<LinearConnectionSettings integration={integration('pending')} />, { wrapper })
    expect(screen.queryByRole('link', { name: 'Authorize in Linear' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Start again' }))
    expect(await screen.findByRole('link', { name: 'Authorize in Linear' })).toHaveAttribute('href', expect.stringContaining('state=attempt-1'))
  })
})

describe('Linear over the webhook relay', () => {
  it('sets up webhooks by default, and one click creates the webhook URL and opens Linear with it', async () => {
    relayAvailable = true
    setupForm()
    await loaded()
    expect(screen.getByRole('switch', { name: /Use webhooks/ })).toBeChecked()

    fireEvent.click(createButton())
    // The tab opens inside the click, then goes to the form once the URL exists.
    expect(fakeLoginWindow.prepare).toHaveBeenCalledOnce()
    await waitFor(() => expect(fakeLoginWindow.navigate).toHaveBeenCalledWith(expect.stringContaining('webhook.enabled=true')))
    expect(JSON.parse(creates()[0][1].body)).toMatchObject({ config: { webhooks: true } })
    // On to the keys while Linear opens, as in Slack's setup.
    await waitFor(() => expect(screen.getByTestId('integration-setup-step')).toHaveAttribute('data-step', '2'))
    // Back on the first step the choice is fixed, now the account exists, and the link is there for opening Linear again.
    fireEvent.click(screen.getByRole('button', { name: 'Create the app' }))
    expect(screen.getByRole('switch', { name: /Use webhooks/ })).toBeDisabled()
    expect(await screen.findByRole('link', { name: 'Create app in Linear' })).toHaveAttribute('href', expect.stringContaining('webhook.enabled=true'))
    expect(screen.getByTestId('integration-setup-next')).toHaveTextContent('Next')

    toKeys()
    fillCredentials()
    // The signing secret is a step of its own, and Connect waits on it.
    expect(screen.queryByRole('button', { name: /^Connect$/ })).toBeNull()
    fireEvent.click(screen.getByTestId('integration-setup-next'))
    // Optional, though strongly recommended.
    expect(screen.getByRole('button', { name: /^Connect$/ })).toBeEnabled()
    fireEvent.change(screen.getByLabelText('Webhook signing secret'), { target: { value: 'lin_wh_secret' } })
    fireEvent.click(screen.getByRole('button', { name: /^Connect$/ }))

    await waitFor(() => expect(authorizationCount).toBe(1))
    const authorize = mocks.request.mock.calls.find(([url]) => url.endsWith('/authorize'))!
    expect(JSON.parse(authorize[1].body)).toEqual({ clientId: 'client-id', clientSecret: 'client-secret', webhookSecret: 'lin_wh_secret' })
    expect(creates()).toHaveLength(1)
  })

  it('can create a webhook app after opening a direct app, including when the relay appears later', async () => {
    setupForm()
    await loaded()
    fireEvent.click(createButton())
    await screen.findByRole('textbox', { name: 'Client ID' })
    fillCredentials()
    relayAvailable = true
    await client.invalidateQueries({ queryKey: ['webhook-relay'] })
    fireEvent.click(screen.getByRole('button', { name: 'Create the app' }))
    const switchTransport = await screen.findByRole('switch', { name: /Use webhooks/ })
    expect(switchTransport).not.toBeChecked()
    fireEvent.click(switchTransport)
    fireEvent.click(createButton())
    await waitFor(() => expect(fakeLoginWindow.navigate).toHaveBeenCalledWith(expect.stringContaining('webhook.enabled=true')))
    expect(JSON.parse(creates()[0][1].body)).toMatchObject({ config: { webhooks: true } })
    expect(screen.getByLabelText('Client ID')).toHaveValue('')
    fillCredentials()
    toSecret()
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await waitFor(() => expect(authorizationCount).toBe(1))
    expect(creates()).toHaveLength(1)
  })

  it('sends someone who skipped ahead back to what Connect still needs', async () => {
    relayAvailable = true
    setupForm()
    await loaded()
    toSecret()
    fireEvent.click(screen.getByRole('button', { name: /^Connect$/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Create the app in Linear first.')
    expect(screen.getByTestId('integration-setup-step')).toHaveAttribute('data-step', '1')
    fireEvent.click(createButton())
    await waitFor(() => expect(creates()).toHaveLength(1))
    toSecret()
    fireEvent.click(screen.getByRole('button', { name: /^Connect$/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Paste the Client ID and Client secret first.')
    expect(screen.getByTestId('integration-setup-step')).toHaveAttribute('data-step', '2')
    expect(authorizationCount).toBe(0)
  })

  it('offers only the live connection while the relay is unavailable, and its button just opens Linear', async () => {
    setupForm()
    await loaded()
    expect(screen.queryByRole('switch')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add the signing secret' })).toBeNull()
    fireEvent.click(createButton())
    await waitFor(() => expect(fakeLoginWindow.navigate).toHaveBeenCalledWith(current.linear.setup.creationUrl))
    // Nothing is created until there are keys to connect with.
    expect(creates()).toHaveLength(0)
    expect(screen.getByTestId('integration-setup-step')).toHaveAttribute('data-step', '2')
    expect(screen.getByLabelText('Client secret')).toBeInTheDocument()
    expect(screen.queryByLabelText(/Webhook signing secret/)).toBeNull()
  })

  it('skips webhooks when unticked, for a plain live connection', async () => {
    relayAvailable = true
    setupForm()
    fireEvent.click(await screen.findByRole('switch', { name: /Use webhooks/ }))
    await loaded()
    fireEvent.click(createButton())
    await waitFor(() => expect(fakeLoginWindow.navigate).toHaveBeenCalledWith(expect.not.stringContaining('webhook.enabled=true')))
    expect(creates()).toHaveLength(0)
    expect(screen.getByLabelText('Client secret')).toBeInTheDocument()
    expect(screen.queryByLabelText(/Webhook signing secret/)).toBeNull()
  })

  it('shows the webhook URL, strongly recommends the missing signing secret, and saves one', async () => {
    relayAvailable = true
    runningTransport = 'direct'
    render(<LinearIntegrationSettings integration={relayIntegration('connected')} />, { wrapper })
    expect(screen.getByTestId('linear-webhook-url')).toHaveTextContent('https://relay.test/v1/hooks/whep_1')
    expect(screen.getByText(/Inbox notifications, Comments, Issues/)).toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId('linear-delivery-path')).toHaveTextContent('Over a live connection'))
    expect(screen.getByTestId('linear-secret-missing')).toHaveTextContent('Strongly recommended')

    fireEvent.change(screen.getByLabelText('Webhook signing secret'), { target: { value: ' lin_wh_secret ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith('/api/agent-integrations/int-1', expect.objectContaining({ method: 'PATCH' })))
    const patch = mocks.request.mock.calls.find(([, options]) => options?.method === 'PATCH')!
    expect(JSON.parse(patch[1].body)).toEqual({ settings: { webhookSecret: 'lin_wh_secret' } })
  })

  it('sets webhooks up only on request, and only while a relay is available', async () => {
    const { unmount } = render(<LinearIntegrationSettings integration={integration('connected')} />, { wrapper })
    await waitFor(() => expect(mocks.request.mock.calls.some(([url]) => url === '/api/webhook-relay')).toBe(true))
    expect(screen.queryByRole('button', { name: 'Set up webhooks' })).toBeNull()
    unmount()

    relayAvailable = true
    client.clear()
    render(<LinearIntegrationSettings integration={integration('connected')} />, { wrapper })
    fireEvent.click(await screen.findByRole('button', { name: 'Set up webhooks' }))
    await waitFor(() => {
      const patch = mocks.request.mock.calls.find(([, options]) => options?.method === 'PATCH')
      expect(JSON.parse(patch![1].body)).toEqual({ settings: { webhooks: true } })
    })
  })

  it('reports the path the running connection uses, not the one the relay would now give', async () => {
    // Webhooks were in use when it connected; the relay has gone since.
    runningTransport = 'relay'
    relayAvailable = false
    render(<LinearIntegrationSettings integration={relayIntegration('connected', true)} />, { wrapper })
    await waitFor(() => expect(screen.getByTestId('linear-delivery-path')).toHaveTextContent('Through webhooks'))
    await waitFor(() => expect(screen.getByTestId('linear-delivery-next')).toHaveTextContent('the webhook relay is unavailable'))
  })

  it('says webhooks are ready for the next connection when it is still on the live one', async () => {
    runningTransport = 'direct'
    relayAvailable = true
    render(<LinearIntegrationSettings integration={relayIntegration('connected', true)} />, { wrapper })
    await waitFor(() => expect(screen.getByTestId('linear-delivery-next')).toHaveTextContent('switches to them the next time it connects'))
    expect(screen.getByTestId('linear-delivery-path')).toHaveTextContent('Over a live connection')
  })
})

describe('Linear relay reconnection', () => {
  it('offers, without requiring, the signing secret when a relay account was left without one', async () => {
    render(<LinearConnectionSettings integration={relayIntegration('setup_required')} />, { wrapper })
    fillCredentials()
    const button = screen.getByRole('button', { name: 'Continue to authorization' })
    expect(button).toBeEnabled()

    fireEvent.change(screen.getByLabelText('Webhook signing secret (strongly recommended)'), { target: { value: 'lin_wh_secret' } })
    fireEvent.click(button)

    await waitFor(() => expect(authorizationCount).toBe(1))
    const authorize = mocks.request.mock.calls.find(([url]) => url.endsWith('/authorize'))!
    expect(JSON.parse(authorize[1].body)).toEqual({ clientId: 'client-id', clientSecret: 'client-secret', webhookSecret: 'lin_wh_secret' })
  })

  it('says when deliveries do not match the saved secret', async () => {
    const rejected = relayIntegration('connected', true)
    rejected.linear.webhook = { ...rejected.linear.webhook!, secretRejected: true }
    runningTransport = 'relay'
    render(<LinearIntegrationSettings integration={rejected} />, { wrapper })
    await waitFor(() => expect(screen.getByTestId('linear-delivery-next')).toHaveTextContent('don’t match the saved signing secret'))
  })

  it('names the app with the name an agent suggested when it handed the setup over', async () => {
    render(<Dialog open><DialogContent><LinearSetupForm agentSlug="a" onClose={onClose} initial={{ name: 'Support Triage' }} /></DialogContent></Dialog>, { wrapper })
    await waitFor(() => expect(mocks.request.mock.calls.some(([url]) => typeof url === 'string' && url.includes('/providers/linear/setup?name=Support+Triage'))).toBe(true))
    const field = screen.getByLabelText('App name')
    expect(field).toHaveValue('Support Triage')
    fireEvent.change(field, { target: { value: 'Issue Helper' } })
    await loaded()
    toKeys()
    fillCredentials()
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await waitFor(() => expect(creates()).toHaveLength(1))
    expect(JSON.parse(creates()[0][1].body).name).toBe('Issue Helper')
  })
})

it('resumes a setup whose keys were saved at the keys step, without creating another', async () => {
  current = integration('reconnect_needed')
  render(<Dialog open><DialogContent><LinearSetupForm agentSlug="a" onClose={onClose} integration={current} /></DialogContent></Dialog>, { wrapper })
  expect(screen.getByTestId('integration-setup-step')).toHaveAttribute('data-step', '2')
  expect(screen.getByRole('button', { name: 'Edit keys' })).toBeVisible()
  await waitFor(() => expect(screen.getByRole('button', { name: 'Connect' })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
  await waitFor(() => expect(authorizationCount).toBe(1))
  expect(mocks.request).toHaveBeenCalledWith('/api/agent-integrations/int-1/authorize', expect.anything())
  expect(creates()).toHaveLength(0)
})
