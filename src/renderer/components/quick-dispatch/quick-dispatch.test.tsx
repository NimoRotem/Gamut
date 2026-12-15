// @vitest-environment jsdom
import { render as renderBare, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import userEvent from '@testing-library/user-event'

// QuickDispatch wires the reused composer to the launcher's window IPC. These
// tests exercise its OWN logic — default-agent selection, the Enter handler, and
// the dock-drop / reset effects — by mocking the composer + data hooks so we can
// spy on the calls it makes.

// --- controllable mock state (hoisted so the vi.mock factories can read it) ---
const state = vi.hoisted(() => ({
  agents: [] as { slug: string; name: string; lastActivityAt?: string }[],
  speed: 'normal',
  glass: false,
  computerUse: true,
  experimentOn: false,
  autoAgentOn: false,
  decisionModelConfigured: true,
  suggestion: { agentSlug: null as string | null, deciding: false, pending: false },
  suggestAsked: null as { path: string; text: Record<string, string>; enabled: boolean } | null,
  refreshUserSettings: vi.fn(),
  auto: undefined as Record<string, unknown> | undefined,
  judge: { tier: null as string | null, deciding: false, decide: async () => null },
  judged: null as { agentSlug: string; attachments: string[]; hold?: boolean } | null,
  modelOptions: null as Record<string, unknown> | null,
}))

const composerMock = vi.hoisted(() => ({
  message: '',
  attachments: [] as unknown[],
  isUploading: false,
  canSubmit: true,
  uploadError: null as string | null,
  setMessage: vi.fn(),
  addFiles: vi.fn(),
  clearAttachments: vi.fn(),
  removeAttachment: vi.fn(),
  handleSubmit: vi.fn((e?: { preventDefault?: () => void }) => e?.preventDefault?.()),
  retryAttachment: vi.fn(),
  handlePaste: vi.fn(),
  handleFileSelect: vi.fn(),
  handleFolderSelect: vi.fn(),
  clearUploadError: vi.fn(),
  voiceInput: {
    isRecording: false,
    isConnecting: false,
    isFinalizing: false,
    error: null,
    startRecording: vi.fn(),
    stopRecording: vi.fn(),
    clearError: vi.fn(),
  },
  mountDialog: { open: false, onChoice: vi.fn(), folderName: undefined },
  dragHandlers: { onDrop: vi.fn() },
  potentialSecrets: [] as unknown[],
}))

const createSessionMock = vi.hoisted(() => ({
  mutateAsync: vi.fn().mockResolvedValue({ id: 'sess-1' }),
  isPending: false,
}))

// Captures the options QuickDispatch passes to useMessageComposer.
const composerOptionsSpy = vi.hoisted(() => ({ value: null as Record<string, unknown> | null }))

vi.mock('@renderer/hooks/use-auto-model-tier', () => ({
  useAutoModelTier: (args: { agentSlug: string; attachments: string[] }) => {
    state.judged = args
    return state.judge
  },
}))
vi.mock('@renderer/hooks/use-experiment', () => ({
  useExperiment: (id: string) => (id === 'auto-model' && state.experimentOn) || (id === 'dispatch-auto-agent' && state.autoAgentOn),
}))
vi.mock('@renderer/hooks/use-settings', () => ({ useModelSettings: () => ({ data: { decisionModelConfigured: state.decisionModelConfigured } }) }))
// Like the real one: nothing is said while it is off.
vi.mock('@renderer/hooks/use-agent-suggestion', () => ({
  SUGGEST_AGENT_MIN_WORDS: 4,
  useAgentSuggestion: (path: string, text: Record<string, string>, enabled: boolean) => {
    state.suggestAsked = { path, text, enabled }
    return enabled ? state.suggestion : { agentSlug: null, deciding: false, pending: false }
  },
}))
vi.mock('@renderer/hooks/use-user-settings', () => ({ useRefreshUserSettings: () => state.refreshUserSettings }))
vi.mock('@renderer/hooks/use-agents', () => ({ useAgents: () => ({ data: state.agents }) }))
vi.mock('./launcher-glass', () => ({ launcherHasGlass: () => state.glass }))
vi.mock('@renderer/lib/capabilities', () => ({ offersLauncherComputerUse: () => state.computerUse }))
vi.mock('@renderer/hooks/use-sessions', () => ({ useCreateSession: () => createSessionMock }))
vi.mock('@renderer/hooks/use-agent-preferences', () => ({
  useAgentPreferences: () => ({ data: undefined, isFetched: true }),
}))
vi.mock('@renderer/hooks/use-message-composer', () => ({
  useMessageComposer: (options: Record<string, unknown>) => {
    composerOptionsSpy.value = options
    return composerMock
  },
}))
vi.mock('@renderer/hooks/use-voice-input', () => ({
  useIsVoiceConfigured: () => true,
  useVoiceInput: () => ({}),
}))
vi.mock('@renderer/components/messages/composer-options', () => ({
  useComposerOptions: (options: Record<string, unknown>) => (state.modelOptions = options) && ({
    model: 'sonnet',
    auto: state.auto,
    effort: 'high',
    speed: state.speed,
    catalog: [{ family: 'sonnet', isLatest: true, label: 'Sonnet', icon: 'sonnet', supportedEfforts: ['low', 'high'] }],
    setModel: vi.fn(),
    setEffort: vi.fn(),
    toRuntimeOptions: () => ({}),
    markSubmitted: vi.fn(),
  }),
  findCatalogModel: () => ({ label: 'Sonnet', icon: 'sonnet' }),
}))

// The inline menus + heavy children pull in their own deps; stub them since these
// tests never open a menu. EFFORT_LABELS must stay a real map (read in the footer).
vi.mock('./quick-dispatch-menus', () => ({
  AgentMenu: ({ agents, onSelect }: { agents: { slug: string; name: string }[]; onSelect: (slug: string) => void }) =>
    agents.map((a) => <button key={a.slug} onClick={() => onSelect(a.slug)}>{`Choose ${a.name}`}</button>),
  AttachMenu: () => null,
  ModelEffortMenu: () => null,
  EFFORT_LABELS: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max' },
}))
// Chips carry the name the launcher finds the screenshot's chip by.
vi.mock('@renderer/components/messages/attachment-preview', () => ({
  AttachmentPreview: ({ attachments }: { attachments: { id: string; file: File }[] }) =>
    attachments.map((a) => <div key={a.id} data-testid="attachment-preview" data-attachment-name={a.file.name} />),
}))
vi.mock('@renderer/components/ui/voice-input-button', () => ({ VoiceInputButton: () => null, VoiceInputError: () => null }))
vi.mock('@renderer/components/ui/upload-error', () => ({
  UploadError: ({ error }: { error: string | null }) => (error ? <div data-testid="upload-error">{error}</div> : null),
}))
vi.mock('@renderer/components/ui/mount-choice-dialog', () => ({ MountChoiceDialog: () => null }))
vi.mock('@renderer/components/ui/model-icon', () => ({ ModelIcon: () => null }))
vi.mock('@renderer/lib/api', () => ({ apiFetch: vi.fn() }))
vi.mock('@renderer/lib/upload', () => ({ uploadFileChunked: vi.fn() }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

import { _resetApiTargetForTest, setActiveTarget } from '@renderer/lib/api-target'
import { uploadFileChunked } from '@renderer/lib/upload'
import { QuickDispatch } from './quick-dispatch'
import { DraftsProvider } from '@renderer/context/drafts-context'

// The launcher's own window mounts it under the drafts store (quick-dispatch-app.tsx), where its composer keeps its draft.
const render = (ui: React.ReactElement) => renderBare(ui, { wrapper: DraftsProvider })

const SCREENSHOT = 'Screenshot 2026-11-02 at 14.03.22.png'

/** Install a window.electronAPI stub; returns captured main→renderer callbacks. */
function installElectronAPI(overrides: Record<string, unknown> = {}) {
  const listeners: Record<string, () => void> = {}
  const capture = (key: string) =>
    vi.fn((cb: () => void) => {
      listeners[key] = cb
      return vi.fn()
    })
  window.electronAPI = {
    onQuickDispatchShown: capture('shown'),
    onQuickDispatchToggleDictation: capture('toggleDictation'),
    onQuickDispatchAttachPending: capture('attachPending'),
    onQuickDispatchReset: capture('reset'),
    onQuickDispatchCaptureLanded: capture('captureLanded'),
    quickDispatchCaptureScreen: vi.fn().mockResolvedValue({ ok: true, png: new Uint8Array([1, 2, 3]), name: SCREENSHOT }),
    quickDispatchCaptureTarget: vi.fn(),
    quickDispatchDrainAttach: vi.fn().mockResolvedValue([]),
    readLocalFile: vi.fn(),
    quickDispatchDispatched: vi.fn(),
    quickDispatchClose: vi.fn(),
    quickDispatchResize: vi.fn(),
    quickDispatchSetModal: vi.fn(),
    quickDispatchOpenSettings: vi.fn(),
    quickDispatchDragStart: vi.fn(),
    quickDispatchDragMove: vi.fn(),
    quickDispatchDragEnd: vi.fn(),
    getRecentFiles: vi.fn().mockResolvedValue([]),
    ...overrides,
  } as unknown as typeof window.electronAPI
  return listeners
}

beforeEach(() => {
  vi.clearAllMocks()
  // Reset controllable state to defaults.
  state.agents = [{ slug: 'a1', name: 'Agent One', lastActivityAt: '2024-01-01T00:00:00Z' }]
  state.speed = 'normal'
  state.computerUse = true
  state.experimentOn = false
  state.autoAgentOn = false
  state.decisionModelConfigured = true
  state.suggestion = { agentSlug: null, deciding: false, pending: false }
  state.auto = undefined
  state.judge = { tier: null, deciding: false, decide: async () => null }
  composerMock.message = ''
  composerMock.attachments = []
  composerMock.potentialSecrets = []
  // Attaching shows the chip on the next render, as the real composer does.
  composerMock.addFiles.mockImplementation((files: { file: File }[]) => {
    composerMock.attachments = [
      ...composerMock.attachments,
      ...files.map(({ file }) => ({ type: 'file', id: `att-${file.name}`, file })),
    ]
  })
  composerMock.isUploading = false
  composerMock.canSubmit = true
  composerMock.uploadError = null
  composerMock.voiceInput.isRecording = false
  composerMock.voiceInput.isConnecting = false
  composerMock.voiceInput.isFinalizing = false
})

afterEach(() => {
  cleanup()
  delete (window as { electronAPI?: unknown }).electronAPI
})

describe('QuickDispatch', () => {
  it('shows a non-normal speed on the model button, as the composer does', () => {
    state.speed = 'fast'
    installElectronAPI()
    render(<QuickDispatch />)
    expect(screen.getByTestId('composer-options-trigger')).toHaveTextContent('High · Fast')
  })

  it('defaults to the most-recently-active agent', async () => {
    state.agents = [
      { slug: 'old', name: 'Older', lastActivityAt: '2024-01-01T00:00:00Z' },
      { slug: 'new', name: 'Newest', lastActivityAt: '2024-03-01T00:00:00Z' },
      { slug: 'mid', name: 'Middle', lastActivityAt: '2024-02-01T00:00:00Z' },
    ]
    installElectronAPI()
    render(<QuickDispatch />)

    // The default-agent effect runs after mount; the footer trigger reflects it.
    await waitFor(() =>
      expect(screen.getByTestId('quick-dispatch-agent-trigger')).toHaveTextContent('Newest'),
    )
    expect(screen.getByTestId('quick-dispatch-input')).toHaveAttribute('placeholder', 'Dispatch Newest…')
  })

  it('dispatches on Enter but inserts a newline on Shift+Enter', async () => {
    installElectronAPI()
    render(<QuickDispatch />)
    await waitFor(() =>
      expect(screen.getByTestId('quick-dispatch-agent-trigger')).toHaveTextContent('Agent One'),
    )
    const input = screen.getByTestId('quick-dispatch-input')

    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(composerMock.handleSubmit).not.toHaveBeenCalled()

    fireEvent.keyDown(input, { key: 'Enter' })
    expect(composerMock.handleSubmit).toHaveBeenCalledTimes(1)
  })

  it('does not dispatch on Enter when canSubmit is false', async () => {
    composerMock.canSubmit = false
    installElectronAPI()
    render(<QuickDispatch />)
    await waitFor(() =>
      expect(screen.getByTestId('quick-dispatch-agent-trigger')).toHaveTextContent('Agent One'),
    )
    fireEvent.keyDown(screen.getByTestId('quick-dispatch-input'), { key: 'Enter' })
    expect(composerMock.handleSubmit).not.toHaveBeenCalled()
  })

  it('live-renders Markdown and keeps Markdown in composer state', async () => {
    const user = userEvent.setup()
    installElectronAPI()
    render(<QuickDispatch />)
    const input = await screen.findByTestId('quick-dispatch-input')

    await user.type(input, '**important**')

    expect(input.querySelector('strong')).toHaveTextContent('important')
    expect(composerMock.setMessage).toHaveBeenLastCalledWith('**important**')
  })

  it('dispatches with Cmd+Enter from inside a rich list', async () => {
    const user = userEvent.setup()
    installElectronAPI()
    render(<QuickDispatch />)
    const input = await screen.findByTestId('quick-dispatch-input')

    await user.type(input, '- item')
    expect(input.querySelector('li')).toHaveTextContent('item')
    composerMock.handleSubmit.mockClear()
    await user.keyboard('{Meta>}{Enter}{/Meta}')

    expect(composerMock.handleSubmit).toHaveBeenCalledTimes(1)
  })

  it('focuses and selects all rich content when the launcher is shown again', async () => {
    composerMock.message = '**important**'
    const listeners = installElectronAPI()
    render(<QuickDispatch />)
    const input = await screen.findByTestId('quick-dispatch-input')
    await waitFor(() => expect(listeners.shown).toBeTypeOf('function'))

    act(() => listeners.shown())

    expect(document.activeElement).toBe(input)
    expect(window.getSelection()?.toString()).toBe('important')
  })

  it('keeps the typed message in the input until the dispatch completes', () => {
    installElectronAPI()
    render(<QuickDispatch />)
    // Without this the composer clears the text up front, so it vanishes while
    // the send spinner is showing.
    expect(composerOptionsSpy.value?.keepMessageUntilComplete).toBe(true)
  })

  it('clears attachments when the window is hidden (reset)', async () => {
    const listeners = installElectronAPI()
    render(<QuickDispatch />)
    await waitFor(() => expect(listeners.reset).toBeTypeOf('function'))

    act(() => listeners.reset())

    expect(composerMock.clearAttachments).toHaveBeenCalledTimes(1)
  })

  it('stops in-flight dictation and clears its error on reset', async () => {
    composerMock.voiceInput.isRecording = true
    const listeners = installElectronAPI()
    render(<QuickDispatch />)
    await waitFor(() => expect(listeners.reset).toBeTypeOf('function'))

    act(() => listeners.reset())

    expect(composerMock.voiceInput.stopRecording).toHaveBeenCalledTimes(1)
    expect(composerMock.voiceInput.clearError).toHaveBeenCalledTimes(1)
  })

  it('does not call stopRecording on reset when not dictating', async () => {
    const listeners = installElectronAPI()
    render(<QuickDispatch />)
    await waitFor(() => expect(listeners.reset).toBeTypeOf('function'))

    act(() => listeners.reset())

    expect(composerMock.voiceInput.stopRecording).not.toHaveBeenCalled()
    expect(composerMock.voiceInput.clearError).toHaveBeenCalledTimes(1)
  })

  it('drains and attaches a dock-dropped file on mount', async () => {
    installElectronAPI({
      quickDispatchDrainAttach: vi.fn().mockResolvedValue(['/tmp/dropped.txt']),
      readLocalFile: vi.fn().mockResolvedValue({
        buffer: new ArrayBuffer(3),
        name: 'dropped.txt',
        type: 'text/plain',
      }),
    })
    render(<QuickDispatch />)

    await waitFor(() => expect(composerMock.addFiles).toHaveBeenCalledTimes(1))
    const attached = composerMock.addFiles.mock.calls[0][0] as { file: File }[]
    expect(attached[0].file.name).toBe('dropped.txt')
  })

  it('also drains when the attach-pending ping fires (already-open case)', async () => {
    const drain = vi.fn().mockResolvedValue([])
    const listeners = installElectronAPI({ quickDispatchDrainAttach: drain })
    render(<QuickDispatch />)
    await waitFor(() => expect(drain).toHaveBeenCalledTimes(1)) // mount drain

    await act(async () => {
      listeners.attachPending()
    })
    expect(drain).toHaveBeenCalledTimes(2) // ping drain
  })

  it('does not post to a blank agent before the list loads', async () => {
    state.agents = []
    installElectronAPI()
    render(<QuickDispatch />)
    const uploadFile = composerOptionsSpy.value?.uploadFile as (args: { file: File }) => Promise<unknown>
    await expect(uploadFile({ file: new File(['x'], 'a.txt') })).rejects.toThrow('No agent selected')
    expect(uploadFileChunked).not.toHaveBeenCalled()
  })
})

describe('computer-use toggle', () => {
  const toggle = () => screen.getByTestId('quick-dispatch-computer-use')
  const submit = (content: string) => (composerOptionsSpy.value?.onSubmit as (c: string) => Promise<void>)(content)

  async function renderAndTurnOn(overrides: Record<string, unknown> = {}) {
    const listeners = installElectronAPI(overrides)
    render(<QuickDispatch />)
    await waitFor(() => expect(screen.getByTestId('quick-dispatch-agent-trigger')).toHaveTextContent('Agent One'))
    await act(async () => {
      fireEvent.click(toggle())
    })
    return listeners
  }

  it('is not offered where the launcher cannot use this computer', () => {
    state.computerUse = false
    installElectronAPI()
    render(<QuickDispatch />)
    expect(screen.queryByTestId('quick-dispatch-computer-use')).not.toBeInTheDocument()
  })

  it('attaches a screenshot and hides its chip until the shutter lands on it', async () => {
    const listeners = await renderAndTurnOn()

    expect(toggle()).toHaveAttribute('aria-pressed', 'true')
    expect(window.electronAPI?.quickDispatchCaptureScreen).toHaveBeenCalledTimes(1)
    const [[attached]] = composerMock.addFiles.mock.calls as [[{ file: File }[]]]
    expect(attached[0].file).toMatchObject({ name: SCREENSHOT, type: 'image/png' })
    expect(screen.getByTestId('quick-dispatch-input')).toHaveAttribute('placeholder', 'What should Agent One do on your screen?')

    // The chip's place goes to main, and the chip waits under the flying picture.
    const chip = screen.getByTestId('attachment-preview')
    expect(window.electronAPI?.quickDispatchCaptureTarget).toHaveBeenCalledWith(expect.objectContaining({ width: expect.any(Number) }))
    expect(chip.style.opacity).toBe('0')
    act(() => listeners.captureLanded())
    expect(chip.style.opacity).toBe('')
  })

  it('starts the session with computer use, telling the agent which attachment is the screen', async () => {
    await renderAndTurnOn()

    await act(async () => {
      await submit('Book this flight')
    })
    const [[args]] = createSessionMock.mutateAsync.mock.calls as [[{ message: string; computerUse?: boolean }]]
    expect(args.computerUse).toBe(true)
    expect(args.message).toMatch(/^Book this flight\n\n\[Computer use: /)
    expect(args.message).toContain(`"${SCREENSHOT}" is their screen`)
  })

  it('leaves its own screenshot out of what Auto judges, and keeps the files the person attached', async () => {
    installElectronAPI()
    composerMock.attachments = [{ type: 'file', id: 'mine', file: new File(['x'], 'contract.pdf') }]
    const view = render(<QuickDispatch />)
    fireEvent.click(screen.getByTestId('quick-dispatch-computer-use'))
    await waitFor(() => expect(composerMock.addFiles).toHaveBeenCalled())
    view.rerender(<QuickDispatch />)
    await waitFor(() => expect(screen.getAllByTestId('attachment-preview')).toHaveLength(2))
    expect(state.judged?.attachments).toEqual(['contract.pdf'])
  })

  it('turned off again, removes its screenshot and starts an ordinary session', async () => {
    await renderAndTurnOn()

    await act(async () => {
      fireEvent.click(toggle())
    })
    expect(toggle()).toHaveAttribute('aria-pressed', 'false')
    expect(composerMock.removeAttachment).toHaveBeenCalledWith(`att-${SCREENSHOT}`)

    await act(async () => {
      await submit('Book this flight')
    })
    const [[args]] = createSessionMock.mutateAsync.mock.calls as [[{ message: string; computerUse?: boolean }]]
    expect(args).not.toHaveProperty('computerUse')
    expect(args.message).toBe('Book this flight')
  })

  it('stays on without a screenshot when Screen Recording is off, and says so', async () => {
    await renderAndTurnOn({
      quickDispatchCaptureScreen: vi.fn().mockResolvedValue({ ok: false, reason: 'permission' }),
    })

    expect(toggle()).toHaveAttribute('aria-pressed', 'true')
    expect(composerMock.addFiles).not.toHaveBeenCalled()
    expect(screen.getByTestId('upload-error')).toHaveTextContent('Screen & System Audio Recording')

    await act(async () => {
      await submit('Book this flight')
    })
    const [[args]] = createSessionMock.mutateAsync.mock.calls as [[{ message: string; computerUse?: boolean }]]
    expect(args.computerUse).toBe(true)
    expect(args.message).not.toContain('is their screen')
  })

  it('drops a screenshot that arrives after the launcher was dismissed', async () => {
    let finishCapture!: (result: unknown) => void
    const listeners = installElectronAPI({
      quickDispatchCaptureScreen: vi.fn(() => new Promise((resolve) => { finishCapture = resolve })),
    })
    render(<QuickDispatch />)
    await waitFor(() => expect(listeners.reset).toBeTypeOf('function'))
    fireEvent.click(toggle())

    act(() => listeners.reset())
    await act(async () => {
      finishCapture({ ok: true, png: new Uint8Array([1]), name: SCREENSHOT })
    })

    expect(toggle()).toHaveAttribute('aria-pressed', 'false')
    expect(composerMock.addFiles).not.toHaveBeenCalled()
    expect(window.electronAPI?.quickDispatchCaptureTarget).toHaveBeenCalledWith(null)
  })
})

describe('cloud workspace marking', () => {
  // The launcher resolves the same target as the main window and can create a
  // session on the organization's Superagent from a global shortcut. The main
  // window's marker is mounted by the router, which this renderer does not have,
  // so an unmarked launcher is a dispatch to production that looks local.
  afterEach(() => {
    _resetApiTargetForTest()
  })

  function renderOn(target: 'local' | 'cloud') {
    _resetApiTargetForTest() // the global setup already settled it to 'local'
    setActiveTarget(target, null)
    installElectronAPI()
    render(<QuickDispatch />)
  }

  it('marks the panel when dispatching to the cloud workspace', () => {
    renderOn('cloud')

    expect(screen.getByTestId('quick-dispatch-cloud-mode')).toBeInTheDocument()
    expect(screen.getByText('Cloud workspace')).toBeInTheDocument()
  })

  it('shows nothing extra when dispatching locally', () => {
    renderOn('local')

    expect(screen.queryByTestId('quick-dispatch-cloud-mode')).not.toBeInTheDocument()
  })

  it('marks the panel itself, not just a label that can scroll away', () => {
    renderOn('cloud')

    expect(screen.getByTestId('quick-dispatch').className).toContain('ring-sky-500/70')
  })

  it('keeps the cloud ring on Liquid Glass, which drops only the hairline ring', () => {
    state.glass = true
    try {
      renderOn('cloud')
      const panel = screen.getByTestId('quick-dispatch')

      expect(panel.className).toContain('ring-sky-500/70')
      expect(panel.className).not.toContain('ring-foreground/10')
      expect(panel.style.borderRadius).toBe('26px')
    } finally {
      state.glass = false
    }
  })
})

describe('Auto model', () => {
  const auto = { offered: true, ready: true, fallback: 'balanced', selected: true, tier: null as string | null, setTier: vi.fn() }
  const trigger = () => screen.getByTestId('composer-options-trigger')

  it('is offered with the experiment on', () => {
    installElectronAPI()
    const { unmount } = render(<QuickDispatch />)
    expect(state.modelOptions).toMatchObject({ allowAuto: false })
    unmount()
    state.experimentOn = true
    render(<QuickDispatch />)
    expect(state.modelOptions).toMatchObject({ allowAuto: true })
  })

  it('reads Auto under the running outline, then the model under the tag', () => {
    installElectronAPI()
    state.auto = auto
    state.judge = { ...state.judge, deciding: true }
    const view = render(<QuickDispatch />)
    expect(trigger()).toHaveTextContent('Auto · High')
    expect(screen.getByTestId('deciding-outline')).toHaveAttribute('data-active', 'true')
    expect(screen.queryByTestId('composer-model-auto-selected')).not.toBeInTheDocument()

    state.auto = { ...auto, tier: 'balanced' }
    state.judge = { ...state.judge, deciding: false }
    view.rerender(<QuickDispatch />)
    expect(trigger()).toHaveTextContent('Sonnet · High')
    expect(screen.getByTestId('composer-model-auto-selected')).toHaveTextContent('Auto selected')
  })

  it('shows neither over a model picked by hand', () => {
    installElectronAPI()
    state.auto = { ...auto, selected: false, tier: 'balanced' }
    render(<QuickDispatch />)
    expect(trigger()).toHaveTextContent('Sonnet · High')
    expect(screen.queryByTestId('composer-model-auto-selected')).not.toBeInTheDocument()
  })

  it('learns of an experiment switched in the main window when it is shown again', () => {
    const listeners = installElectronAPI()
    render(<QuickDispatch />)
    expect(state.refreshUserSettings).not.toHaveBeenCalled()
    act(() => listeners.shown())
    expect(state.refreshUserSettings).toHaveBeenCalledOnce()
  })
})

describe('Auto agent', () => {
  const TEXT = 'reconcile the March invoices'
  const agentTrigger = () => screen.getByTestId('quick-dispatch-agent-trigger')
  const tag = () => screen.queryByTestId('quick-dispatch-agent-auto-selected')
  const suggests = (agentSlug: string | null) => ({ agentSlug, deciding: false, pending: false })

  /** The launcher with text typed, and a way to type on or get an answer. */
  function mount(message = TEXT) {
    const listeners = installElectronAPI()
    composerMock.message = message
    const view = render(<QuickDispatch />)
    const update = (next: { message?: string; suggestion?: typeof state.suggestion } = {}) => {
      if (next.message !== undefined) composerMock.message = next.message
      if (next.suggestion) state.suggestion = next.suggestion
      view.rerender(<QuickDispatch />)
    }
    const choose = (name: string) => {
      fireEvent.click(agentTrigger())
      fireEvent.click(screen.getByText(`Choose ${name}`))
    }
    return { listeners, update, choose }
  }

  beforeEach(() => {
    state.autoAgentOn = true
    state.agents = [
      { slug: 'sales', name: 'Sales', lastActivityAt: '2024-03-01T00:00:00Z' },
      { slug: 'finance', name: 'Finance', lastActivityAt: '2024-02-01T00:00:00Z' },
      { slug: 'ops', name: 'Ops', lastActivityAt: '2024-01-01T00:00:00Z' },
    ]
  })

  it('runs the outline while deciding, then selects the agent under the tag', () => {
    const { update } = mount()
    expect(state.suggestAsked).toEqual({ path: '/api/agent-suggestion', text: { message: TEXT }, enabled: true })
    update({ suggestion: { agentSlug: null, deciding: true, pending: true } })
    expect(agentTrigger()).toHaveTextContent('Sales')
    expect(screen.getAllByTestId('deciding-outline')[0]).toHaveAttribute('data-active', 'true')
    expect(tag()).not.toBeInTheDocument()
    expect(state.judged).toMatchObject({ agentSlug: 'sales', hold: true })

    update({ suggestion: suggests('finance') })
    expect(agentTrigger()).toHaveTextContent('Finance')
    expect(tag()).toHaveTextContent('Auto selected')
    expect(composerOptionsSpy.value).toMatchObject({ agentSlug: 'finance' })
    expect(state.judged).toMatchObject({ agentSlug: 'finance', hold: false })
  })

  it('keeps its pick while more is typed without a clear answer, and takes a clear new one', () => {
    const { update } = mount()
    update({ suggestion: suggests('finance') })
    update({ message: `${TEXT} and`, suggestion: suggests(null) })
    expect(agentTrigger()).toHaveTextContent('Finance')
    update({ message: `${TEXT} and restart the server`, suggestion: suggests('ops') })
    expect(agentTrigger()).toHaveTextContent('Ops')
    expect(tag()).toBeInTheDocument()
  })

  it('goes back to the agent it started from when the text is cleared', () => {
    const { update } = mount()
    update({ suggestion: suggests('finance') })
    update({ message: '', suggestion: suggests(null) })
    expect(agentTrigger()).toHaveTextContent('Sales')
    expect(tag()).not.toBeInTheDocument()
  })

  it('never replaces an agent chosen by hand, even the one it had picked', () => {
    const { update, choose } = mount()
    update({ suggestion: suggests('finance') })
    choose('Ops')
    expect(agentTrigger()).toHaveTextContent('Ops')
    expect(tag()).not.toBeInTheDocument()
    update({ message: `${TEXT} for the board` })
    expect(state.suggestAsked?.enabled).toBe(false)
    expect(agentTrigger()).toHaveTextContent('Ops')
  })

  it('holds a choice by hand for its message, and picks again for the next one', async () => {
    const { listeners, update, choose } = mount()
    choose('Ops')
    // Hidden and shown again with the same text: still that message.
    act(() => listeners.shown())
    update()
    expect(state.suggestAsked?.enabled).toBe(false)
    // Typed on: still that message.
    update({ message: `${TEXT} today` })
    expect(state.suggestAsked?.enabled).toBe(false)
    // Shown again and typed over: another one.
    act(() => listeners.shown())
    update({ message: 'write to the Acme team', suggestion: suggests('sales') })
    expect(state.suggestAsked?.enabled).toBe(true)
    expect(agentTrigger()).toHaveTextContent('Sales')
  })

  it('starts the next message from the agent just used, free to pick again', async () => {
    const { update, choose } = mount()
    choose('Ops')
    const submit = composerOptionsSpy.value?.onSubmit as (content: string, sent: { text: string }) => Promise<void>
    await act(() => submit(TEXT, { text: TEXT }))
    expect(createSessionMock.mutateAsync).toHaveBeenCalledWith(expect.objectContaining({ agentSlug: 'ops' }))
    update({ message: '' })
    expect(agentTrigger()).toHaveTextContent('Ops')
    update({ message: TEXT, suggestion: suggests('finance') })
    expect(agentTrigger()).toHaveTextContent('Finance')
  })

  it.each([
    ['the experiment is off', () => { state.autoAgentOn = false }],
    ['there is no decision model', () => { state.decisionModelConfigured = false }],
    ['there is one agent', () => { state.agents = state.agents.slice(0, 1) }],
    ['files are attached, which go to the agent at once', () => { composerMock.attachments = [{ type: 'file', id: 'f', file: new File(['x'], 'a.pdf') }] }],
    ['the text may hold a password', () => { composerMock.potentialSecrets = [{}] }],
  ])('asks nothing while %s', (_when, arrange) => {
    arrange()
    state.suggestion = suggests('finance')
    mount()
    expect(state.suggestAsked?.enabled).toBe(false)
    expect(agentTrigger()).toHaveTextContent('Sales')
  })

  it('does not change the agent under someone choosing one, or pick one the launcher does not list', () => {
    const { update } = mount()
    fireEvent.click(agentTrigger())
    expect(state.suggestAsked?.enabled).toBe(false)
    fireEvent.click(agentTrigger())
    update({ suggestion: suggests('deleted') })
    expect(state.suggestAsked?.enabled).toBe(true)
    expect(agentTrigger()).toHaveTextContent('Sales')
    expect(tag()).not.toBeInTheDocument()
  })
})
