// @vitest-environment jsdom
import { act, render, renderHook, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DraftsProvider, useDraftsStore, type DraftsStore } from '@renderer/context/drafts-context'
import { AUTO_MODEL } from '@shared/lib/llm-provider/auto-model'
import { ComposerOptionsPopover } from './composer-options-popover'
import { useComposerOptions, type ComposerOptionsController, type UseComposerOptionsArgs } from './composer-options'

const state = vi.hoisted(() => ({
  connections: undefined as unknown,
  /** Wire models the plan excludes. */
  locked: new Set<string>(),
  ready: true,
}))
vi.mock('@renderer/hooks/use-model-lock', () => ({ useModelLock: () => undefined }))
vi.mock('@renderer/hooks/use-provider-model-availability', () => ({
  useModelAvailabilities: () => ({
    reasonFor: (_id?: string, model?: string) => (model && state.locked.has(model) ? 'Not in your plan.' : undefined),
    availabilityOf: () => null,
  }),
}))
vi.mock('@renderer/hooks/use-llm-connections', () => ({ useLlmConnections: () => ({ data: state.connections }) }))
vi.mock('@renderer/hooks/use-settings', () => ({
  useModelSettings: () => ({ data: { llmProvider: 'anthropic', models: { agentModel: 'opus', agentEffort: 'max' }, llmProviderStatus: [], connections: [], decisionModelConfigured: state.ready } }),
}))

const ALL = ['low', 'medium', 'high', 'xhigh', 'max']
const claude = (id: string, name = id) => ({
  id, name, provider: 'anthropic', userId: null, isConfigured: true, defaultModel: 'opus',
  autoModels: { fast: 'haiku', balanced: 'sonnet', strongest: 'opus', fallback: 'balanced' },
  catalog: [
    { id: 'haiku-5', label: 'Haiku 5', family: 'haiku', icon: 'anthropic', isLatest: true, supportedEfforts: ['low', 'medium', 'high'] },
    { id: 'sonnet-5', label: 'Sonnet 5', family: 'sonnet', icon: 'anthropic', isLatest: true, supportedEfforts: ALL },
    { id: 'opus-5', label: 'Opus 5', family: 'opus', icon: 'anthropic', isLatest: true, supportedEfforts: ALL, supportedSpeeds: ['normal', 'fast'] },
  ],
})
const grok = {
  id: 'grok', name: 'Grok', provider: 'grok-subscription', userId: null, isConfigured: true, defaultModel: 'grok',
  autoModels: { fast: null, balanced: null, strongest: null, fallback: 'balanced' },
  catalog: [{ id: 'grok-4', label: 'Grok 4', family: 'grok', icon: 'xai', isLatest: true, supportedEfforts: ALL }],
}
const AUTO_DEFAULT = { model: AUTO_MODEL, llmProviderId: 'work' }

function mount(args: UseComposerOptionsArgs = {}) {
  return renderHook((props: UseComposerOptionsArgs) => useComposerOptions(props), {
    initialProps: { allowAuto: true, agentDefault: AUTO_DEFAULT, ...args },
  })
}

beforeEach(() => {
  state.connections = { connections: [claude('work'), claude('home'), grok], defaultSelection: { llmProviderId: 'work', model: 'opus' } }
  state.locked = new Set()
  state.ready = true
})

