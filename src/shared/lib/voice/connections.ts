import { updateSettings, type AppSettings, type SettingsUpdate } from '../config/settings'
import type { VoiceConnectionView, VoiceRole } from './connection-types'
import { getVoiceProvider } from './index'
import { VoiceProviderError } from './provider-error'
import type { VoiceModelStore } from './voice-provider'
import { LIVE_PROVIDERS, STT_PROVIDERS, TTS_PROVIDERS, VOICE_PROVIDERS, type VoiceProvider } from './provider-types'

/**
 * Settings → Voice's connections, as the LLM connections work: one listing,
 * and one save that each provider checks with its own schema before anything
 * is stored. The routes (`src/api/routes/voice-connections.ts`) only carry them.
 */

const ROLE_PROVIDERS: Record<VoiceRole, readonly VoiceProvider[]> = {
  stt: STT_PROVIDERS,
  tts: TTS_PROVIDERS,
  conversation: LIVE_PROVIDERS,
}

/** The roles a connection can take at all. */
export function voiceRolesOf(id: VoiceProvider): VoiceRole[] {
  return (Object.keys(ROLE_PROVIDERS) as VoiceRole[]).filter((role) => ROLE_PROVIDERS[role].includes(id))
}

export async function voiceConnectionView(id: VoiceProvider, settings: AppSettings): Promise<VoiceConnectionView> {
  const provider = getVoiceProvider(id)
  const view = provider.connectionView(settings, voiceRolesOf(id))
  return provider.models ? { ...view, models: await provider.models.view(settings) } : view
}

/** Every connection this host offers; one it cannot use (Local on Cloudflare) is left out. */
export async function voiceConnectionViews(settings: AppSettings): Promise<VoiceConnectionView[]> {
  return Promise.all(VOICE_PROVIDERS.filter((id) => getVoiceProvider(id).isOffered()).map((id) => voiceConnectionView(id, settings)))
}

/** A connection with models of its own, or a refusal for one without. */
export function voiceModelStore(id: VoiceProvider): VoiceModelStore {
  const provider = getVoiceProvider(id)
  if (!provider.models || !provider.isOffered()) throw new VoiceProviderError(`${provider.name} has no models to download here.`, 400)
  return provider.models
}

/**
 * Check a save with the connection's provider (its schema, then a new key
 * tried against the vendor), then write it in one settings compare-and-set.
 * Throws a VoiceProviderError with what to tell the person when it is refused.
 */
export async function saveVoiceConnection(id: VoiceProvider, raw: unknown): Promise<SettingsUpdate> {
  const provider = getVoiceProvider(id)
  if (!provider.isOffered()) throw new VoiceProviderError(`${provider.name} is not available on this server.`, 400)
  const input = provider.connectionSaveSchema.safeParse(raw)
  if (!input.success) throw new VoiceProviderError(`Those settings do not apply to ${provider.name}.`, 400)
  const write = await provider.prepareConnectionSave(input.data)
  let problem: string | undefined
  const update = await updateSettings((draft) => {
    problem = write(draft)
    if (problem) return false
  })
  // Assigned inside the callback, which TypeScript's flow analysis does not follow.
  const refusal = problem as string | undefined
  if (refusal) throw new VoiceProviderError(refusal, 400)
  return update
}
