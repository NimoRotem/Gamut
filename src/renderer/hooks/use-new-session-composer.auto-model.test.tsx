// @vitest-environment jsdom
// The composer, the picker's state and the judging together: only the network, the recorder and the queries around them are stood in for.
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DraftsProvider } from '@renderer/context/drafts-context'
import { AUTO_MODEL } from '@shared/lib/llm-provider/auto-model'

const state = vi.hoisted(() => ({
  fetch: vi.fn(),
  create: vi.fn(),
  decisionModelConfigured: true,
  /** Set while dictating: what the recorder settles on when it is stopped. */
  dictated: null as string | null,
}))
vi.mock('./use-sessions', () => ({ useCreateSession: () => ({ mutateAsync: state.create, isPending: false }) }))
vi.mock('./use-agent-preferences', () => ({
  useAgentPreferences: () => ({ data: { defaultModel: AUTO_MODEL, defaultLlmProviderId: 'work' }, isFetched: true }),
}))
const efforts = ['low', 'medium', 'high']
const connections = {
  connections: [{
    id: 'work', name: 'Work', provider: 'anthropic', userId: null, isConfigured: true, defaultModel: 'opus',
    autoModels: { fast: 'haiku', balanced: 'sonnet', strongest: 'opus', fallback: 'balanced' },
    catalog: ['haiku', 'sonnet', 'opus'].map((family) => ({ id: `${family}-5`, label: family, family, isLatest: true, supportedEfforts: efforts })),
  }],
  defaultSelection: { llmProviderId: 'work', model: 'opus' },
}
vi.mock('@renderer/hooks/use-llm-connections', () => ({ useLlmConnections: () => ({ data: connections }) }))
vi.mock('@renderer/hooks/use-settings', () => ({
  useModelSettings: () => ({ data: {
    llmProvider: 'anthropic', llmProviderStatus: [], models: { agentModel: 'opus', agentEffort: 'medium' },
    decisionModelConfigured: state.decisionModelConfigured,
  } }),
}))
vi.mock('@renderer/hooks/use-model-lock', () => ({ useModelLock: () => undefined }))
const open = { reasonFor: () => undefined, availabilityOf: () => null }
vi.mock('@renderer/hooks/use-provider-model-availability', () => ({ useModelAvailabilities: () => open }))
vi.mock('@renderer/lib/api', () => ({ apiFetch: state.fetch }))
vi.mock('./use-mounts', () => ({ useAddMount: () => ({ mutateAsync: vi.fn() }) }))
vi.mock('./use-composer-chips', () => {
  const context = {}
  return { useComposerChips: () => ({ context, check: async () => context, dialog: null }) }
})
// As the real one stops: the last transcript lands and is returned in one go, before React renders it.
vi.mock('./use-voice-input', () => ({
  useVoiceInput: ({ onTranscriptUpdate }: { onTranscriptUpdate: (text: string) => void }) => ({
    state: 'idle', isRecording: state.dictated !== null, isConnecting: false, error: null, clearError() {}, isSupported: true,
    analyserRef: { current: null }, startRecording() {},
    stopRecording: async () => {
      await wait(20)
      onTranscriptUpdate(state.dictated!)
      return state.dictated
    },
  }),
}))
import { useNewSessionComposer } from './use-new-session-composer'

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const judged = () => state.fetch.mock.calls.map(([, init]) => JSON.parse(init.body).message)
const sentModel = () => state.create.mock.calls.at(-1)![0].model

let composer: ReturnType<typeof useNewSessionComposer>
let root: Root
function Host() {
  composer = useNewSessionComposer({ agentSlug: 'sales', draftKey: 'home:sales', autoModel: true, onSessionCreated: () => {} })
  return null
}
const send = () => composer.composer.handleSubmit({ preventDefault() {} })
/** Types, and waits for the text to be judged. */
async function type(text: string, pause = 560) {
  composer.composer.setMessage(text)
  await wait(pause)
}

beforeEach(async () => {
  // React's own scheduling, not act's: what a send can see of the last render is the point here.
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false)
  state.dictated = null
  state.decisionModelConfigured = true
  state.create.mockReset().mockResolvedValue({ id: 's', initialMessageUuid: 'u' })
  state.fetch.mockReset().mockImplementation(async (_url: string, init: { body: string }) => ({
    ok: true, json: async () => ({ tier: /build|why/.test(init.body) ? 'strongest' : 'fast' }),
  }))
  root = createRoot(document.createElement('div'))
  root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(DraftsProvider, null, createElement(Host))))
  await wait(30)
})
afterEach(() => {
  root.unmount()
  vi.unstubAllGlobals()
})

describe('sending under Auto', () => {
  it('shows the pick while typing and sends it', async () => {
    await type('build a pipeline dashboard')
    expect(composer.composerOptions).toMatchObject({ model: 'opus-5', auto: { tier: 'strongest' } })
    await send()
    expect(judged()).toEqual(['build a pipeline dashboard'])
    // On the connection Auto is on, whose guidance the server follows.
    expect(JSON.parse(state.fetch.mock.calls[0][1].body)).toMatchObject({ llmProviderId: 'work' })
    expect(sentModel()).toBe('opus-5')
  })

  it.each(['', 'is the pipeline'])('judges all of a dictation, not what was on screen (%j) when it was sent', async (shown) => {
    if (shown) await type(shown, 20)
    state.dictated = 'is the pipeline broken, find out why'
    root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(DraftsProvider, null, createElement(Host))))
    await wait(30)
    await send()
    expect(judged()).toEqual(['is the pipeline broken, find out why'])
    expect(sentModel()).toBe('opus-5')
  })

  it('does not judge a dictation that ends in a secret', async () => {
    state.dictated = 'use the key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-AA'
    root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(DraftsProvider, null, createElement(Host))))
    await wait(30)
    await send()
    expect(judged()).toEqual([])
    // Nothing picked: the server runs the fallback tier.
    expect(sentModel()).toBeUndefined()
  })

  it('never falls below the fallback on an old answer when no new one comes', async () => {
    await type('say hi to me')
    expect(composer.composerOptions.auto?.tier).toBe('fast')
    state.fetch.mockRejectedValue(new Error('offline'))
    await type('rework how we price every plan', 20)
    await send()
    expect(sentModel()).toBe('sonnet-5')
  })

  it('keeps a stronger old answer over the fallback', async () => {
    await type('build a pipeline dashboard')
    state.fetch.mockRejectedValue(new Error('offline'))
    await type('build a pipeline dashboard for sales', 20)
    await send()
    expect(sentModel()).toBe('opus-5')
  })

  it('asks nothing without a decision model', async () => {
    state.decisionModelConfigured = false
    root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(DraftsProvider, null, createElement(Host))))
    await type('build a pipeline dashboard')
    expect(composer.composerOptions.auto).toMatchObject({ selected: true, ready: false, deciding: false })
    await send()
    expect(judged()).toEqual([])
  })
})