describe('Auto in a composer', () => {
  it('follows the agent default, then shows and sends the model the message needs', () => {
    const { result } = mount()
    expect(result.current.auto).toMatchObject({ selected: true, tier: null })
    // Nothing judged yet: the server runs the same fallback tier, so nothing is sent.
    expect(result.current.model).toBe('sonnet-5')
    expect(result.current.toRuntimeOptions()).toEqual({})

    act(() => result.current.auto!.setTier('strongest'))
    expect(result.current.model).toBe('opus-5')
    expect(result.current.toRuntimeOptions()).toEqual({ model: 'opus-5', llmProviderId: 'work' })
    // The text changed since: the send's own answer wins, even "no answer".
    expect(result.current.toRuntimeOptions('fast')).toMatchObject({ model: 'haiku-5' })
    expect(result.current.toRuntimeOptions(null)).toEqual({})
  })

  it('gives way to a picked model for good', () => {
    const { result, rerender } = mount()
    act(() => result.current.auto!.setTier('strongest'))
    act(() => result.current.setModel('haiku-5'))
    expect(result.current.auto).toMatchObject({ selected: false })
    act(() => result.current.auto!.setTier('balanced'))
    rerender({ allowAuto: true, agentDefault: AUTO_DEFAULT })
    expect(result.current.model).toBe('haiku-5')
    expect(result.current.toRuntimeOptions('strongest')).toEqual({ model: 'haiku-5', llmProviderId: 'work' })
  })

  it('can be picked over a model default, and then sends its fallback rather than that default', () => {
    const { result } = mount({ agentDefault: { model: 'opus', llmProviderId: 'work' } })
    expect(result.current.auto).toMatchObject({ selected: false })
    act(() => result.current.setModel(AUTO_MODEL))
    expect(result.current.auto).toMatchObject({ selected: true })
    expect(result.current.toRuntimeOptions(null)).toEqual({ model: 'sonnet-5', llmProviderId: 'work' })
  })

  it('stays on across accounts that have models for it, and ends on one that does not', () => {
    const { result } = mount()
    act(() => result.current.auto!.setTier('fast'))
    act(() => result.current.setConnection!('home'))
    expect(result.current.auto).toMatchObject({ selected: true })
    expect(result.current.toRuntimeOptions()).toMatchObject({ model: 'haiku-5', llmProviderId: 'home' })
    act(() => result.current.setConnection!('grok'))
    expect(result.current.auto).toMatchObject({ offered: false, selected: false })
    expect(result.current.model).toBe('grok')
  })

  it('skips a tier the plan excludes for the fallback', () => {
    state.locked.add('opus-5')
    const { result } = mount()
    act(() => result.current.auto!.setTier('strongest'))
    expect(result.current.model).toBe('sonnet-5')
  })

  it('works while the plan excludes only the fallback', () => {
    state.locked.add('sonnet-5')
    const { result } = mount()
    expect(result.current.auto).toMatchObject({ selected: true })
    // The server would pass over this Auto for the app default, so the model shown is sent.
    expect(result.current.toRuntimeOptions(null)).toEqual({ model: 'opus-5', llmProviderId: 'work' })
    act(() => result.current.auto!.setTier('fast'))
    expect(result.current.model).toBe('haiku-5')
  })

  it('fits effort and speed to each pick without losing what was chosen', () => {
    const { result } = mount({ agentDefault: { ...AUTO_DEFAULT, effort: 'max', speed: 'fast' } })
    act(() => result.current.auto!.setTier('fast'))
    expect(result.current).toMatchObject({ effort: 'medium', speed: 'normal' })
    // Haiku cannot run the agent's defaults, so they are not left to the server.
    expect(result.current.toRuntimeOptions()).toEqual({ model: 'haiku-5', llmProviderId: 'work', effort: 'medium', speed: 'normal' })

    act(() => result.current.setEffort('max'))
    expect(result.current.effort).toBe('medium')
    act(() => result.current.auto!.setTier('strongest'))
    expect(result.current).toMatchObject({ effort: 'max', speed: 'fast' })
    expect(result.current.toRuntimeOptions()).toEqual({ model: 'opus-5', llmProviderId: 'work', effort: 'max' })
  })

  it('is only its fallback model in a composer that does not offer it', () => {
    const { result } = mount({ allowAuto: false })
    expect(result.current.auto).toBeUndefined()
    expect(result.current.model).toBe('sonnet-5')
    expect(result.current.defaultModel).toBe('sonnet-5')
    expect(result.current.toRuntimeOptions()).toEqual({})
  })

  it('is kept with the draft as Auto, and let go once it is sent', () => {
    let drafts!: DraftsStore
    const { result } = renderHook(() => {
      drafts = useDraftsStore()
      return useComposerOptions({ allowAuto: true, draftKey: 'home:a', agentDefault: { model: 'opus', llmProviderId: 'work' } })
    }, { wrapper: DraftsProvider })
    act(() => result.current.setModel(AUTO_MODEL))
    expect(drafts.get('home:a')?.options).toMatchObject({ model: AUTO_MODEL, llmProviderId: 'work' })
    act(() => result.current.markSubmitted(result.current.toRuntimeOptions('strongest')))
    expect(drafts.get('home:a')?.options?.model).toBeUndefined()
  })
})

