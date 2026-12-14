// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { apiFetch } from '@renderer/lib/api'

Element.prototype.scrollIntoView = vi.fn()
Element.prototype.hasPointerCapture = vi.fn(() => false)
Element.prototype.releasePointerCapture = vi.fn()

const useSettingsMock = vi.fn()
const useUpdateSettingsMock = vi.fn()
const mutateMock = vi.fn()
const mutateAsyncMock = vi.fn()
const platformAuthMock = vi.fn()

vi.mock('@renderer/hooks/use-settings', () => ({
  useSettings: () => useSettingsMock(),
  useUpdateSettings: () => useUpdateSettingsMock(),
}))

vi.mock('@renderer/hooks/use-platform-auth', () => ({
  usePlatformAuthStatus: () => platformAuthMock(),
}))

vi.mock('@renderer/lib/api', () => ({ apiFetch: vi.fn() }))
vi.mock(import('./provider-api-key-input'), async (importOriginal) => {
  const { ProviderApiKeyInput } = await importOriginal()
  return {
    ProviderApiKeyInput: (props) => (
      <div data-testid="api-key-input" data-layout={props.layout ?? 'stacked'}>
        <ProviderApiKeyInput {...props} />
      </div>
    ),
  }
})

import { WebTab } from './web-tab'

function setup(options?: {
  webProvider?: string
  webProviderIsDefault?: boolean
  webFetchMode?: 'provider' | 'native'
  webAllowedSites?: string[]
  webBlockedSites?: string[]
  contextConfigured?: boolean
  connected?: boolean
}) {
  useSettingsMock.mockReturnValue({
    isLoading: false,
    data: {
      webProvider: options?.webProvider ?? 'platform',
      webProviderIsDefault: options?.webProviderIsDefault ?? true,
      webFetchMode: options?.webFetchMode,
      webAllowedSites: options?.webAllowedSites,
      webBlockedSites: options?.webBlockedSites,
      apiKeyStatus: { context: { isConfigured: !!options?.contextConfigured, source: options?.contextConfigured ? 'env' : 'none' } },
    },
  })
  platformAuthMock.mockReturnValue({ data: { connected: options?.connected ?? false } })
}

