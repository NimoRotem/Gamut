import { describe, expect, it } from 'vitest'
import { defaultTtsVoice, patchVoiceConnection, patchVoiceSettings, personalTtsVoice, voiceRouting } from './routing'

describe('voice routing', () => {
  it('reads unset voice as every role off', () => {
    expect(voiceRouting(undefined)).toEqual({ stt: null, tts: null, conversation: null })
    expect(voiceRouting({ connections: { deepgram: { ttsVoice: 'aura-2-luna-en' } } })).toEqual({ stt: null, tts: null, conversation: null })
  })

  it('pins the other roles on a partial edit, and starts from the default routing only when voice was never set up', () => {
    const platform = { stt: 'platform', tts: 'platform', conversation: 'platform' } as const
    expect(patchVoiceSettings(undefined, { defaultRouting: platform }).routing).toEqual(platform)
    expect(patchVoiceSettings(undefined, { routing: { tts: 'openai' } }).routing).toEqual({ stt: null, tts: 'openai', conversation: null })

    const chosen = patchVoiceSettings(undefined, { routing: { stt: 'deepgram' } })
    expect(patchVoiceSettings(chosen, { defaultRouting: platform }).routing).toEqual({ stt: 'deepgram', tts: null, conversation: null })
    expect(patchVoiceSettings(chosen, { routing: { conversation: 'chained' } }).routing).toEqual({ stt: 'deepgram', tts: null, conversation: 'chained' })
  })

  it('keeps workspace and personal voices with their connection across routing changes', () => {
    let voice = patchVoiceSettings(undefined, { routing: { stt: 'platform', tts: 'platform', conversation: 'platform' } })
    voice = patchVoiceConnection(voice, 'platform', { ttsVoice: 'marin' })
    voice = patchVoiceConnection(voice, 'openai', { ttsVoice: 'ash' })
    const user = { ttsVoices: { platform: 'cedar' } }
    expect(defaultTtsVoice(voice)).toBe('marin')
    expect(personalTtsVoice(voice, user)).toBe('cedar')

    const switched = patchVoiceSettings(voice, { routing: { tts: 'openai' } })
    expect(defaultTtsVoice(switched)).toBe('ash')
    expect(personalTtsVoice(switched, user)).toBeUndefined()

    const restored = patchVoiceSettings(switched, { routing: { tts: 'platform' } })
    expect(defaultTtsVoice(restored)).toBe('marin')
    expect(personalTtsVoice(restored, user)).toBe('cedar')
  })
})
