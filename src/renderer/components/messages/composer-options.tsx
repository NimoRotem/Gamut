import { useLlmConnections } from '@renderer/hooks/use-llm-connections'
import { resolveSelection, type ConnectionInfo } from '@shared/lib/llm-provider/connection-schema'
import { AUTO_MODEL, autoModelNames, offersAutoModel, type AutoModelTier } from '@shared/lib/llm-provider/auto-model'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useModelSettings } from '@renderer/hooks/use-settings'
import { ComposerOptionsPopover } from './composer-options-popover'
import type { EffortLevel, SpeedLevel } from '@shared/lib/container/types'
import type { ModelDefinition } from '@shared/lib/llm-provider'
import { isFamilyAlias } from '@shared/lib/llm-provider/model-catalog-schema'
import type { LlmProviderId, WebFetchMode } from '@shared/lib/config/settings'
import type { RuntimeOptions } from '@shared/lib/container/runtime-options'
import { bestAllowedModel } from '@shared/lib/llm-provider/model-availability'
import { useModelLock } from '@renderer/hooks/use-model-lock'
import { useModelAvailabilities } from '@renderer/hooks/use-provider-model-availability'
import { useModelAvailabilityAction } from '@renderer/context/model-availability-action-context'
import { announceModelFallback } from '@renderer/lib/model-fallback-notice'
import type { ModelLock } from './model-family-list'
import { clampEffortForDisplay, clampSpeedForDisplay } from '@shared/lib/container/runtime-options'
import { useOptionalDraftsStore } from '@renderer/context/drafts-context'

/**
 * State + presentation helpers shared between the AgentHome composer (used to
 * create a session) and the in-session MessageInput composer. Both need the
 * same per-message runtime knobs (effort, model) and the same seeding rules,
 * so we centralize:
 *   - reading the active provider's model catalog from settings
 *   - adopting authoritative session state without clobbering unsent user edits
 *   - falling back to the user's "Default Model" setting when no initial
 *     model is supplied
 *   - rendering the two selector buttons as one toolbar block
 */

const DEFAULT_EFFORT: EffortLevel = 'medium'
const DEFAULT_SPEED: SpeedLevel = 'normal'

/** "Auto" in a composer that takes it: the model is picked from the message. */
export interface ComposerAutoModel {
  /** The selected connection has models for it. */
  offered: boolean
  /** A decision model can answer. Without one Auto is always the fallback tier. */
  ready: boolean
  fallback: AutoModelTier
  /** Auto is the selection: by default, or because the person picked it. */
  selected: boolean
  /** The tier the message was judged to need; null before that, when `model` is the fallback tier's. */
  tier: AutoModelTier | null
  setTier: (tier: AutoModelTier | null) => void
  /** The message is being judged right now. Set by the composer that judges it. */
  deciding?: boolean
}

export interface ComposerOptionsState {
  llmProviderId?: string
  connections?: ConnectionInfo[]
  setConnection?: (llmProviderId: string) => void
  effort: EffortLevel
  setEffort: (e: EffortLevel) => void
  speed: SpeedLevel
  setSpeed: (s: SpeedLevel) => void
  /** Raw selection — a concrete model id or a bare family alias; undefined while settings load. Never `AUTO_MODEL`. */
  model: string | undefined
  /** Takes `AUTO_MODEL` too, where `auto` is offered. */
  setModel: (m: string) => void
  /** Absent in a composer that does not take Auto, whatever is selected. */
  auto?: ComposerAutoModel
  /** The active provider's flat catalog of concrete model ids. */
  catalog: ModelDefinition[]
  /** Effective catalog/provider fallback used while a model selection is unresolved. */
  defaultModel: string | undefined
  /** Effective search provider and page-reading mode for the model picker. */
  webProvider?: string
  webFetchMode?: WebFetchMode
  /** Models the selected connection's provider says cannot run (e.g. a plan excludes them). */
  modelLock?: ModelLock
  /**
   * Pluck the runtime-options bag for an API payload. UNTOUCHED knobs (no
   * explicit user pick, no session-seeded value) are OMITTED, not serialized:
   * an adopted default sent as an explicit value would beat the server's own
   * agent-default > global resolution — wrong whenever the display is racing
   * a still-loading preferences query — and would override the actual model of
   * a session that carries none in its metadata (e.g. trigger-created).
   *
   * Auto goes out as the model it picked. `decided` is the tier for the text
   * being sent, when it was judged again for the send; null is "no answer",
   * which is the fallback tier. Left out, the tier the picker shows is used.
   */
  toRuntimeOptions(decided?: AutoModelTier | null): RuntimeOptions
}

