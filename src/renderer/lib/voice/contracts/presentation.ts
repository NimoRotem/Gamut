import type { VoiceProvider } from '@shared/lib/config/settings'

export interface VoiceProviderOption {
  value: VoiceProvider
  label: string
  models: { stt?: string; tts?: string; conversation?: string }
  docsUrl?: string
  note: string
  /**
   * Where a key for it comes from, for its key field. Whether a connection
   * takes a key at all is the host's answer (its `credential` in
   * `/api/voice/connections`), not the renderer's.
   */
  keyEntry?: { placeholder: string; dashboardUrl: string; dashboardLabel: string }
  /** A connection set up elsewhere in Settings (Platform, under Account). */
  managedIn?: { tab: string; label: string }
}
