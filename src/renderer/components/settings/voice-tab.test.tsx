// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@renderer/test/test-utils'
import { OPENAI_TTS_VOICES } from '@shared/lib/voice/openai-voices'
import type { VoiceRouting } from '@shared/lib/voice/routing'
import type { VoiceAvailability, VoiceConnectionView, VoiceModelView } from '@shared/lib/voice/connection-types'
import { VoiceTab } from './voice-tab'

const state = {
  routing: undefined as VoiceRouting | undefined,
  isAuthMode: false,
  isAdmin: true,
  ttsConfigured: true,
  sttProvider: 'deepgram' as string | undefined,
  defaultVoice: undefined as string | undefined,
  userVoice: undefined as { ttsVoice?: string; ttsSpeed?: number; holdSound?: boolean; userMusic?: boolean } | undefined,
  platformConnected: false,
  openaiConfigured: true,
  userMusicSupported: true,
  localOffered: false,
  localInstalled: [] as string[],
}
const VOICES = [
  { id: 'aura-2-thalia-en', label: 'Thalia', description: 'Clear' },
  { id: 'aura-2-luna-en', label: 'Luna', description: 'Friendly' },
  { id: 'aura-2-zeus-en', label: 'Zeus', description: 'Deep' },
]
/** One provider for every role; a call is its own Live, Deepgram's chained. */
function oneProvider(provider: string | undefined): VoiceRouting {
  const p = provider as 'deepgram' | 'openai' | 'platform' | undefined
  return p ? { stt: p, tts: p, conversation: p === 'deepgram' ? 'chained' : p } : { stt: null, tts: null, conversation: null }
}
const updateSettings = vi.fn()
const updateUserSettings = vi.fn()
const saveConnection = vi.fn()

/** What the host reports for each connection (`GET /api/voice/connections`). */
function connectionViews(): VoiceConnectionView[] {
  const ready = (yes: boolean, reason: string): VoiceAvailability => yes ? { ready: true } : { ready: false, reason }
  const openai = ready(state.openaiConfigured, 'Requires API key')
  const platform = ready(state.platformConnected, 'Sign in required')
  return [
    { id: 'deepgram', name: 'Deepgram', roles: { stt: { ready: true }, tts: { ready: true } }, credential: { source: 'settings', envVar: 'DEEPGRAM_API_KEY' } },
    { id: 'openai', name: 'OpenAI', roles: { stt: openai, tts: openai, conversation: openai }, credential: { source: state.openaiConfigured ? 'env' : 'none', envVar: 'OPENAI_API_KEY' } },
    { id: 'platform', name: 'Platform', roles: { stt: platform, tts: platform, conversation: platform } },
    // Listed only where the host can run its models.
    ...(state.localOffered ? [localView()] : []),
  ]
}

function localView(): VoiceConnectionView {
  const installed = (id: string) => state.localInstalled.includes(id)
  const model = (id: string, role: 'stt' | 'tts', label: string): VoiceModelView => ({
    id, role, label, installed: installed(id), description: '', downloadBytes: 1, installedBytes: 1, languageSummary: 'English', license: { name: 'License', url: 'https://example.com' },
  })
  const models = [model('nemotron-en', 'stt', 'Nemotron Speech (English)'), model('pocket-tts', 'tts', 'Pocket TTS')]
  const ready = (role: 'stt' | 'tts'): VoiceAvailability => models.some(entry => entry.role === role && entry.installed) ? { ready: true } : { ready: false, reason: 'Download a model' }
  return {
    id: 'local', name: 'Local',
    roles: { stt: ready('stt'), tts: ready('tts') },
    models: { models, downloads: [], sttModel: installed('nemotron-en') ? 'nemotron-en' : null, runtime: 'Runs on the CPU.' },
  }
}
const useSettingsCalls: ({ enabled?: boolean } | undefined)[] = []