/** Submit lifecycle used by composer hosts; presentation-only consumers only need the state above. */
export interface ComposerOptionsController extends ComposerOptionsState {
  /**
   * Acknowledge runtime options the server accepted for a fresh turn. Until
   * this is called, a user-picked runtime option is an unsent local edit and
   * must not be overwritten by a session-detail refetch. Afterwards, newer
   * initial values are authoritative (another window may have spoken).
   */
  markSubmitted(options: RuntimeOptions): void
}

/**
 * Resolve a stored selection to its catalog entry for display: an exact
 * concrete-id match first, then a bare family alias → that family's latest.
 * Mirrors the host resolver so the UI highlights the row that will go on the wire.
 */
export function findCatalogModel(
  selection: string | undefined,
  catalog: ModelDefinition[],
): ModelDefinition | undefined {
  if (!selection) return undefined
  return (
    catalog.find((m) => m.id === selection) ??
    catalog.find((m) => m.isLatest && isFamilyAlias(m, selection))
  )
}

export interface UseComposerOptionsArgs {
  sessionId?: string
  /**
   * The authoritative runtime options to start from, e.g. the ones last used
   * on this session; each knob it has seeds the picker. A `null` connection
   * is a pick that names none, which is not the same as leaving it out.
   */
  initial?: RuntimeOptions
  /**
   * The agent's own defaults (see `agentDefaultRuntimeOptions`). Each knob
   * slots between `initial` and the app-wide default; speed falls back to the
   * built-in 'normal'.
   */
  agentDefault?: RuntimeOptions
  /**
   * Identity of the agent the defaults belong to. When it changes (quick-dispatch
   * switching agents) a locked, untouched selection unlocks and re-adopts the new
   * agent's effective defaults.
   */
  agentKey?: string
  /**
   * The saved agent whose connections the picker lists: the person's own plus
   * the one the agent is bound to, which may belong to someone else. Left out
   * (no agent, or one not created yet) it lists the app's connections. Not
   * `agentKey`, which may name an agent that does not exist.
   */
  agentSlug?: string
  /**
   * Whether the agent-defaults source has answered (its query settled). Until
   * settings AND this are true, an untouched selection keeps adopting the
   * effective default as the sources stream in; after both, adoption locks so a
   * background change (another window editing a default, a focus refetch) can't
   * swap a selection out from under a mid-compose user. Defaults to true for
   * callers with no agent-defaults source.
   */
  agentDefaultsReady?: boolean
  /**
   * Never lock: an untouched selection live-follows the effective default. For
   * surfaces that edit the default right next to the composer (agent home),
   * where the two must visibly stay in sync.
   */
  followDefaults?: boolean
  /** Offer only this connection: its models, and its own default when the pick cannot run. */
  onlyLlmProviderId?: string
  /**
   * The composer's draft key. What the person picks is kept there until it is
   * sent (`markSubmitted`), so it survives the composer unmounting, and comes
   * back as a pick. Only a pick is ever kept: an adopted default or a
   * session's own value is not, and the server still resolves those.
   */
  draftKey?: string
  /** Offer Auto. The host judges the message and reports the tier with `auto.setTier`. */
  allowAuto?: boolean
}

