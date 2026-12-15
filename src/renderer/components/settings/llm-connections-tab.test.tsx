// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const state = vi.hoisted(() => ({
  data: {} as Record<string, unknown>,
  loading: false,
  hash: '',
  mutate: vi.fn(),
  autoModel: false,
}))
vi.mock('@tanstack/react-router', () => ({
  useRouterState: ({ select }: { select: (router: { location: { hash: string } }) => unknown }) => select({ location: { hash: state.hash } }),
}))
vi.mock('@renderer/hooks/use-experiment', () => ({ useExperiment: () => state.autoModel }))
vi.mock('@renderer/hooks/use-llm-connections', () => ({
  useLlmConnections: () => ({ data: state.loading ? undefined : state.data, isLoading: state.loading }),
  useConnectionMutation: () => ({ mutate: state.mutate, mutateAsync: state.mutate, isPending: false }),
}))
vi.mock('@renderer/hooks/use-settings', () => ({
  useModelSettings: () => ({ data: { llmProviderStatus: [] } }),
  useUpdateSettings: () => ({ mutate: vi.fn() }),
}))
vi.mock('@renderer/context/user-context', () => ({
  useUser: () => ({ isAdmin: true, isAuthMode: false }),
}))
vi.mock('./settings-model-select', () => ({
  ProviderModelPickerPopover: ({ model, emptyLabel, onPick }: { model?: string; emptyLabel?: string; onPick: (model: string) => void }) =>
    emptyLabel ? null : <button type="button" onClick={() => onPick('fable')}>{model ?? 'none'}</button>,
  SettingsModelSelect: ({ directApiOnly, model, llmProviderId, appDefault }: {
    directApiOnly?: boolean; model?: string; llmProviderId?: string
    appDefault?: { isOverride: boolean; onUseAppDefault: () => void; label?: string }
  }) => (
    <>
      <div data-testid={directApiOnly ? 'summarizer-selection' : 'default-selection'}>{llmProviderId}:{model}</div>
      {appDefault && <button type="button" disabled={!appDefault.isOverride} onClick={appDefault.onUseAppDefault}>{appDefault.label}</button>}
    </>
  ),
}))
vi.mock('./model-catalog/catalog-editor', () => ({ CatalogEditor: () => null }))
vi.mock('./subscription-sign-in', async (importOriginal) => ({
  ...await importOriginal<typeof import('./subscription-sign-in')>(),
  SubscriptionSignIn: ({ expired, accountLabel, connectionId, onConnected }: {
    expired?: boolean; accountLabel?: string; connectionId?: string; onConnected: (id: string, label: string) => void
  }) => (
    <div data-testid="sign-in">
      {expired ? `expired:${accountLabel}` : `signed-in:${accountLabel}`}:{connectionId}
      <button type="button" onClick={() => onConnected('login-1', accountLabel ?? '')}>Finish sign-in</button>
    </div>
  ),
}))
import { LlmConnectionsTab } from './llm-connections-tab'
import { selectAllMarkdownComposer } from '@renderer/components/messages/markdown-composer-editor'

beforeEach(() => {
  vi.clearAllMocks()
  state.loading = false
  state.hash = ''
  state.autoModel = false
  // Radix Select needs these in jsdom.
  HTMLElement.prototype.hasPointerCapture = () => false
  HTMLElement.prototype.scrollIntoView = () => {}
  state.data = {
    connections: [{ id: 'api', name: 'API', userId: null, supportsDirectApi: true, canDelete: false, deletionBlockedReason: 'Change the app default first' }],
    defaultSelection: { llmProviderId: 'api', model: 'sonnet' },
    summarizerSelection: null,
  }
})

