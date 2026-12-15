import { beforeEach, describe, expect, it, vi } from 'vitest'

const llm = vi.hoisted(() => ({
  direct: true,
  create: vi.fn(),
  summarize: vi.fn(),
}))

const getSettings = vi.hoisted(() => vi.fn(async () => ({})))
vi.mock('@shared/lib/config/settings', () => ({
  getSettings,
  effectiveModelsFrom: () => ({ agentModel: 'opus', summarizerModel: 'haiku' }),
}))
vi.mock('@shared/lib/llm-provider', () => ({
  activeLlmProviderFrom: () => ({
    supportsDirectApi: llm.direct,
    apiKeyStatusFrom: () => ({ isConfigured: true }),
    createClientFrom: async () => ({ messages: { create: llm.create } }),
  }),
  resolveModelForProviderFrom: (model: string) => `model-${model}`,
}))
vi.mock('@shared/lib/llm-provider/helpers', () => ({
  configuredLlmClientFrom: async () => ({ client: { helper: true }, model: 'model-haiku' }),
  createSummarizerText: llm.summarize,
}))

import { restateRule } from './author'

const draft = { kind: 'api' as const, effect: 'allow' as const, patterns: ['GET /x'], code: '() => true' }
const answer = JSON.stringify({ name: 'Reads of x', restatement: 'Lets GET /x through. Everything else goes to review.' })

beforeEach(() => {
  getSettings.mockClear()
  llm.direct = true
  llm.create.mockReset()
  llm.summarize.mockReset()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('what is restated', () => {
  it('describes a prompt as a prompt, and gives the model nothing but the rule', async () => {
    llm.create.mockResolvedValue({ content: [{ type: 'text', text: answer }] })
    await restateRule({ kind: 'api', effect: 'require', patterns: ['POST /x'], prompt: 'Emails with figures' }, '- POST /y: also sends')
    const [{ system, messages }] = llm.create.mock.calls[0]
    expect(system).toContain('a model reads each matching request')
    expect(system).not.toContain('JavaScript')
    expect(messages[0].content).toBe('{"kind":"api","effect":"require","patterns":["POST /x"],"prompt":"Emails with figures"}\n\nCatalog:\n- POST /y: also sends')
  })

  it('describes code and a prompt together, saying what the code sends to the model', async () => {
    llm.create.mockResolvedValue({ content: [{ type: 'text', text: answer }] })
    await restateRule({ kind: 'api', effect: 'require', patterns: ['POST /x'], code: '(req) => req.body.external', prompt: 'Emails with figures' })
    const [{ system, messages }] = llm.create.mock.calls[0]
    expect(system).toContain('This rule has code and a prompt')
    expect(system).toContain('Requests the code returns false for are NOT held by this rule')
    expect(JSON.parse(messages[0].content)).toEqual({
      kind: 'api', effect: 'require', patterns: ['POST /x'], code: '(req) => req.body.external', prompt: 'Emails with figures',
    })
  })
})

describe('restatement model', () => {
  it('uses the default model when the provider can be called directly', async () => {
    llm.create.mockResolvedValue({ content: [{ type: 'text', text: answer }] })
    expect(await restateRule(draft)).toMatchObject({ name: 'Reads of x' })
    expect(llm.create.mock.calls[0][0].model).toBe('model-opus')
    expect(llm.summarize).not.toHaveBeenCalled()
  })

  it('falls back to the summarizer model when the default model fails', async () => {
    llm.create.mockRejectedValue(new Error('400 output_config is not supported'))
    llm.summarize.mockResolvedValue(answer)
    expect(await restateRule(draft)).toMatchObject({ name: 'Reads of x' })
    expect(llm.summarize.mock.calls[0][1].model).toBe('model-haiku')
    // The fallback uses the settings the restatement already read.
    expect(getSettings).toHaveBeenCalledTimes(1)
  })

  it('uses the summarizer model when the provider has no direct API', async () => {
    llm.direct = false
    llm.summarize.mockResolvedValue(answer)
    expect(await restateRule(draft)).toMatchObject({ name: 'Reads of x' })
    expect(llm.create).not.toHaveBeenCalled()
    expect(llm.summarize.mock.calls[0][1].model).toBe('model-haiku')
  })
})