describe('Auto in the picker', () => {
  let options: ComposerOptionsController
  function Picker({ deciding = false, ...args }: UseComposerOptionsArgs & { deciding?: boolean }) {
    options = useComposerOptions({ allowAuto: true, agentDefault: AUTO_DEFAULT, ...args })
    return <ComposerOptionsPopover state={options.auto ? { ...options, auto: { ...options.auto, deciding } } : options} />
  }
  const trigger = () => screen.getByTestId('composer-options-trigger')

  it('reads Auto until it has picked, then names the model under the tag', () => {
    render(<Picker />)
    expect(trigger()).toHaveTextContent('Auto · Max')
    expect(screen.queryByTestId('composer-model-auto-selected')).not.toBeInTheDocument()
    act(() => options.auto!.setTier('strongest'))
    expect(trigger()).toHaveTextContent('Opus 5 · Max')
    expect(trigger()).toHaveAccessibleName(/Opus 5 · Max, auto selected/)
    expect(screen.getByTestId('composer-model-auto-selected')).toHaveTextContent('Auto selected')
  })

  it('runs the outline while the message is judged', () => {
    const { rerender } = render(<Picker />)
    expect(screen.queryByTestId('deciding-outline')).not.toBeInTheDocument()
    rerender(<Picker deciding />)
    expect(screen.getByTestId('deciding-outline')).toHaveAttribute('data-active', 'true')
  })

  it('marks Auto, not the model it stands for, and picking a model drops the tag', async () => {
    const user = userEvent.setup()
    render(<Picker />)
    act(() => options.auto!.setTier('strongest'))
    await user.click(trigger())
    expect(screen.getByTestId('model-auto')).toHaveClass('bg-accent')
    expect(screen.getByTestId('model-family-opus').parentElement).not.toHaveClass('bg-accent')

    await user.click(screen.getByTestId('model-family-opus'))
    expect(options.auto).toMatchObject({ selected: false })
    expect(screen.queryByTestId('composer-model-auto-selected')).not.toBeInTheDocument()
    expect(screen.getByTestId('model-family-opus').parentElement).toHaveClass('bg-accent')

    await user.click(screen.getByTestId('model-auto'))
    expect(options.auto).toMatchObject({ selected: true })
  })

  it('stays open when the account is switched to one without Auto, and back', async () => {
    render(<Picker />)
    await userEvent.setup().click(trigger())
    act(() => options.setConnection!('grok'))
    expect(screen.queryByTestId('model-auto')).not.toBeInTheDocument()
    expect(trigger()).toHaveAttribute('aria-expanded', 'true')
    act(() => options.setConnection!('home'))
    expect(screen.getByTestId('model-auto')).toBeInTheDocument()
    expect(trigger()).toHaveAttribute('aria-expanded', 'true')
  })

  it('says what is missing without a decision model', async () => {
    state.ready = false
    render(<Picker />)
    await userEvent.setup().click(trigger())
    expect(screen.getByTestId('model-auto')).toHaveTextContent('Auto · needs a decision model')
  })

  it('has no Auto row, tag or wrapper in a composer that does not take it', async () => {
    const { container } = render(<Picker allowAuto={false} />)
    expect(trigger()).toHaveTextContent('Sonnet 5 · Max')
    expect(container.firstChild).toBe(trigger())
    await userEvent.setup().click(trigger())
    expect(screen.queryByTestId('model-auto')).not.toBeInTheDocument()
  })
})