describe('global helper settings', () => {
  it('focuses the requested default model row after the data arrives', () => {
    state.loading = true
    state.hash = 'default-model-for-agents'
    const { rerender } = render(<LlmConnectionsTab />)
    expect(screen.queryByText('Default model for agents')).not.toBeInTheDocument()

    state.loading = false
    rerender(<LlmConnectionsTab />)
    expect(document.getElementById('default-model-for-agents')).toHaveFocus()
  })

  it('does not claim inheritance without an app default', () => {
    state.data.defaultSelection = null
    render(<LlmConnectionsTab />)
    expect(screen.queryByText('Using app default')).not.toBeInTheDocument()
  })

  it('identifies an inherited summarizer explicitly', () => {
    render(<LlmConnectionsTab />)
    expect(screen.getByText('Using app default')).toBeVisible()
    expect(screen.getByTestId('summarizer-selection')).toHaveTextContent('api:sonnet')
    expect(screen.getByRole('button', { name: 'Use app default' })).toBeDisabled()
  })

  it('explains why an agent-only default requires its separate helper', async () => {
    state.data = { ...state.data,
      connections: [{ id: 'sub', name: 'Subscription', supportsDirectApi: false, canDelete: true }],
      defaultSelection: { llmProviderId: 'sub', model: 'opus' },
      summarizerSelection: { llmProviderId: 'api', model: 'haiku' },
    }
    render(<LlmConnectionsTab />)
    expect(screen.getByText('This app default requires a separate API-capable summarizer.')).toBeVisible()
    const inherit = screen.getByRole('button', { name: 'Use app default' })
    expect(inherit).toBeDisabled()
    await userEvent.click(inherit)
    expect(state.mutate).not.toHaveBeenCalled()
  })

  it('does not display an agent-only model as the missing summarizer', () => {
    state.data = { ...state.data,
      connections: [{ id: 'sub', name: 'Subscription', supportsDirectApi: false, canDelete: true }],
      defaultSelection: { llmProviderId: 'sub', model: 'opus' },
    }
    render(<LlmConnectionsTab />)
    expect(screen.getByTestId('summarizer-selection')).not.toHaveTextContent('opus')
  })

  it('shows the server deletion blocker verbatim', async () => {
    render(<LlmConnectionsTab />)
    await userEvent.click(screen.getByRole('button', { name: 'Actions for API' }))
    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled()
    expect(screen.getByText('Change the app default first')).toBeVisible()
  })

  it('allows returning to an API-capable app default', async () => {
    state.data.summarizerSelection = { llmProviderId: 'api', model: 'haiku' }
    render(<LlmConnectionsTab />)
    await userEvent.click(screen.getByRole('button', { name: 'Use app default' }))
    expect(state.mutate).toHaveBeenCalledWith({ path: '/defaults/summarizer', method: 'PUT', body: null }, expect.anything())
  })
})


describe('generic API formats', () => {
  it('defaults to Messages and saves an explicitly selected OpenAI format', async () => {
    const user = userEvent.setup()
    render(<LlmConnectionsTab />)
    await user.click(screen.getByRole('button', { name: 'Add connection' }))
    await user.click(screen.getByRole('button', { name: /^Generic/ }))
    expect(screen.getByRole('heading', { name: 'Set up Generic connection' })).toBeInTheDocument()
    expect(screen.getByLabelText('API format')).toHaveTextContent('Anthropic Messages')
    await user.click(screen.getByLabelText('API format'))
    await user.click(screen.getByRole('option', { name: 'OpenAI Responses' }))
    await user.type(screen.getByLabelText('Base URL'), 'https://api.example.com/v1')
    await user.type(screen.getByLabelText('API key'), 'temporary-key')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(state.mutate).toHaveBeenCalledWith(expect.objectContaining({ body: expect.objectContaining({
      provider: 'generic', config: expect.objectContaining({ apiFormat: 'responses' }),
    }) }))
  })
})