vi.mock('@renderer/context/user-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@renderer/context/user-context')>()),
  useUser: () => ({ isAuthMode: state.isAuthMode, isAdmin: state.isAdmin }),
}))
vi.mock('@renderer/hooks/use-settings', () => ({
  useSettings: (options?: { enabled?: boolean }) => {
    useSettingsCalls.push(options)
    if (options?.enabled === false) return { data: undefined, isLoading: false }
    return {
      data: {
        // Unless a test routes each role, every role is on the one provider it names.
        voice: { routing: state.routing ?? oneProvider(state.sttProvider) },
      },
      isLoading: false,
    }
  },
  useUpdateSettings: () => ({ mutate: updateSettings, mutateAsync: updateSettings }),
}))
vi.mock('@renderer/hooks/use-user-settings', () => ({
  useUserSettings: () => ({ data: { voice: state.userVoice }, isLoading: false }),
  useUpdateUserSettings: () => ({ mutate: updateUserSettings }),
}))
vi.mock('@renderer/hooks/use-voice-input', () => ({
  useIsTtsConfigured: () => state.ttsConfigured,
  useVoiceConversationEngine: () => (state.sttProvider === 'openai' || state.sttProvider === 'platform') ? 'openai-live' : state.ttsConfigured ? 'chained' : null,
  // What the member-readable endpoint reports: the provider's voices and the
  // deployment default among them.
  useTtsVoices: () => ({ voices: (state.sttProvider === 'openai' || state.sttProvider === 'platform') ? OPENAI_TTS_VOICES : VOICES, defaultVoice: state.defaultVoice ?? ((state.sttProvider === 'openai' || state.sttProvider === 'platform') ? 'marin' : 'aura-2-thalia-en') }),
  useVoiceInput: () => ({ state: 'idle', isRecording: false, isConnecting: false, isFinalizing: false, error: null, clearError: vi.fn(), isSupported: false, analyserRef: { current: null }, startRecording: vi.fn(), stopRecording: vi.fn() }),
}))
const readAloudRestart = vi.fn()
const resetConnection = vi.fn()
vi.mock('@renderer/lib/voice/services/read-aloud', () => ({
  readAloud: { restart: () => readAloudRestart(), resetConnection: () => resetConnection() },
}))
vi.mock('@renderer/hooks/use-read-aloud', () => ({
  useReadAloud: () => ({ status: 'idle', isActive: false, toggle: vi.fn(), error: null }),
}))
vi.mock('@renderer/hooks/use-user-music', () => ({
  userMusicSupported: () => state.userMusicSupported,
}))
vi.mock('@renderer/hooks/use-voice-connections', () => ({
  useVoiceConnections: ({ enabled }: { enabled?: boolean } = {}) => ({ data: enabled ? { connections: connectionViews() } : undefined }),
  useSaveVoiceConnection: () => ({ mutate: saveConnection, mutateAsync: saveConnection, isPending: false, error: null }),
}))
vi.mock('./voice-connection-models', () => ({
  VoiceConnectionModels: () => <div data-testid="local-voice-model-list" />,
}))
vi.mock('@renderer/components/ui/voice-input-button', () => ({
  VoiceInputButton: () => null,
  VoiceInputError: () => null,
}))

const connection = (provider: string) => screen.getByTestId(`voice-connection-${provider}`)
/** Folds a connection's section open, or shut again. */
function toggleConnection(provider: string) {
  const section = connection(provider)
  fireEvent.click(within(section).getAllByRole('button')[0])
  return section
}

