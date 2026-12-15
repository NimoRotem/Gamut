import { z } from 'zod'
import { isFamilyAlias, type ModelDefinition } from './model-catalog-schema'
import type { LlmProviderId } from './provider-types'

/**
 * "Auto": a connection's model is picked from what the first message asks for.
 *
 * A saved selection (an agent's default, the app default, an unsent pick) can
 * name this in place of a model. It never runs: Agent Home and quick dispatch
 * turn it into one of the connection's three models before they send, and
 * everything else that starts a session (a schedule, a chat, another agent)
 * gets the fallback one.
 * The prefix keeps it apart from a custom model called "auto".
 */
export const AUTO_MODEL = 'gamut:auto'

/** Cheapest first. */
export const AUTO_MODEL_TIERS = ['fast', 'balanced', 'strongest'] as const
export type AutoModelTier = (typeof AUTO_MODEL_TIERS)[number]

const modelName = z.string().min(1)

export const AUTO_GUIDANCE_MAX_CHARS = 1000
/** The person's own words on which model to use for what, e.g. "Opus for anything about pricing". */
const guidance = z.string().trim().max(AUTO_GUIDANCE_MAX_CHARS)

/** What a connection saves: only what differs from its provider's defaults, so those keep riding upgrades. */
export const storedAutoModelsSchema = z.object({
  fast: modelName.optional(),
  balanced: modelName.optional(),
  strongest: modelName.optional(),
  fallback: z.enum(AUTO_MODEL_TIERS).optional(),
  guidance: guidance.optional(),
})
export type StoredAutoModels = z.infer<typeof storedAutoModelsSchema>

/** What a connection uses: a catalog id or family alias per tier, null where it has none. */
export const autoModelsSchema = z.object({
  fast: modelName.nullable(),
  balanced: modelName.nullable(),
  strongest: modelName.nullable(),
  /** The tier used when there is nothing to judge, or the decision model does not answer. */
  fallback: z.enum(AUTO_MODEL_TIERS),
  /** Weighed before the built-in judgment; absent when the person wrote none. */
  guidance: guidance.optional(),
})
export type AutoModels = z.infer<typeof autoModelsSchema>

type TierModels = Record<AutoModelTier, string>
const CLAUDE_TIERS: TierModels = { fast: 'haiku', balanced: 'sonnet', strongest: 'opus' }

/** Providers with three clear tiers. The others offer Auto once the person maps their models. */
const PROVIDER_TIERS: Partial<Record<LlmProviderId, TierModels>> = {
  anthropic: CLAUDE_TIERS,
  'claude-subscription': CLAUDE_TIERS,
  openrouter: CLAUDE_TIERS,
  bedrock: CLAUDE_TIERS,
  platform: CLAUDE_TIERS,
  'codex-subscription': { fast: 'gpt-luna', balanced: 'gpt-terra', strongest: 'gpt-sol' },
}

const DEFAULT_FALLBACK: AutoModelTier = 'balanced'
/** Where the fallback goes when its own tier has no model. */
const FALLBACK_ORDER: readonly AutoModelTier[] = ['balanced', 'strongest', 'fast']

function inCatalog(name: string | null | undefined, catalog: readonly ModelDefinition[]): ModelDefinition | undefined {
  if (!name) return undefined
  return catalog.find((m) => m.id === name) ?? catalog.find((m) => m.isLatest && isFamilyAlias(m, name))
}

/** A connection's tiers: what it saved, else its provider's default, each only while the catalog has it. */
export function effectiveAutoModels(
  provider: LlmProviderId,
  stored: StoredAutoModels | null | undefined,
  catalog: readonly ModelDefinition[],
): AutoModels {
  const pick = (tier: AutoModelTier) =>
    [stored?.[tier], PROVIDER_TIERS[provider]?.[tier]].find((name) => inCatalog(name, catalog)) ?? null
  const models = { fast: pick('fast'), balanced: pick('balanced'), strongest: pick('strongest') }
  const wanted = stored?.fallback ?? DEFAULT_FALLBACK
  return {
    ...models,
    fallback: [wanted, ...FALLBACK_ORDER].find((tier) => models[tier]) ?? wanted,
    ...(stored?.guidance ? { guidance: stored.guidance } : {}),
  }
}

