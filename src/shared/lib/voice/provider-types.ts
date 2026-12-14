// Shared by the settings schema and pickers. The host registry checks each list
// against the corresponding implementation contract.
// Local runs open speech models on the machine serving the API (`voice/local/`).
export const STT_PROVIDERS = ['deepgram', 'openai', 'platform', 'local'] as const
export const TTS_PROVIDERS = ['deepgram', 'openai', 'platform', 'local'] as const
export const LIVE_PROVIDERS = ['openai', 'platform'] as const
export const VOICE_PROVIDERS = [...new Set([...STT_PROVIDERS, ...TTS_PROVIDERS, ...LIVE_PROVIDERS])]
export type VoiceProvider = typeof VOICE_PROVIDERS[number]
