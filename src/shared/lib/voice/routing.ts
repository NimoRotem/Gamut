import { z } from 'zod'
import { STT_PROVIDERS, TTS_PROVIDERS, LIVE_PROVIDERS, VOICE_PROVIDERS, type VoiceProvider } from './provider-types'

// Connection ids are the existing provider ids. Each has one credential source.
// Chained is an engine in the app, composing the two selected speech services.
export const voiceRoutingSchema = z.object({
  stt: z.enum(STT_PROVIDERS).nullable(),
  tts: z.enum(TTS_PROVIDERS).nullable(),
  conversation: z.enum([...LIVE_PROVIDERS, 'chained']).nullable(),
}).strict()
export type VoiceRouting = z.infer<typeof voiceRoutingSchema>

/** Every role off: a deployment that has not set voice up. */
export const NO_VOICE_ROUTING: VoiceRouting = { stt: null, tts: null, conversation: null }

export const voiceSettingsPatchSchema = z.object({
  routing: voiceRoutingSchema.partial(),
  /**
   * The routing to start from when voice has never been set up (Platform
   * sign-in routes every role to Platform). A deployment whose roles were
   * chosen, a deliberate Off included, keeps them.
   */
  defaultRouting: voiceRoutingSchema,
}).partial().strict()
export type VoiceSettingsPatch = z.infer<typeof voiceSettingsPatchSchema>

/** What one connection keeps besides its key (`PUT /api/voice/connections/:id` writes it). */
export const voiceConnectionSettingsSchema = z.object({
  // Its default read-aloud voice, for when it is the one reading aloud.
  ttsVoice: z.string().optional(),
  // A connection with models of its own (Local): the one dictation uses. Its save checks the id.
  sttModel: z.string().optional(),
})
export type VoiceConnectionSettings = z.infer<typeof voiceConnectionSettingsSchema>

export const voiceSettingsSchema = z.object({
  routing: voiceRoutingSchema,
  connections: z.partialRecord(z.enum(VOICE_PROVIDERS), voiceConnectionSettingsSchema),
}).partial()
export type VoiceSettings = z.infer<typeof voiceSettingsSchema>

export function voiceRouting(voice?: VoiceSettings): VoiceRouting {
  return voice?.routing ?? NO_VOICE_ROUTING
}

export function defaultTtsVoice(voice?: VoiceSettings) {
  const { tts } = voiceRouting(voice)
  return tts ? voice?.connections?.[tts]?.ttsVoice : undefined
}

/** A partial routing edit pins the other two choices. */
export function patchVoiceSettings(current: VoiceSettings = {}, patch: VoiceSettingsPatch): VoiceSettings {
  const start = current.routing ?? patch.defaultRouting ?? NO_VOICE_ROUTING
  return { ...current, routing: { ...start, ...patch.routing } }
}

/** One connection's own settings changed. */
export function patchVoiceConnection(current: VoiceSettings | undefined, id: VoiceProvider, patch: VoiceConnectionSettings): VoiceSettings {
  return { ...current, connections: { ...current?.connections, [id]: { ...current?.connections?.[id], ...patch } } }
}

/** What the settings response carries about voice: the routing. Connections answer for themselves. */
export function publicVoiceSettings(voice?: VoiceSettings) {
  return { routing: voiceRouting(voice) }
}

export const personalVoicesSchema = z.partialRecord(z.enum(TTS_PROVIDERS), z.string().min(1))

/** A person's own read-aloud voice on the connection that reads aloud now. */
export function personalTtsVoice(voice: VoiceSettings | undefined, own?: { ttsVoices?: z.infer<typeof personalVoicesSchema> }) {
  const { tts } = voiceRouting(voice)
  return tts ? own?.ttsVoices?.[tts] : undefined
}