/** What Auto follows besides its own judgment: the person's guidance, and the model each tier runs by its label. */
export interface AutoGuidance {
  text: string
  /** A model on two tiers is named once, under the first. */
  models: Partial<Record<AutoModelTier, string>>
}

/** A connection's guidance, with its models named the way the person names them. Null when it has none. */
export function autoGuidance(models: AutoModels, catalog: readonly ModelDefinition[]): AutoGuidance | null {
  if (!models.guidance) return null
  const named: AutoGuidance['models'] = {}
  const seen = new Set<string>()
  for (const tier of AUTO_MODEL_TIERS) {
    const model = inCatalog(models[tier], catalog)
    if (!model || seen.has(model.id)) continue
    seen.add(model.id)
    named[tier] = model.label
  }
  return { text: models.guidance, models: named }
}

/** What to save for an edit: the provider's own defaults are left out. Null when nothing differs. */
export function autoModelsToStore(provider: LlmProviderId, edited: StoredAutoModels): StoredAutoModels | null {
  const stored: StoredAutoModels = {}
  for (const tier of AUTO_MODEL_TIERS) {
    if (edited[tier] && edited[tier] !== PROVIDER_TIERS[provider]?.[tier]) stored[tier] = edited[tier]
  }
  if (edited.fallback && edited.fallback !== DEFAULT_FALLBACK) stored.fallback = edited.fallback
  if (edited.guidance) stored.guidance = edited.guidance
  return Object.keys(stored).length > 0 ? stored : null
}

/** The model names Auto tries for a tier, in order: the tier's own, the fallback's, then the others, for a plan that excludes those. */
export function autoModelNames(models: AutoModels, tier: AutoModelTier | null): string[] {
  const names = [tier, models.fallback, ...FALLBACK_ORDER].map((each) => (each ? models[each] : null))
  return names.filter((name, i): name is string => !!name && names.indexOf(name) === i)
}

export function strongerTier(a: AutoModelTier, b: AutoModelTier): AutoModelTier {
  return AUTO_MODEL_TIERS.indexOf(a) > AUTO_MODEL_TIERS.indexOf(b) ? a : b
}

/** Whether Auto has a choice to make here: at least two tiers are different models. */
export function offersAutoModel(
  connection: { autoModels?: AutoModels; catalog: readonly ModelDefinition[] } | null | undefined,
): boolean {
  if (!connection?.autoModels) return false
  const { autoModels, catalog } = connection
  const ids = AUTO_MODEL_TIERS.flatMap((tier) => inCatalog(autoModels[tier], catalog)?.id ?? [])
  return new Set(ids).size > 1
}

/*
 * How Auto crosses the API. Clients older than it (installed iOS apps, an older
 * desktop on a newer cloud workspace) know only models, and show a name they
 * cannot find as it is. So the fields they read carry the model Auto falls back
 * to, which is also what runs when they start a session, and a flag beside them
 * says it is Auto. Writes name AUTO_MODEL itself.
 */

type Selection = { llmProviderId: string; model: string }

/** The app default as a response gives it. */
export function defaultSelectionForClients(
  selection: Selection | null,
  connections: readonly { id: string; catalog: readonly ModelDefinition[]; autoModels?: AutoModels }[],
): { defaultSelection: Selection | null; defaultSelectionAuto?: true } {
  if (selection?.model !== AUTO_MODEL) return { defaultSelection: selection }
  const connection = connections.find((c) => c.id === selection.llmProviderId)
  const name = connection?.autoModels && autoModelNames(connection.autoModels, null)[0]
  const model = connection && inCatalog(name, connection.catalog)?.id
  return model ? { defaultSelection: { ...selection, model }, defaultSelectionAuto: true } : { defaultSelection: null }
}

/** The app default as it is saved, from a response. */
export function savedDefaultSelection<T extends Selection | null>(
  { defaultSelection, defaultSelectionAuto }: { defaultSelection?: T; defaultSelectionAuto?: boolean },
): T | undefined {
  return defaultSelectionAuto && defaultSelection ? { ...defaultSelection, model: AUTO_MODEL } : defaultSelection
}
