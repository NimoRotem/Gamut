import { describe, expect, it } from 'vitest'
import { autoGuidance, autoModelNames, autoModelsToStore, effectiveAutoModels, offersAutoModel, storedAutoModelsSchema, strongerTier } from './auto-model'
import { getLlmProvider } from './index'
import type { ModelDefinition } from './model-catalog-schema'

const model = (id: string, family?: string): ModelDefinition =>
  ({ id, label: id, supportedEfforts: ['medium'], ...(family ? { family, isLatest: true } : {}) })
const claude = [model('haiku-5', 'haiku'), model('sonnet-5', 'sonnet'), model('opus-5', 'opus'), model('fable-5', 'fable')]
const custom = [model('small'), model('large')]

describe('the models Auto picks from', () => {
  it('are the provider’s own until the person changes one', () => {
    expect(effectiveAutoModels('anthropic', null, claude)).toEqual({ fast: 'haiku', balanced: 'sonnet', strongest: 'opus', fallback: 'balanced' })
    expect(effectiveAutoModels('anthropic', { strongest: 'fable', fallback: 'strongest' }, claude))
      .toEqual({ fast: 'haiku', balanced: 'sonnet', strongest: 'fable', fallback: 'strongest' })
  })

  it('go back to the provider’s when the chosen model leaves the catalog', () => {
    expect(effectiveAutoModels('anthropic', { strongest: 'retired' }, claude).strongest).toBe('opus')
  })

  it('are none for a provider without tiers, and the fallback goes to a tier that has one', () => {
    expect(effectiveAutoModels('generic', null, custom)).toMatchObject({ fast: null, balanced: null, strongest: null })
    expect(effectiveAutoModels('generic', { fast: 'small', strongest: 'large' }, custom))
      .toEqual({ fast: 'small', balanced: null, strongest: 'large', fallback: 'strongest' })
  })

  it('save only what differs from the provider, so its defaults keep riding upgrades', () => {
    expect(autoModelsToStore('anthropic', { fast: 'haiku', balanced: 'sonnet', strongest: 'fable', fallback: 'balanced' })).toEqual({ strongest: 'fable' })
    expect(autoModelsToStore('anthropic', { fast: 'haiku', balanced: 'sonnet', strongest: 'opus', fallback: 'balanced' })).toBeNull()
    expect(autoModelsToStore('generic', { fast: 'small' })).toEqual({ fast: 'small' })
  })

  it('are tried tier first, then fallback, then the rest', () => {
    const models = effectiveAutoModels('anthropic', null, claude)
    expect(autoModelNames(models, 'strongest')).toEqual(['opus', 'sonnet', 'haiku'])
    expect(autoModelNames(models, 'fast')).toEqual(['haiku', 'sonnet', 'opus'])
    expect(autoModelNames(models, null)).toEqual(['sonnet', 'opus', 'haiku'])
    expect(strongerTier('fast', 'balanced')).toBe('balanced')
    expect(strongerTier('strongest', 'balanced')).toBe('strongest')
    expect(autoModelNames(effectiveAutoModels('generic', null, custom), 'fast')).toEqual([])
  })
})

describe('the person’s guidance for Auto', () => {
  it('is saved and served with the models, and clearing it removes it', () => {
    const saved = autoModelsToStore('anthropic', storedAutoModelsSchema.parse({ fast: 'haiku', guidance: '  Opus for pricing.  ' }))
    expect(saved).toEqual({ guidance: 'Opus for pricing.' })
    expect(effectiveAutoModels('anthropic', saved, claude)).toEqual({ fast: 'haiku', balanced: 'sonnet', strongest: 'opus', fallback: 'balanced', guidance: 'Opus for pricing.' })
    expect(autoModelsToStore('anthropic', storedAutoModelsSchema.parse({ strongest: 'opus', guidance: '   ' }))).toBeNull()
    expect(storedAutoModelsSchema.safeParse({ guidance: 'x'.repeat(1001) }).success).toBe(false)
  })

  it('names each model once, by its label', () => {
    const labelled = claude.map((m) => ({ ...m, label: m.id.replace('-5', ' 5').replace(/^./, (c) => c.toUpperCase()) }))
    const models = effectiveAutoModels('anthropic', { balanced: 'opus', guidance: 'Opus for pricing.' }, labelled)
    expect(autoGuidance(models, labelled)).toEqual({ text: 'Opus for pricing.', models: { fast: 'Haiku 5', balanced: 'Opus 5' } })
    expect(autoGuidance(effectiveAutoModels('anthropic', null, claude), claude)).toBeNull()
  })
})

describe('offering Auto', () => {
  const offered = (provider: Parameters<typeof effectiveAutoModels>[0], stored: Parameters<typeof effectiveAutoModels>[1], catalog: ModelDefinition[]) =>
    offersAutoModel({ autoModels: effectiveAutoModels(provider, stored, catalog), catalog })

  it('needs two different models to pick between', () => {
    expect(offered('anthropic', null, claude)).toBe(true)
    expect(offered('generic', null, custom)).toBe(false)
    expect(offered('generic', { fast: 'small' }, custom)).toBe(false)
    expect(offered('generic', { fast: 'small', strongest: 'large' }, custom)).toBe(true)
    expect(offered('anthropic', { fast: 'opus', balanced: 'opus-5' }, claude)).toBe(false)
    expect(offersAutoModel(undefined)).toBe(false)
  })

  it.each(['anthropic', 'claude-subscription', 'openrouter', 'bedrock', 'platform', 'codex-subscription'] as const)(
    'has three different models in %s’s real catalog',
    (provider) => {
      const catalog = getLlmProvider(provider).getBuiltinCatalog()
      const models = effectiveAutoModels(provider, null, catalog)
      const ids = (['fast', 'balanced', 'strongest'] as const).map((tier) => catalog.find((m) => m.isLatest && m.family === models[tier])?.id)
      expect(new Set(ids).size).toBe(3)
      expect(ids).not.toContain(undefined)
    },
  )
})