describe('expired subscription sign-in', () => {
  const grok = {
    id: 'grok', name: 'Personal Grok', provider: 'grok-subscription', userId: null, accountLabel: 'me@x.ai',
    reconnectRequired: true, canManage: true, canDelete: true, isConfigured: true,
    catalog: [], modelOverrides: [], browserModel: 'grok-fast', dashboardModel: null,
  }

  it('warns on the row and reconnects the same connection, keeping its settings', async () => {
    state.data.connections = [grok]
    render(<LlmConnectionsTab />)
    expect(screen.getByRole('img', { name: 'Sign-in expired' })).toBeVisible()
    expect(screen.getByText(/Sign-in expired/)).toBeVisible()

    await userEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
    expect(screen.getByRole('heading', { name: 'Reconnect Personal Grok' })).toBeVisible()
    expect(screen.getByTestId('sign-in')).toHaveTextContent('expired:me@x.ai:grok')
    await userEvent.click(screen.getByRole('button', { name: 'Finish sign-in' }))

    expect(state.mutate).toHaveBeenCalledWith({
      path: '/grok',
      method: 'PUT',
      body: {
        name: 'Personal Grok', provider: 'grok-subscription', userId: null, oauthLoginId: 'login-1',
        config: { apiKeys: {} }, browserModel: 'grok-fast', dashboardModel: null,
      },
    }, expect.anything())
  })

  it('asks people who cannot manage the connection to get an admin to reconnect', () => {
    state.data.connections = [{ ...grok, canManage: false }]
    render(<LlmConnectionsTab />)
    expect(screen.getByText(/Ask an admin to reconnect/)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Reconnect' })).not.toBeInTheDocument()
  })

  it('shows no warning for a healthy sign-in', () => {
    state.data.connections = [{ ...grok, reconnectRequired: false }]
    render(<LlmConnectionsTab />)
    expect(screen.queryByRole('img', { name: 'Sign-in expired' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reconnect' })).not.toBeInTheDocument()
  })

  it('shows the expired sign-in in the edit dialog until a new sign-in completes', async () => {
    state.data.connections = [grok]
    render(<LlmConnectionsTab />)
    await userEvent.click(screen.getByRole('button', { name: 'Actions for Personal Grok' }))
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByTestId('sign-in')).toHaveTextContent('expired:me@x.ai')
    await userEvent.click(screen.getByRole('button', { name: 'Finish sign-in' }))
    expect(screen.getByTestId('sign-in')).toHaveTextContent('signed-in:me@x.ai')
  })
})

describe('the models Auto picks from', () => {
  const family = (name: string) => ({ id: `${name}-5`, label: name, family: name, isLatest: true, supportedEfforts: ['medium'] })
  const edit = async (saved: { guidance?: string } = {}) => {
    state.data.connections = [{
      id: 'api', name: 'API', provider: 'anthropic', userId: null, supportsDirectApi: true, canManage: true, canDelete: false,
      modelOverrides: ['haiku', 'sonnet', 'opus', 'fable'].map(family), browserModel: null, dashboardModel: null,
      autoModels: { fast: 'haiku', balanced: 'sonnet', strongest: 'opus', fallback: 'balanced', ...saved },
    }]
    state.mutate.mockResolvedValue({ id: 'api' })
    render(<LlmConnectionsTab />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Actions for API' }))
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    return user
  }
  const savedBody = () => state.mutate.mock.calls.at(-1)![0].body

  it('are part of the experiment', async () => {
    await edit()
    expect(screen.queryByTestId('connection-auto-models')).not.toBeInTheDocument()
  })

  it('show the provider’s own, and are sent only once one is changed', async () => {
    state.autoModel = true
    const user = await edit()
    const tiers = screen.getByTestId('connection-auto-models')
    expect([...tiers.querySelectorAll('button:not([role])')].map((b) => b.textContent)).toEqual(['haiku', 'sonnet', 'opus'])
    expect(screen.getByTestId('connection-auto-fallback')).toHaveTextContent('Balanced')
    expect(screen.queryByTestId('connection-auto-unavailable')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /^Save/ }))
    expect(savedBody()).not.toHaveProperty('autoModels')

    await user.click(screen.getByRole('button', { name: 'Actions for API' }))
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    await user.click(screen.getByRole('button', { name: 'opus' }))
    await user.click(screen.getByTestId('connection-auto-fallback'))
    await user.click(screen.getByRole('option', { name: 'Strongest' }))
    await user.click(screen.getByRole('button', { name: /^Save/ }))
    expect(savedBody().autoModels).toEqual({ fast: 'haiku', balanced: 'sonnet', strongest: 'fable', fallback: 'strongest' })
  })

  it('take the person’s guidance as Markdown, keep it through other changes, and clear it', async () => {
    state.autoModel = true
    const user = await edit({ guidance: '**Opus** for pricing.' })
    const editor = () => screen.getByRole('textbox', { name: 'Your guidance' })
    expect(editor().querySelector('strong')).toHaveTextContent('Opus')
    expect(screen.getByTestId('connection-auto-guidance-count')).toHaveTextContent('21 / 1,000')
    await user.click(screen.getByTestId('connection-auto-fallback'))
    await user.click(screen.getByRole('option', { name: 'Strongest' }))
    await user.click(screen.getByRole('button', { name: /^Save/ }))
    expect(savedBody().autoModels).toEqual({ fast: 'haiku', balanced: 'sonnet', strongest: 'opus', fallback: 'strongest', guidance: '**Opus** for pricing.' })

    await user.click(screen.getByRole('button', { name: 'Actions for API' }))
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    selectAllMarkdownComposer(editor())
    await user.keyboard('{Backspace}')
    await user.type(editor(), 'Haiku for **meals**')
    expect(editor().querySelector('strong')).toHaveTextContent('meals')
    await user.click(screen.getByRole('button', { name: /^Save/ }))
    expect(savedBody().autoModels).toMatchObject({ fallback: 'balanced', guidance: 'Haiku for **meals**' })

    await user.click(screen.getByRole('button', { name: 'Actions for API' }))
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    selectAllMarkdownComposer(editor())
    await user.keyboard('{Backspace}')
    await user.click(screen.getByRole('button', { name: /^Save/ }))
    expect(savedBody().autoModels).toEqual({ fast: 'haiku', balanced: 'sonnet', strongest: 'opus', fallback: 'balanced' })
  })

  it('will not save guidance over the limit', async () => {
    state.autoModel = true
    await edit({ guidance: 'x'.repeat(1001) })
    expect(screen.getByTestId('connection-auto-guidance-count')).toHaveTextContent('1,001 / 1,000')
    expect(screen.getByTestId('connection-auto-guidance-count')).toHaveClass('text-destructive')
    expect(screen.getByRole('button', { name: /^Save/ })).toBeDisabled()
  })

  it('say why Auto is missing when all three are one model', async () => {
    state.autoModel = true
    const user = await edit()
    for (const name of ['haiku', 'sonnet', 'opus']) await user.click(screen.getByRole('button', { name }))
    expect(screen.getByTestId('connection-auto-unavailable')).toHaveTextContent('at least two different models')
  })
})