describe('VoiceTab', () => {
  beforeEach(() => {
    state.routing = undefined
    state.isAuthMode = false
    state.isAdmin = true
    state.ttsConfigured = true
    state.sttProvider = 'deepgram'
    state.defaultVoice = undefined
    state.userVoice = undefined
    state.platformConnected = false
    state.openaiConfigured = true
    state.localOffered = false
    state.localInstalled = []
    updateSettings.mockReset()
    updateUserSettings.mockReset()
    saveConnection.mockReset()
    resetConnection.mockReset()
    readAloudRestart.mockReset()
    useSettingsCalls.length = 0
  })

  it.each(['Speech-to-text', 'Text-to-speech', 'Voice mode'])('shows missing connections and disables unavailable %s options', (label) => {
    state.routing = { stt: null, tts: null, conversation: null }
    state.openaiConfigured = false
    renderWithProviders(<VoiceTab />)
    // Nothing is in use, so every connection is folded, its header saying how it stands.
    expect(connection('openai')).toHaveTextContent('No API key')
    expect(connection('deepgram')).toHaveTextContent('API key saved')
    expect(connection('platform')).toHaveTextContent('Sign in required')
    expect(screen.queryByLabelText('API key')).toBeNull()
    expect(within(toggleConnection('openai')).getByLabelText('API key')).toBeEnabled()
    expect(within(toggleConnection('platform')).getByRole('button', { name: 'Account settings' })).toBeEnabled()
    fireEvent.click(screen.getByLabelText(label))
    const openai = screen.getByRole('option', { name: /OpenAI.*Requires API key/ })
    expect(openai).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('option', { name: /Platform.*Sign in required/ })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('option', { name: 'Off' })).not.toHaveAttribute('aria-disabled', 'true')
    if (label === 'Voice mode') {
      expect(screen.getByRole('option', { name: /Chained.*Choose both/ })).toHaveAttribute('aria-disabled', 'true')
    }
    fireEvent.click(openai)
    expect(updateSettings).not.toHaveBeenCalled()
  })

  it('preserves a selected provider after its key is removed and disables dependent calls', () => {
    state.routing = { stt: 'openai', tts: 'deepgram', conversation: 'chained' }
    state.openaiConfigured = false
    renderWithProviders(<VoiceTab />)
    expect(screen.getByLabelText('Speech-to-text')).toHaveTextContent('OpenAI')
    expect(screen.getByText('Requires API key')).toBeVisible()
    // The connection in use that cannot serve opens by itself, at its key.
    expect(connection('openai')).toHaveTextContent('No API key')
    expect(within(connection('openai')).getByLabelText('API key')).toBeVisible()
    expect(within(connection('deepgram')).queryByLabelText('API key')).toBeNull()
    expect(screen.queryByText('Test')).toBeNull()
    fireEvent.click(screen.getByLabelText('Voice mode'))
    expect(screen.getByRole('option', { name: /Chained.*Connect both/ })).toHaveAttribute('aria-disabled', 'true')
    expect(updateSettings).not.toHaveBeenCalled()
  })

  it('edits one route at a time, shares keys and only offers native Live providers or chained', () => {
    state.routing = { stt: 'deepgram', tts: 'openai', conversation: 'openai' }
    renderWithProviders(<VoiceTab />)
    expect(screen.getByLabelText('Speech-to-text')).toHaveTextContent('Deepgram')
    expect(screen.getByLabelText('Text-to-speech')).toHaveTextContent('OpenAI')
    // Each connection's header names the roles it serves.
    expect(within(connection('deepgram')).getByText('Speech-to-text')).toBeInTheDocument()
    expect(within(connection('openai')).getByText('Text-to-speech')).toBeInTheDocument()
    expect(within(connection('openai')).getByText('Voice mode')).toBeInTheDocument()
    expect(within(connection('platform')).queryByText('Voice mode')).toBeNull()
    fireEvent.click(screen.getByLabelText('Voice mode'))
    expect(screen.queryByRole('option', { name: /Deepgram/ })).toBeNull()
    fireEvent.click(screen.getByRole('option', { name: /Chained/ }))
    expect(updateSettings).toHaveBeenCalledWith({ voice: { routing: { conversation: 'chained' } } })
  })

  it('always offers the three role selectors, never the single provider of before', () => {
    state.routing = { stt: null, tts: null, conversation: null }
    renderWithProviders(<VoiceTab />)
    expect(screen.getByText('Providers')).toBeInTheDocument()
    expect(screen.queryByLabelText('Provider')).toBeNull()
    for (const role of ['Speech-to-text', 'Text-to-speech', 'Voice mode']) expect(screen.getByLabelText(role)).toHaveTextContent('Off')
  })

  it('drops cached speech credentials when the TTS connection changes', () => {
    state.routing = { stt: 'deepgram', tts: 'openai', conversation: 'chained' }
    renderWithProviders(<VoiceTab />)
    expect(screen.getByText(/Chained calls on iOS require Deepgram/)).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('Text-to-speech'))
    fireEvent.click(screen.getByRole('option', { name: /Deepgram/ }))
    expect(updateSettings).toHaveBeenCalledWith({ voice: { routing: { tts: 'deepgram' } } }, expect.anything())
    updateSettings.mock.calls[0][1].onSuccess()
    expect(resetConnection).toHaveBeenCalledOnce()
  })

  it('a member of a shared deployment sees only their own voice and speed', () => {
    state.isAuthMode = true
    state.isAdmin = false
    renderWithProviders(<VoiceTab />)
    expect(screen.getByTestId('personal-voice-section')).toBeInTheDocument()
    expect(screen.getByText('Your voice')).toBeInTheDocument()
    expect(screen.getByLabelText('Speed')).toBeInTheDocument()
    expect(screen.queryByLabelText('Speech-to-text')).toBeNull()
    expect(screen.queryByText('Connections')).toBeNull()
    expect(screen.queryByTestId('default-voice-setting')).toBeNull()
    expect(screen.queryByText('Test')).toBeNull()
    // The settings endpoint is admin-only: a member's tab must never request it.
    expect(useSettingsCalls.length).toBeGreaterThan(0)
    expect(useSettingsCalls.every((o) => o?.enabled === false)).toBe(true)
  })

  it('tells a member to ask an admin when speech is not set up', () => {
    state.isAuthMode = true
    state.isAdmin = false
    state.ttsConfigured = false
    renderWithProviders(<VoiceTab />)
    expect(screen.getByTestId('voice-unavailable-note')).toBeInTheDocument()
    expect(screen.queryByTestId('personal-voice-section')).toBeNull()
  })

  it('an admin of a shared deployment also gets the provider, key, and default voice', () => {
    state.isAuthMode = true
    state.isAdmin = true
    renderWithProviders(<VoiceTab />)
    expect(screen.getByTestId('personal-voice-section')).toBeInTheDocument()
    expect(screen.getByLabelText('Speech-to-text')).toBeInTheDocument()
    // The default voice is the reading connection's own setting, saved on it.
    expect(within(toggleConnection('openai')).queryByTestId('default-voice-setting')).toBeNull()
    const deepgram = toggleConnection('deepgram')
    expect(within(deepgram).getByTestId('default-voice-setting')).toBeInTheDocument()
    fireEvent.click(within(deepgram).getByLabelText('Default voice'))
    fireEvent.click(screen.getByRole('option', { name: /Luna/ }))
    expect(saveConnection).toHaveBeenCalledWith({ id: 'deepgram', save: { ttsVoice: 'aura-2-luna-en' } }, expect.anything())
    saveConnection.mock.calls[0][1].onSuccess()
    expect(readAloudRestart).toHaveBeenCalledOnce()
    expect(updateSettings).not.toHaveBeenCalled()
    expect(updateUserSettings).not.toHaveBeenCalled()
  })

  it('a local install has one person, so there is no separate default voice', () => {
    renderWithProviders(<VoiceTab />)
    expect(screen.getByText('Playback')).toBeInTheDocument()
    expect(screen.getByLabelText('Speech-to-text')).toBeInTheDocument()
    toggleConnection('deepgram')
    expect(screen.queryByTestId('default-voice-setting')).toBeNull()
  })

  it('shows the workspace default until the user picks, then their own pick and pace', () => {
    state.isAuthMode = true
    state.isAdmin = false
    state.defaultVoice = 'aura-2-zeus-en'
    const first = renderWithProviders(<VoiceTab />)
    expect(screen.getByLabelText('Voice', { selector: '#tts-voice' })).toHaveTextContent('Workspace Default (Zeus)')
    expect(screen.getByLabelText('Speed')).toHaveTextContent('Normal')
    first.unmount()

    state.userVoice = { ttsVoice: 'aura-2-luna-en', ttsSpeed: 1.2 }
    renderWithProviders(<VoiceTab />)
    expect(screen.getByLabelText('Voice', { selector: '#tts-voice' })).toHaveTextContent('Luna')
    expect(screen.getByLabelText('Speed')).toHaveTextContent('1.2×')
  })

  it('picking the workspace default again unsets the personal voice', () => {
    state.isAuthMode = true
    state.isAdmin = false
    state.defaultVoice = 'aura-2-zeus-en'
    state.userVoice = { ttsVoice: 'aura-2-luna-en' }
    renderWithProviders(<VoiceTab />)
    fireEvent.click(screen.getByLabelText('Voice', { selector: '#tts-voice' }))
    fireEvent.click(screen.getByRole('option', { name: /Workspace Default \(Zeus\)/ }))
    expect(updateUserSettings).toHaveBeenCalledWith({ voice: { ttsVoice: null } }, expect.anything())
  })

  it('describes Platform as OpenAI voice through the platform connection', () => {
    state.sttProvider = 'platform'
    state.platformConnected = true
    renderWithProviders(<VoiceTab />)
    fireEvent.click(screen.getByLabelText('Speech-to-text'))
    expect(screen.getByRole('option', { name: /Platform/ })).toHaveTextContent('GPT-4o Mini Transcribe')
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    fireEvent.click(screen.getByLabelText('Voice mode'))
    expect(screen.getByRole('option', { name: /Platform/ })).toHaveTextContent('GPT-Live')
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(connection('platform')).toHaveTextContent('Connected')
    // Platform signs in under Account: its section explains itself, with no key field.
    const platform = toggleConnection('platform')
    expect(within(platform).getByText(/Uses OpenAI voice via your platform connection/)).toBeInTheDocument()
    expect(within(platform).getByText(/No API key required/)).toBeInTheDocument()
    expect(within(platform).queryByLabelText('API key')).toBeNull()
  })

  it('saves a key on its connection, which checks it, and says why one is refused', async () => {
    state.routing = { stt: 'deepgram', tts: 'openai', conversation: 'chained' }
    renderWithProviders(<VoiceTab />)
    saveConnection.mockRejectedValueOnce(new Error('Invalid API key'))
    const deepgram = toggleConnection('deepgram')
    fireEvent.change(within(deepgram).getByLabelText('API key'), { target: { value: 'dg-wrong' } })
    fireEvent.click(within(deepgram).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(deepgram).toHaveTextContent('Invalid API key'))
    expect(saveConnection).toHaveBeenCalledWith({ id: 'deepgram', save: { apiKey: 'dg-wrong' } })

    saveConnection.mockResolvedValue({})
    fireEvent.change(within(deepgram).getByLabelText('API key'), { target: { value: 'dg-new' } })
    fireEvent.click(within(deepgram).getByRole('button', { name: 'Save' }))
    expect(await within(deepgram).findByText('API key is valid and has been saved.')).toBeInTheDocument()
    // Deepgram does not read aloud here, so the reader keeps its credentials.
    expect(resetConnection).not.toHaveBeenCalled()

    const openai = toggleConnection('openai')
    fireEvent.change(within(openai).getByLabelText('API key'), { target: { value: 'sk-new' } })
    fireEvent.click(within(openai).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(saveConnection).toHaveBeenCalledWith({ id: 'openai', save: { apiKey: 'sk-new' } }))
    await waitFor(() => expect(resetConnection).toHaveBeenCalledOnce())
  })

  it('removes a saved key through its connection', async () => {
    saveConnection.mockResolvedValue({})
    renderWithProviders(<VoiceTab />)
    fireEvent.click(within(toggleConnection('deepgram')).getByRole('button', { name: 'Remove saved key' }))
    await waitFor(() => expect(saveConnection).toHaveBeenCalledWith({ id: 'deepgram', save: { apiKey: null } }))
    expect(updateSettings).not.toHaveBeenCalled()
  })

  it('offers OpenAI read-aloud voices while explaining the separate Live voice', () => {
    state.sttProvider = 'openai'
    renderWithProviders(<VoiceTab />)
    expect(screen.getByLabelText('Voice', { selector: '#tts-voice' })).toHaveTextContent('Marin')
    expect(screen.getByLabelText('Speed')).toHaveTextContent('Normal')
    expect(screen.getByText(/Conversation voice uses OpenAI Live with the Marin voice/)).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('Voice', { selector: '#tts-voice' }))
    fireEvent.click(screen.getByRole('option', { name: /Cedar/ }))
    expect(updateUserSettings).toHaveBeenCalledWith({ voice: { ttsVoice: 'cedar' } }, expect.anything())
  })

  it('a local install offers no workspace default: there is nobody else to follow', () => {
    renderWithProviders(<VoiceTab />)
    expect(screen.getByLabelText('Voice', { selector: '#tts-voice' })).toHaveTextContent('Thalia')
    fireEvent.click(screen.getByLabelText('Voice', { selector: '#tts-voice' }))
    expect(screen.queryByRole('option', { name: /Workspace Default/ })).toBeNull()
  })

  it('the hold sound is on until turned off, and the choice is the person\'s own', () => {
    renderWithProviders(<VoiceTab />)
    const toggle = screen.getByLabelText('Hold sound in voice mode')
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(toggle)
    expect(updateUserSettings).toHaveBeenCalledWith({ voice: { holdSound: false } })
  })

  it('a muted hold sound shows as off', () => {
    state.userVoice = { holdSound: false }
    renderWithProviders(<VoiceTab />)
    expect(screen.getByLabelText('Hold sound in voice mode')).toHaveAttribute('aria-checked', 'false')
  })

  it('offers the person\'s own music as the hold sound where the window can reach a player', () => {
    renderWithProviders(<VoiceTab />)
    const toggle = screen.getByLabelText('Use my music as the hold sound')
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(toggle)
    expect(updateUserSettings).toHaveBeenCalledWith({ voice: { userMusic: false } })
  })

  it('the music choice stands on its own: a muted hold sound still lets voice mode pause the player', () => {
    state.userVoice = { holdSound: false, userMusic: false }
    renderWithProviders(<VoiceTab />)
    const toggle = screen.getByLabelText('Use my music as the hold sound')
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    expect(toggle).toBeEnabled()
  })

  it('does not mention music where there is no player to reach', () => {
    state.userMusicSupported = false
    renderWithProviders(<VoiceTab />)
    expect(screen.queryByLabelText('Use my music as the hold sound')).toBeNull()
    state.userMusicSupported = true
  })

  it('a saved speed reaches the reader, which drops its cached credentials', () => {
    state.userVoice = { ttsSpeed: 1.2 }
    renderWithProviders(<VoiceTab />)
    fireEvent.click(screen.getByLabelText('Speed'))
    fireEvent.click(screen.getByRole('option', { name: 'Normal' }))
    expect(updateUserSettings).toHaveBeenLastCalledWith({ voice: { ttsSpeed: 1 } }, expect.objectContaining({ onSuccess: expect.any(Function) }))
    expect(readAloudRestart).not.toHaveBeenCalled()
    updateUserSettings.mock.calls.at(-1)?.[1].onSuccess()
    expect(readAloudRestart).toHaveBeenCalledTimes(1)
  })

  it('a speed off the preset list still renders readably', () => {
    state.userVoice = { ttsSpeed: 1.05 }
    renderWithProviders(<VoiceTab />)
    expect(screen.getByLabelText('Speed')).toHaveTextContent('1.05×')
  })

  it('a stored pick the provider no longer offers reads as no pick', () => {
    state.isAuthMode = true
    state.isAdmin = false
    state.defaultVoice = 'aura-2-zeus-en'
    state.userVoice = { ttsVoice: 'aura-retired-en' }
    renderWithProviders(<VoiceTab />)
    expect(screen.getByLabelText('Voice', { selector: '#tts-voice' })).toHaveTextContent('Workspace Default (Zeus)')
  })

  it('writes the personal pick to user settings, not the deployment settings', () => {
    renderWithProviders(<VoiceTab />)
    fireEvent.click(screen.getByLabelText('Voice', { selector: '#tts-voice' }))
    fireEvent.click(screen.getByRole('option', { name: /Luna/ }))
    expect(updateUserSettings).toHaveBeenCalledWith({ voice: { ttsVoice: 'aura-2-luna-en' } }, expect.anything())
    expect(updateSettings).not.toHaveBeenCalled()
  })

  it('offers Local only where the host lists it', () => {
    state.routing = { stt: 'deepgram', tts: 'deepgram', conversation: 'chained' }
    renderWithProviders(<VoiceTab />)
    expect(screen.queryByTestId('voice-connection-local')).toBeNull()
    fireEvent.click(screen.getByLabelText('Speech-to-text'))
    expect(screen.getByRole('option', { name: /Local.*Not available on this server/ })).toHaveAttribute('aria-disabled', 'true')
  })

  it('makes Local available per role, as the host reports it', () => {
    state.localOffered = true
    state.localInstalled = ['nemotron-en']
    state.routing = { stt: 'local', tts: 'local', conversation: null }
    renderWithProviders(<VoiceTab />)
    expect(screen.getByText('Download a model')).toBeVisible()
    fireEvent.click(screen.getByLabelText('Speech-to-text'))
    expect(screen.getByRole('option', { name: /Local.*Nemotron/ })).not.toHaveAttribute('aria-disabled', 'true')
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    fireEvent.click(screen.getByLabelText('Text-to-speech'))
    expect(screen.getByRole('option', { name: /Local.*Download a model/ })).toHaveAttribute('aria-disabled', 'true')
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    fireEvent.click(screen.getByLabelText('Voice mode'))
    expect(screen.getByRole('option', { name: /Chained.*Connect both/ })).toHaveAttribute('aria-disabled', 'true')
  })

  it('folds Local\'s models into its own section, which opens by itself only when Local cannot serve', () => {
    state.localOffered = true
    state.localInstalled = ['nemotron-en', 'pocket-tts']
    state.routing = { stt: 'deepgram', tts: 'local', conversation: 'chained' }
    const { unmount } = renderWithProviders(<VoiceTab />)
    expect(connection('local')).toHaveTextContent('Downloaded: Nemotron Speech (English), Pocket TTS')
    expect(within(connection('local')).getByText('Text-to-speech')).toBeInTheDocument()
    expect(screen.queryByTestId('local-voice-model-list')).toBeNull()
    expect(within(toggleConnection('local')).getByTestId('local-voice-model-list')).toBeVisible()
    // No key field: the host reports no credential for it.
    expect(within(connection('local')).queryByLabelText('API key')).toBeNull()
    toggleConnection('local')
    expect(screen.queryByTestId('local-voice-model-list')).toBeNull()
    unmount()

    // Its text-to-speech model is gone: the section opens, where one can be downloaded.
    state.localInstalled = ['nemotron-en']
    renderWithProviders(<VoiceTab />)
    expect(within(connection('local')).getByTestId('local-voice-model-list')).toBeVisible()
  })
})
