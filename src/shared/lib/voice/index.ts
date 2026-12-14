export { BaseVoiceProvider } from './voice-provider'
export { DeepgramVoiceProvider } from './deepgram-provider'
export { OpenaiVoiceProvider } from './openai-provider'
export { PlatformVoiceProvider } from './platform-provider'
export { LocalVoiceProvider } from './local/local-provider'

import type { LIVE_PROVIDERS, STT_PROVIDERS, TTS_PROVIDERS, VoiceProvider } from './provider-types'
import { voiceRouting } from './routing'
import { getSettings } from '../config/settings'
import type { BaseVoiceProvider, RealtimeProvider, SttProvider, TtsProvider } from './voice-provider'
import { DeepgramVoiceProvider } from './deepgram-provider'
import { OpenaiVoiceProvider } from './openai-provider'
import { PlatformVoiceProvider } from './platform-provider'
import { LocalVoiceProvider } from './local/local-provider'

const providers = {
  deepgram: new DeepgramVoiceProvider(),
  openai: new OpenaiVoiceProvider(),
  platform: new PlatformVoiceProvider(),
  local: new LocalVoiceProvider(),
} satisfies Record<VoiceProvider, BaseVoiceProvider>
  & Record<typeof STT_PROVIDERS[number], SttProvider>
  & Record<typeof TTS_PROVIDERS[number], TtsProvider>
  & Record<typeof LIVE_PROVIDERS[number], RealtimeProvider>

export function getVoiceProvider<T extends VoiceProvider>(id: T): typeof providers[T] {
  const provider = providers[id]
  if (!provider) {
    throw new Error(`Unknown voice provider: ${id}`)
  }
  return provider
}

/** Audio attachments use the dictation connection when it also supports files. */
export async function transcribeVoiceMessage(audio: Buffer, mimeType: string) {
  const settings = await getSettings()
  const { stt } = voiceRouting(settings.voice)
  if (!stt) return null
  const provider: BaseVoiceProvider & SttProvider = getVoiceProvider(stt)
  if (!provider.isReadyFor('stt', settings)) return null
  return provider.transcribe?.(audio, mimeType, settings) ?? null
}