describe('WebTab', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useUpdateSettingsMock.mockReturnValue({ mutate: mutateMock, mutateAsync: mutateAsyncMock })
  })

  it('shows saved tags, adds sites by button or Enter, and saves removals', async () => {
    setup({ webAllowedSites: ['example.com', '*.example.com'], webBlockedSites: ['ads.example.com'] })
    const user = userEvent.setup()
    render(<WebTab />)

    const allowed = screen.getByRole('textbox', { name: 'Allowed sites' })
    expect(screen.getByRole('button', { name: 'Remove *.example.com from allowed sites' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Remove example.com from allowed sites' }))
    await user.click(screen.getByRole('button', { name: 'Remove ads.example.com from blocked sites' }))
    await user.type(allowed, 'docs.example.org')
    await user.click(screen.getByRole('button', { name: 'Add allowed site' }))
    expect(allowed).toHaveValue('')
    await user.type(allowed, '*.docs.example.org{Enter}')
    expect(screen.getByRole('button', { name: 'Remove *.docs.example.org from allowed sites' })).toBeInTheDocument()
    expect(mutateMock).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Save site rules' }))

    expect(mutateMock).toHaveBeenCalledWith({
      webAllowedSites: ['*.example.com', 'docs.example.org', '*.docs.example.org'],
      webBlockedSites: [],
    })
  })

  it('prevents duplicate tags when hostnames differ only in case', async () => {
    setup()
    const user = userEvent.setup()
    render(<WebTab />)
    const blocked = screen.getByRole('textbox', { name: 'Blocked sites' })
    await user.type(blocked, 'ads.example.org{Enter}')
    await user.type(blocked, 'ADS.Example.org')
    await user.click(screen.getByRole('button', { name: 'Add blocked site' }))

    expect(screen.getAllByRole('button', { name: /^Remove ads\.example\.org from blocked sites$/i })).toHaveLength(1)
    await user.clear(blocked)
    await user.click(screen.getByRole('button', { name: 'Save site rules' }))
    expect(mutateMock).toHaveBeenCalledWith({ webBlockedSites: ['ads.example.org'] })
  })

  it('adds a separate tag for each hostname pasted on its own line', async () => {
    setup()
    const user = userEvent.setup()
    render(<WebTab />)

    await user.click(screen.getByRole('textbox', { name: 'Allowed sites' }))
    await user.paste('docs.example.org\n*.docs.example.org')
    await user.click(screen.getByRole('button', { name: 'Add allowed site' }))
    expect(screen.getByRole('button', { name: 'Remove docs.example.org from allowed sites' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove *.docs.example.org from allowed sites' })).toBeInTheDocument()
  })

  it('keeps an unsaved edit across a settings refresh and only patches the edited list', async () => {
    setup()
    const user = userEvent.setup()
    const { rerender } = render(<WebTab />)
    const blocked = screen.getByRole('textbox', { name: 'Blocked sites' })
    await user.type(blocked, 'ads.example.org{Enter}')
    await user.type(blocked, 'tracking.example.org')

    setup({ webAllowedSites: ['example.org'] })
    rerender(<WebTab />)
    expect(screen.getByRole('button', { name: 'Remove example.org from allowed sites' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove ads.example.org from blocked sites' })).toBeInTheDocument()
    expect(blocked).toHaveValue('tracking.example.org')
    await user.click(screen.getByRole('button', { name: 'Save site rules' }))

    expect(mutateMock).toHaveBeenCalledWith({ webBlockedSites: ['ads.example.org', 'tracking.example.org'] })
  })

  it.each([
    ['https://example.org/path', 'Add'],
    ['127.1', 'Enter'],
  ])('rejects %s when adding it using %s', async (rule, action) => {
    setup()
    const user = userEvent.setup()
    render(<WebTab />)

    const blocked = screen.getByRole('textbox', { name: 'Blocked sites' })
    await user.type(blocked, rule)
    if (action === 'Enter') await user.keyboard('{Enter}')
    else await user.click(screen.getByRole('button', { name: 'Add blocked site' }))

    expect(mutateMock).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).not.toBeEmptyDOMElement()
    expect(blocked).toHaveValue(rule)
    expect(screen.queryByRole('button', { name: `Remove ${rule} from blocked sites` })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Save site rules' }))
    expect(mutateMock).not.toHaveBeenCalled()
  })

  it('preserves a failed edit for retry and picks up later changes after a successful save', async () => {
    setup()
    const user = userEvent.setup()
    const { rerender } = render(<WebTab />)
    const blocked = screen.getByRole('textbox', { name: 'Blocked sites' })
    const save = screen.getByRole('button', { name: 'Save site rules' })
    await user.type(blocked, 'ads.example.org')
    await user.click(save)
    expect(mutateMock).toHaveBeenCalledWith({ webBlockedSites: ['ads.example.org'] })

    useUpdateSettingsMock.mockReturnValue({ mutate: mutateMock, isError: true, error: { error: 'Connection lost' } })
    rerender(<WebTab />)
    expect(screen.getByRole('alert')).toHaveTextContent('Connection lost')
    expect(screen.getByRole('button', { name: 'Remove ads.example.org from blocked sites' })).toBeInTheDocument()
    await user.click(save)
    expect(mutateMock).toHaveBeenCalledTimes(2)
    expect(mutateMock).toHaveBeenLastCalledWith({ webBlockedSites: ['ads.example.org'] })

    useUpdateSettingsMock.mockReturnValue({ mutate: mutateMock, isSuccess: true })
    setup({ webBlockedSites: ['ads.example.org'] })
    rerender(<WebTab />)
    expect(screen.getByRole('status')).toHaveTextContent('Saved')
    expect(save).toBeDisabled()

    setup({ webBlockedSites: ['new.example.org'] })
    rerender(<WebTab />)
    expect(screen.getByRole('button', { name: 'Remove new.example.org from blocked sites' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove ads.example.org from blocked sites' })).not.toBeInTheDocument()
  })

  it('selects Parallel without asking for a key or a Gamut account', async () => {
    setup({ webProvider: 'parallel', webProviderIsDefault: false, connected: false })
    render(<WebTab />)
    const card = screen.getByRole('radio', { name: /Parallel/i })
    expect(card).toBeChecked()
    expect(screen.getByText(/Parallel receives search queries and any URLs you choose to read with it/)).toBeInTheDocument()
    expect(screen.queryByTestId('api-key-input')).not.toBeInTheDocument()
    await userEvent.click(card)
    expect(mutateMock).toHaveBeenCalledWith({ webProvider: 'parallel' })
  })

  it('selects You.com without a Gamut account and shows an optional key field', async () => {
    setup({ webProvider: 'youcom', webProviderIsDefault: false, connected: false })
    render(<WebTab />)
    const card = screen.getByRole('radio', { name: /You\.com/i })
    expect(card).toBeChecked()
    expect(card).toHaveTextContent('Agents read pages with native WebFetch.')
    expect(screen.queryByRole('combobox', { name: 'Read pages with' })).not.toBeInTheDocument()
    expect(screen.getByTestId('api-key-input')).toBeInTheDocument()
    await userEvent.click(card)
    expect(mutateMock).toHaveBeenCalledWith({ webProvider: 'youcom' })
  })

  it('offers Exa without a key, and does not warn that none is configured', () => {
    setup({ webProvider: 'exa', webProviderIsDefault: false, connected: false })
    render(<WebTab />)
    expect(screen.getByText(/No key needed up to Exa’s free limit/)).toBeInTheDocument()
    expect(screen.getByLabelText('Exa API Key (optional)')).toBeInTheDocument()
    expect(screen.queryByText(/No API key configured/)).not.toBeInTheDocument()
  })

  it('selects Tavily without a Gamut account and shows an optional key field', async () => {
    setup({ webProvider: 'tavily', webProviderIsDefault: false, connected: false })
    render(<WebTab />)
    const card = screen.getByRole('radio', { name: /Tavily/i })
    expect(card).toBeChecked()
    expect(screen.getByText(/Tavily receives search queries and any URLs you choose to read with it/)).toBeInTheDocument()
    expect(screen.getByTestId('api-key-input')).toBeInTheDocument()
    await userEvent.click(card)
    expect(mutateMock).toHaveBeenCalledWith({ webProvider: 'tavily' })
  })

  it('selects Firecrawl without a Gamut account and shows an optional key field', async () => {
    setup({ webProvider: 'firecrawl', webProviderIsDefault: false, connected: false })
    render(<WebTab />)
    const card = screen.getByRole('radio', { name: /Firecrawl/i })
    expect(card).toBeChecked()
    expect(screen.getByTestId('api-key-input')).toBeInTheDocument()
    await userEvent.click(card)
    expect(mutateMock).toHaveBeenCalledWith({ webProvider: 'firecrawl' })
  })

  it('selects Keenable without a Gamut account and shows an optional key field', async () => {
    setup({ webProvider: 'keenable', webProviderIsDefault: false, connected: false })
    render(<WebTab />)
    const card = screen.getByRole('radio', { name: /Keenable/i })
    expect(card).toBeChecked()
    expect(screen.getByTestId('api-key-input')).toBeInTheDocument()
    await userEvent.click(card)
    expect(mutateMock).toHaveBeenCalledWith({ webProvider: 'keenable' })
  })

  it('marks "(default)" on the selected card only when isDefault', () => {
    setup({ webProvider: 'platform', webProviderIsDefault: true, connected: true })
    const { unmount } = render(<WebTab />)
    expect(screen.getByRole('radio', { name: /Gamut/i })).toBeChecked()
    expect(screen.getByText('(default)')).toBeInTheDocument()
    unmount()

    setup({ webProvider: 'exa', webProviderIsDefault: false, connected: true })
    render(<WebTab />)
    expect(screen.getByRole('radio', { name: /Exa/i })).toBeChecked()
    expect(screen.queryByText('(default)')).not.toBeInTheDocument()
  })

  it('disables the Gamut card when not signed into Gamut', () => {
    setup({ webProvider: 'native', webProviderIsDefault: true, connected: false })
    render(<WebTab />)

    expect(screen.getByRole('radio', { name: /Gamut/i })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByText('Requires Gamut account')).toBeInTheDocument()
  })

  it('pins the chosen vendor to the single webProvider field', async () => {
    setup({ webProvider: 'platform', webProviderIsDefault: true, connected: true })
    const user = userEvent.setup()
    render(<WebTab />)

    await user.click(screen.getByRole('radio', { name: /^Native/i }))

    expect(mutateMock).toHaveBeenCalledWith({ webProvider: 'native' })
  })

  it('switches between the search provider and native WebFetch for reading pages', async () => {
    setup({ webProvider: 'platform', connected: true })
    const user = userEvent.setup()
    const { rerender } = render(<WebTab />)
    const reader = screen.getByRole('combobox', { name: 'Read pages with' })
    expect(reader).toHaveTextContent('Gamut')
    await user.click(reader)
    await user.click(screen.getByRole('option', { name: 'Native WebFetch' }))
    expect(mutateMock).toHaveBeenLastCalledWith({ webFetchMode: 'native' })

    setup({ webProvider: 'exa', webFetchMode: 'native' })
    rerender(<WebTab />)
    const exaReader = screen.getByRole('combobox', { name: 'Read pages with' })
    expect(exaReader).toHaveTextContent('Native WebFetch')
    await user.click(exaReader)
    await user.click(screen.getByRole('option', { name: 'Exa' }))
    expect(mutateMock).toHaveBeenLastCalledWith({ webFetchMode: 'provider' })
  })

  it('expands the Exa card config only when Exa is selected', () => {
    setup({ webProvider: 'native', webProviderIsDefault: true, connected: false })
    const { unmount } = render(<WebTab />)
    expect(screen.queryByTestId('api-key-input')).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'Read pages with' })).not.toBeInTheDocument()
    // The docs link lives in the card description, visible without selection
    expect(screen.getByRole('link', { name: /View Exa docs/i })).toBeInTheDocument()
    unmount()

    setup({ webProvider: 'exa', webProviderIsDefault: false, connected: false })
    render(<WebTab />)
    expect(screen.getByTestId('api-key-input')).toBeInTheDocument()
    expect(screen.getByTestId('api-key-input')).toHaveAttribute('data-layout', 'stacked')
  })

  it('closes setup without pinning the active default', async () => {
    setup({ webProvider: 'native', webProviderIsDefault: true })
    const user = userEvent.setup()
    render(<WebTab />)
    await user.click(screen.getByRole('radio', { name: /Context.dev/ }))
    expect(screen.getByLabelText('Context.dev API Key')).toBeVisible()
    await user.click(screen.getByRole('radio', { name: /^Native/ }))
    expect(screen.queryByLabelText('Context.dev API Key')).not.toBeInTheDocument()
    expect(mutateMock).not.toHaveBeenCalled()
  })

  it('saves an optional key under its configured field without changing the selection', async () => {
    setup({ webProvider: 'youcom' })
    const user = userEvent.setup()
    render(<WebTab />)
    vi.mocked(apiFetch).mockResolvedValueOnce(Response.json({ valid: true }))
    await user.type(screen.getByLabelText('You.com API Key (optional)'), 'fixture')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(apiFetch).toHaveBeenCalledWith('/api/settings/validate-web-key', expect.objectContaining({
      body: JSON.stringify({ provider: 'youcom', apiKey: 'fixture' }),
    }))
    expect(mutateAsyncMock).toHaveBeenCalledExactlyOnceWith({ apiKeys: { ydcApiKey: 'fixture' } })
  })

  it('keeps the active selection through a rejected key and saves a valid key and selection in one write', async () => {
    setup({ webProvider: 'native' })
    const user = userEvent.setup()
    render(<WebTab />)
    const context = screen.getByRole('radio', { name: /Context.dev/ })
    await user.click(context)
    expect(mutateMock).not.toHaveBeenCalled()
    expect(context).not.toBeChecked()
    const field = screen.getByLabelText('Context.dev API Key')
    vi.mocked(apiFetch).mockResolvedValueOnce(Response.json({ valid: false, error: 'Rejected key' }))
    await user.type(field, 'bad')
    const save = screen.getByRole('button', { name: 'Save and switch' })
    await user.click(save)
    expect(await screen.findByText(/Rejected key/)).toBeVisible()
    expect(screen.getByRole('radio', { name: /^Native/ })).toBeChecked()
    expect(mutateAsyncMock).not.toHaveBeenCalled()

    vi.mocked(apiFetch).mockResolvedValueOnce(Response.json({ valid: true }))
    await user.clear(field)
    await user.type(field, ' good ')
    await user.click(save)
    expect(apiFetch).toHaveBeenLastCalledWith('/api/settings/validate-web-key', expect.objectContaining({
      body: JSON.stringify({ provider: 'context', apiKey: 'good' }),
    }))
    expect(mutateAsyncMock).toHaveBeenCalledExactlyOnceWith({ webProvider: 'context', apiKeys: { contextApiKey: 'good' } })
  })

  it('ignores a late validation response after choosing another provider', async () => {
    setup({ webProvider: 'native' })
    const user = userEvent.setup()
    render(<WebTab />)
    const validation = Promise.withResolvers<Response>()
    vi.mocked(apiFetch).mockReturnValueOnce(validation.promise)
    await user.click(screen.getByRole('radio', { name: /Context.dev/ }))
    await user.type(screen.getByLabelText('Context.dev API Key'), 'good')
    await user.click(screen.getByRole('button', { name: 'Save and switch' }))
    await user.click(screen.getByRole('radio', { name: /^Parallel/ }))
    await act(async () => { validation.resolve(Response.json({ valid: true })) })
    expect(mutateMock).toHaveBeenCalledExactlyOnceWith({ webProvider: 'parallel' })
    expect(mutateAsyncMock).not.toHaveBeenCalled()
  })

  it('selects an already configured Context immediately and leaves page reading native', async () => {
    setup({ webProvider: 'native', contextConfigured: true })
    const { rerender } = render(<WebTab />)
    await userEvent.click(screen.getByRole('radio', { name: /Context.dev/ }))
    expect(mutateMock).toHaveBeenCalledWith({ webProvider: 'context' })
    setup({ webProvider: 'context', webProviderIsDefault: false, contextConfigured: true })
    rerender(<WebTab />)
    expect(screen.getByText('Using environment variable')).toBeVisible()
    expect(screen.queryByLabelText('Read pages with')).not.toBeInTheDocument()
  })
})
