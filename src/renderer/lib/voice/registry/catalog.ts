import type { VoiceProvider } from '@shared/lib/config/settings'
import type { VoiceConversationEngine } from '../contracts/conversation'
import type { VoiceProviderOption } from '../contracts/presentation'
import { deepgramOption } from '../providers/deepgram/presentation'
import { openaiOption, openaiConversationNotice } from '../providers/openai/presentation'
import { localOption } from '../providers/local/presentation'

// Which vendor backs the platform provider is the host's decision; the
// renderer only labels the option, so it lives with the catalog, not a vendor.
const platformOption: VoiceProviderOption = {
  value: 'platform', label: 'Platform',
  models: openaiOption.models,
  note: 'Uses OpenAI voice via your platform connection. No API key required. Conversation voice uses GPT-Live and the app’s configured summarizer.',
  managedIn: { tab: 'platform', label: 'Account settings' },
}

/** Presentation metadata stays lightweight: importing settings never loads audio engines. */
const options = {
  platform: platformOption,
  deepgram: deepgramOption,
  openai: openaiOption,
  local: localOption,
} satisfies Record<VoiceProvider, VoiceProviderOption>
/** In display order. Every provider must appear: the record above makes that a type error. */
export const VOICE_PROVIDER_OPTIONS: readonly VoiceProviderOption[] = Object.values(options)
export function getConversationNotice(engine: VoiceConversationEngine | null): string | null {
  return engine === 'openai-live' ? openaiConversationNotice : null
}