export function useComposerOptions(args: UseComposerOptionsArgs = {}): ComposerOptionsController {
  const { sessionId, agentKey, agentSlug, agentDefaultsReady = true, followDefaults = false, onlyLlmProviderId, draftKey, allowAuto = false } = args
  const {
    effort: initialEffort,
    speed: initialSpeed,
    model: initialModel,
    llmProviderId: initialLlmProviderId,
  } = args.initial ?? {}
  const {
    llmProviderId: agentDefaultLlmProviderId,
    model: agentDefaultModel,
    effort: agentDefaultEffort,
    speed: agentDefaultSpeed,
  } = args.agentDefault ?? {}

  // Picker-safe endpoint — readable by non-admin users too, unlike the
  // admin-gated full settings (which would leave them an empty catalog).
  const { data: settings } = useModelSettings()

  // ---- Kept picks ----
  // Read once, when the composer mounts: each knob the draft holds starts out
  // as the pick it was (seeded and dirty), ahead of `initial`.
  const draftsStore = useOptionalDraftsStore()
  const [kept] = useState<RuntimeOptions | undefined>(() => (draftKey ? draftsStore?.get(draftKey)?.options : undefined))
  const keepPicks = useCallback((picks: RuntimeOptions) => {
    if (!draftKey || !draftsStore) return
    draftsStore.update(draftKey, { options: { ...draftsStore.get(draftKey)?.options, ...picks } })
  }, [draftKey, draftsStore])

  const { data: connectionData } = useLlmConnections(agentSlug, sessionId, initialLlmProviderId)
  const [llmProviderId, setLlmProviderId] = useState<string | undefined>(kept?.llmProviderId ?? initialLlmProviderId ?? undefined)
  const connectionDirty = useRef(kept?.llmProviderId != null)
  const connections = useMemo(
    () => (connectionData?.connections ?? []).filter((c) => !onlyLlmProviderId || c.id === onlyLlmProviderId),
    [connectionData, onlyLlmProviderId],
  )
  const [model, setModelState] = useState<string | undefined>(kept?.model ?? initialModel)
  const legacyLlmProviderId = connectionData?.legacyLlmProviderId
  const currentSelection = resolveSelection(initialModel && initialLlmProviderId !== null ? { model: initialModel, llmProviderId: initialLlmProviderId ?? legacyLlmProviderId ?? '' } : null, connections)
  const agentSelection = resolveSelection(agentDefaultModel && agentDefaultLlmProviderId !== null ? { model: agentDefaultModel, llmProviderId: agentDefaultLlmProviderId ?? legacyLlmProviderId ?? '' } : null, connections)
  const inheritedSelection = currentSelection ?? agentSelection ?? resolveSelection(connectionData?.defaultSelection, connections)
  const inheritedLlmProviderId = inheritedSelection?.llmProviderId
  const localSelection = resolveSelection(llmProviderId && model ? { llmProviderId, model } : null, connections)
  // Validate the pair before falling back. Never combine a removed account's
  // model with another account merely because both happen to expose that ID.
  const savedSelection = localSelection ?? inheritedSelection

  // ---- Availability ----
  // A model the provider says cannot run now (e.g. the plan excludes it) counts
  // as unset, exactly as on the server: the list goes on to the chat's model,
  // the agent default, the global default, then the global connection's own
  // default and any model it can run. Derived, not stored: saved choices come
  // back as soon as they can run. The pickers never offer a locked model, so
  // only an inherited or saved one is ever substituted.
  const availabilities = useModelAvailabilities(connections)
  const globalSelection = resolveSelection(connectionData?.defaultSelection, connections)
  // Auto can run while any of its models can: the one a tier stands for, or the next that the plan includes.
  const runnableModel = (selection: typeof savedSelection, tier: AutoModelTier | null = null): string | undefined => {
    if (!selection) return undefined
    const connection = connections.find(c => c.id === selection.llmProviderId)
    const wireModels = selection.model === AUTO_MODEL && connection?.autoModels
      ? autoModelNames(connection.autoModels, tier).flatMap(name => findCatalogModel(name, connection.catalog)?.id ?? [])
      : [selection.wireModel]
    return wireModels.find(id => !availabilities.reasonFor(selection.llmProviderId, id))
  }
  const runnable = (selection: typeof savedSelection): selection is NonNullable<typeof savedSelection> => !!runnableModel(selection)
  const lockedReason = runnableModel(savedSelection) ? undefined : availabilities.reasonFor(savedSelection?.llmProviderId, savedSelection?.wireModel)
  const connectionDefault = (selection: typeof savedSelection) => {
    const connection = selection && connections.find(c => c.id === selection.llmProviderId)
    if (!connection) return null
    const preferred = resolveSelection(connection.defaultModel ? { llmProviderId: connection.id, model: connection.defaultModel } : null, connections)
    if (runnable(preferred)) return preferred
    const best = bestAllowedModel(connection.catalog, m => !!availabilities.reasonFor(connection.id, m.id))
    return best ? { llmProviderId: connection.id, model: best.id, wireModel: best.id } : null
  }
  const substituteSelection = lockedReason
    ? [currentSelection, agentSelection, globalSelection].find(runnable) ?? connectionDefault(globalSelection ?? savedSelection)
    : null
  const effectiveSelection = substituteSelection ?? savedSelection
  const effectiveLlmProviderId = effectiveSelection?.llmProviderId
  const selectedConnection = connections.find(c => c.id === effectiveLlmProviderId)

  // ---- Auto ----
  // Saved as the selection's model, so it is kept, adopted and overridden like
  // any other. What is shown and sent is the model it stands for: the tier the
  // message needs, or the fallback tier (all a composer that does not offer
  // Auto ever sees, and what the server runs).
  const [autoTier, setAutoTier] = useState<AutoModelTier | null>(null)
  const isAuto = effectiveSelection?.model === AUTO_MODEL
  const offersAuto = allowAuto && offersAutoModel(selectedConnection)
  const autoSelected = offersAuto && isAuto
  const autoWireModel = (tier: AutoModelTier | null) => runnableModel(effectiveSelection, tier) ?? effectiveSelection?.wireModel
  useEffect(() => {
    if (!connectionDirty.current) setLlmProviderId(initialLlmProviderId ?? undefined)
  }, [initialLlmProviderId, agentKey])

  // ---- Effort ----
  const [effort, setEffortState] = useState<EffortLevel>(kept?.effort ?? initialEffort ?? DEFAULT_EFFORT)
  const effortSeededRef = useRef(initialEffort !== undefined || kept?.effort !== undefined)
  const lastInitialEffortRef = useRef(initialEffort)
  const effortDirtyRef = useRef(kept?.effort !== undefined)
  useEffect(() => {
    if (lastInitialEffortRef.current === initialEffort) return
    lastInitialEffortRef.current = initialEffort
    if (!effortDirtyRef.current && initialEffort !== undefined) {
      setEffortState(initialEffort)
      effortSeededRef.current = true
    }
  }, [initialEffort])
  // Wrap the setter so an explicit user pick locks out authoritative refreshes
  // until it is submitted — otherwise a slow `useSession` resolution can
  // clobber the user's choice if they pick before session data lands.
  const setEffort = useCallback((e: EffortLevel) => {
    effortSeededRef.current = true
    effortDirtyRef.current = true
    setEffortState(e)
    keepPicks({ effort: e })
  }, [keepPicks])

  // ---- Speed ---- (same seeding/locking shape as effort)
  const [speed, setSpeedState] = useState<SpeedLevel>(kept?.speed ?? initialSpeed ?? DEFAULT_SPEED)
  const speedSeededRef = useRef(initialSpeed !== undefined || kept?.speed !== undefined)
  const lastInitialSpeedRef = useRef(initialSpeed)
  const speedDirtyRef = useRef(kept?.speed !== undefined)
  useEffect(() => {
    if (lastInitialSpeedRef.current === initialSpeed) return
    lastInitialSpeedRef.current = initialSpeed
    if (!speedDirtyRef.current && initialSpeed !== undefined) {
      setSpeedState(initialSpeed)
      speedSeededRef.current = true
    }
  }, [initialSpeed])
  const setSpeed = useCallback((sp: SpeedLevel) => {
    speedSeededRef.current = true
    speedDirtyRef.current = true
    setSpeedState(sp)
    keepPicks({ speed: sp })
  }, [keepPicks])

  // ---- Catalog from active provider ----
  const activeProvider = (settings?.llmProvider ?? 'anthropic') as LlmProviderId
  const providerInfo = useMemo(
    () => settings?.llmProviderStatus?.find((p) => p.id === activeProvider),
    [settings, activeProvider],
  )
  const catalog = useMemo(() => selectedConnection?.catalog ?? providerInfo?.catalog ?? [], [selectedConnection, providerInfo])
  // Fallback hierarchy: the agent's own default → user's "Default Model" →
  // provider's catalog default → first catalog entry. The first non-empty
  // wins. Aliases and concrete ids are both valid selection strings.
  const fallbackModel = useMemo(
    () =>
      currentSelection?.model ?? agentSelection?.model ?? connectionData?.defaultSelection?.model ?? agentDefaultModel ??
      settings?.models?.agentModel ??
      providerInfo?.defaultModels?.agent ??
      catalog[0]?.id,
    [currentSelection?.model, agentSelection?.model, connectionData?.defaultSelection?.model, agentDefaultModel, settings, providerInfo, catalog],
  )

  // ---- Model ----
  const modelSeededRef = useRef(initialModel !== undefined || kept?.model !== undefined)
  // `initialModel` is authoritative session state, but the first render may
  // contain a stale React Query cache entry while a background refetch is in
  // flight. Track every distinct value rather than treating the first one as
  // final. The only thing allowed to beat a newer session value is an explicit
  // user pick that has not been accepted by the server yet.
  const lastInitialModelRef = useRef(initialModel)
  const modelDirtyRef = useRef(kept?.model !== undefined)
  useEffect(() => {
    if (lastInitialModelRef.current === initialModel) return
    lastInitialModelRef.current = initialModel
    if (!modelDirtyRef.current && initialModel !== undefined) {
      setModelState(initialModel)
      modelSeededRef.current = true
    }
  }, [initialModel])
  const setModel = useCallback((m: string) => {
    modelSeededRef.current = true
    modelDirtyRef.current = true
    if (effectiveLlmProviderId) {
      connectionDirty.current = true
      setLlmProviderId(effectiveLlmProviderId)
    }
    setModelState(m)
    keepPicks({ model: m, ...(effectiveLlmProviderId ? { llmProviderId: effectiveLlmProviderId } : {}) })
  }, [effectiveLlmProviderId, keepPicks])

  useEffect(() => {
    if (modelDirtyRef.current && !llmProviderId && inheritedLlmProviderId) {
      connectionDirty.current = true
      setLlmProviderId(inheritedLlmProviderId)
      keepPicks({ llmProviderId: inheritedLlmProviderId })
    }
  }, [llmProviderId, inheritedLlmProviderId, keepPicks])

  const setConnection = useCallback((id: string) => {
    const next = connections.find(c => c.id === id)
    // Auto stays Auto on another account that has models for it.
    const nextModel = autoSelected && offersAutoModel(next) ? AUTO_MODEL : next?.defaultModel
    if (!nextModel) return
    connectionDirty.current = true
    setLlmProviderId(id)
    modelSeededRef.current = true
    modelDirtyRef.current = true
    setModelState(nextModel)
    keepPicks({ model: nextModel, llmProviderId: id })
  }, [connections, keepPicks, autoSelected])

  // What goes on the wire as the connection. Until the connections have loaded
  // nothing can be checked against them, so the one this composer holds goes
  // with its model as it is: a pick that came back with the draft, or the
  // connection of the session a draft was moved out of (Start Fresh). Left
  // out, the server would run that model on whichever connection is the
  // default where the message lands. The server checks it either way.
  const sentLlmProviderId = effectiveLlmProviderId ?? (connectionData === undefined ? llmProviderId : undefined)

  const markSubmitted = useCallback(
    (options: RuntimeOptions) => {
      // The kept picks were what this send was for. Each goes unless it is no
      // longer the one this composer held: a send can outlast its composer
      // (leave, come back, pick again), and it must not take the newer pick.
      const stored = draftKey ? draftsStore?.get(draftKey)?.options : undefined
      if (stored) {
        const held: RuntimeOptions = { model, llmProviderId, effort, speed }
        const sent = (key: keyof RuntimeOptions) => options[key] !== undefined && stored[key] === held[key]
        // A model and its connection are one pick: both go or neither does, so
        // a connection picked since is not left without the model picked with
        // it (two connections can offer the same model id). A model kept with
        // no connection went out on the one this composer held. And a model
        // that could not run went out as another: it has been sent all the same.
        const sentModel = sent('model') && (stored.llmProviderId === undefined || stored.llmProviderId === held.llmProviderId)
        keepPicks({
          ...(sent('effort') ? { effort: undefined } : {}),
          ...(sent('speed') ? { speed: undefined } : {}),
          ...(sentModel ? { model: undefined, llmProviderId: undefined } : {}),
        })
      }
      if (options.llmProviderId === sentLlmProviderId) connectionDirty.current = false
      // Do not clear a newer selection if a request somehow completed after
      // the picker changed again. MessageInput disables the picker in flight,
      // but the equality check keeps this helper correct for other callers.
      if (options.effort !== undefined && options.effort === effort) {
        effortDirtyRef.current = false
      }
      if (options.speed !== undefined && options.speed === speed) {
        speedDirtyRef.current = false
      }
      // Auto was sent as the model it picked.
      if (options.model !== undefined && (options.model === model || model === AUTO_MODEL)) {
        modelDirtyRef.current = false
      }
    },
    [effort, speed, model, llmProviderId, sentLlmProviderId, draftKey, draftsStore, keepPicks],
  )

  // ---- Default adoption ----
  // An untouched knob follows the effective default (agent default → user
  // setting → built-in) while the sources stream in: settings and agent
  // preferences resolve at different times, and quick-dispatch switches agents.
  // Once both sources have answered, adoption LOCKS (unless `followDefaults`),
  // so a later background change — another window editing a default, a focus
  // refetch — can't swap a selection out from under a mid-compose user. An
  // `agentKey` change unlocks and re-adopts for the new agent. Session-seeded
  // values and explicit user picks always win via the seeded refs.
  const adoptionLockedRef = useRef(false)
  const adoptionKeyRef = useRef(agentKey)
  const fallbackEffort =
    agentDefaultEffort ?? settings?.models?.agentEffort ?? (settings ? DEFAULT_EFFORT : undefined)
  const fallbackSpeed = agentDefaultSpeed ?? (settings ? DEFAULT_SPEED : undefined)
  useEffect(() => {
    if (adoptionKeyRef.current !== agentKey) {
      adoptionKeyRef.current = agentKey
      adoptionLockedRef.current = false
    }
    if (adoptionLockedRef.current) return
    if (!modelSeededRef.current && fallbackModel) {
      setModelState(fallbackModel)
      if (inheritedLlmProviderId) setLlmProviderId(inheritedLlmProviderId)
    }
    if (
      !effortSeededRef.current &&
      initialEffort === undefined &&
      fallbackEffort &&
      effort !== fallbackEffort
    ) {
      setEffortState(fallbackEffort)
    }
    if (
      !speedSeededRef.current &&
      initialSpeed === undefined &&
      fallbackSpeed &&
      speed !== fallbackSpeed
    ) {
      setSpeedState(fallbackSpeed)
    }
    if (!followDefaults && settings && (connectionData !== undefined || !settings.connections) && agentDefaultsReady) {
      adoptionLockedRef.current = true
    }
  }, [
    agentKey,
    connectionData,
    inheritedLlmProviderId,
    model,
    fallbackModel,
    effort,
    fallbackEffort,
    initialEffort,
    speed,
    fallbackSpeed,
    initialSpeed,
    settings,
    agentDefaultsReady,
    followDefaults,
  ])

  // Seeded refs are read at submit time: only a user pick or a session-seeded
  // value counts as an explicit choice worth putting on the wire.
  const selectedModel = connectionData?.defaultSelection ? effectiveSelection?.model : model
  const concreteModel = (selection: string | undefined) =>
    selection === AUTO_MODEL ? autoWireModel(autoSelected ? autoTier : null) : selection
  const displayedModel = concreteModel(selectedModel)
  const displayedDefault = concreteModel(fallbackModel)
  // An untouched effort the model can't run is snapped for display only. The
  // picker's clamp writes through setEffort, which would mark the snap as a
  // user pick and block the default that is still loading.
  const displayedCatalogModel =
    findCatalogModel(displayedModel, catalog) ?? findCatalogModel(displayedDefault, catalog) ?? catalog[0]
  // Under Auto even a picked effort is only snapped: the next answer may be a
  // model that runs it, and the pick must still be there.
  const displayedEffort = effortSeededRef.current && !autoSelected
    ? effort
    : clampEffortForDisplay(effort, displayedCatalogModel?.supportedEfforts) ?? effort
  const displayedSpeed = autoSelected ? clampSpeedForDisplay(speed, displayedCatalogModel) ?? speed : speed

  // The selected connection's restrictions, for the picker's lock badges.
  const modelLock = useModelLock(selectedConnection)
  // Say once, in the provider's words, that a saved choice was passed over.
  const openAvailabilityAction = useModelAvailabilityAction()
  const lockedConnection = connections.find(c => c.id === savedSelection?.llmProviderId)
  const lockedModel = lockedReason ? lockedConnection?.catalog.find(m => m.id === savedSelection?.wireModel) : undefined
  const substituteModel = substituteSelection
    ? connections.find(c => c.id === substituteSelection.llmProviderId)?.catalog.find(m => m.id === substituteSelection.wireModel)
    : undefined
  const lockedAction = lockedConnection ? availabilities.availabilityOf(lockedConnection.id)?.action ?? null : null
  useEffect(() => {
    if (!lockedModel || !substituteModel || !lockedReason) return
    announceModelFallback({
      locked: lockedModel,
      fallback: substituteModel,
      reason: lockedReason,
      ...(lockedAction && {
        action: {
          label: lockedAction.label,
          run: () => openAvailabilityAction({
            action: lockedAction,
            model: { id: lockedModel.id, label: lockedModel.label },
            connectionId: lockedConnection?.id,
          }),
        },
      }),
    })
  }, [lockedModel, substituteModel, lockedReason, lockedAction, lockedConnection?.id, openAvailabilityAction])

  const toRuntimeOptions = (decided?: AutoModelTier | null): RuntimeOptions => {
    const tier = decided === undefined ? autoTier : decided
    // A kept Auto goes as it is while the connections load: the server knows its fallback tier.
    const sentModel = autoSelected ? autoWireModel(tier) : displayedModel ?? selectedModel
    const sentCatalogModel = autoSelected ? findCatalogModel(sentModel, catalog) : undefined
    // A default the picked model cannot run is snapped here: nobody chose the two together.
    const sentEffort = autoSelected ? clampEffortForDisplay(effort, sentCatalogModel?.supportedEfforts) ?? effort : effort
    const sentSpeed = autoSelected ? clampSpeedForDisplay(speed, sentCatalogModel) ?? speed : speed
    return {
      ...(effortSeededRef.current || sentEffort !== effort ? { effort: sentEffort } : {}),
      ...(speedSeededRef.current || sentSpeed !== speed ? { speed: sentSpeed } : {}),
      // An untouched new chat sends nothing: the server walks the same list.
      // It cannot judge the message, so what Auto picked is always sent.
      ...((modelSeededRef.current || (autoSelected && (tier || sentModel !== effectiveSelection?.wireModel))) && sentModel ? { model: sentModel, ...(sentLlmProviderId ? { llmProviderId: sentLlmProviderId } : {}) } : {}),
    }
  }
  // The same function for the life of the composer, so the state below changes only with what it shows.
  const toRuntimeOptionsRef = useRef(toRuntimeOptions)
  toRuntimeOptionsRef.current = toRuntimeOptions
  const currentRuntimeOptions = useCallback((decided?: AutoModelTier | null) => toRuntimeOptionsRef.current(decided), [])

  const autoReady = settings?.decisionModelConfigured !== false
  const autoFallback = selectedConnection?.autoModels?.fallback ?? 'balanced'
  const auto = useMemo(
    () => (allowAuto
      ? { offered: offersAuto, ready: autoReady, fallback: autoFallback, selected: autoSelected, tier: autoTier, setTier: setAutoTier }
      : undefined),
    [allowAuto, offersAuto, autoReady, autoFallback, autoSelected, autoTier],
  )

  return useMemo(
    () => ({
      llmProviderId: effectiveLlmProviderId,
      connections,
      setConnection,
      effort: displayedEffort,
      setEffort,
      speed: displayedSpeed,
      setSpeed,
      model: displayedModel,
      setModel,
      auto,
      catalog,
      defaultModel: displayedDefault,
      webProvider: settings?.webProvider,
      webFetchMode: settings?.webFetchMode,
      modelLock,
      toRuntimeOptions: currentRuntimeOptions,
      markSubmitted,
    }),
    [effectiveLlmProviderId, connections, setConnection, displayedEffort, setEffort, displayedSpeed, setSpeed, displayedModel, setModel, auto, catalog, displayedDefault, settings, modelLock, currentRuntimeOptions, markSubmitted],
  )
}

interface ComposerOptionsProps {
  state: ComposerOptionsState
  disabled?: boolean
  /** Show the Effort section. Disable for model-only pickers (e.g. summarizer). */
  includeEffort?: boolean
  /** Optional caller-owned content rendered after the picker sections. */
  footer?: ReactNode
  /** The trigger's size: 34px tall ('default'), or 28px with 6px padding ('sm', the chat composers' action rows). */
  size?: 'default' | 'sm'
  /** Called when the person picks a model, effort or speed; never for the picker's own snaps. */
  onUserChange?: () => void
}

/**
 * Single combined model + effort popover rendered next to the textarea in
 * both the AgentHome and in-session composers. Stateless — owned by the
 * `useComposerOptions` hook above so the parent can read the values at submit.
 */
export function ComposerOptions({ state, disabled, includeEffort, footer, size, onUserChange }: ComposerOptionsProps) {
  return (
    <ComposerOptionsPopover
      state={state}
      disabled={disabled}
      includeEffort={includeEffort}
      footer={footer}
      size={size}
      onUserChange={onUserChange}
    />
  )
}
