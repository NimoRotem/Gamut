import { describe, it, expect } from 'vitest'
import { findLocalVoiceModel, LOCAL_VOICE_MODELS, localVoiceId, parseLocalVoiceId } from './catalog'

describe('local voice catalog', () => {
  it('pins every archive to sherpa-onnx releases, and offers models of both kinds', () => {
    for (const model of LOCAL_VOICE_MODELS) {
      expect(model.archive.url).toMatch(/^https:\/\/github\.com\/k2-fsa\/sherpa-onnx\/releases\/download\//)
      expect(model.archive.url).toContain(model.archive.folder)
      expect(model.kind === 'tts' ? model.voices?.length : 1).toBeGreaterThan(0)
    }
    expect(new Set(LOCAL_VOICE_MODELS.map((model) => model.kind))).toEqual(new Set(['stt', 'tts']))
    expect(new Set(LOCAL_VOICE_MODELS.map((model) => model.id)).size).toBe(LOCAL_VOICE_MODELS.length)
  })

  it('names a voice with its model, so the picked voice picks the model too', () => {
    const pocket = findLocalVoiceModel('pocket-tts')!
    const id = localVoiceId(pocket, 'bria')
    expect(id).toBe('pocket-tts:bria')
    expect(parseLocalVoiceId(id)).toMatchObject({ model: { id: 'pocket-tts' }, voice: { referenceClip: 'test_wavs/bria.wav' } })
  })

  it('reads no voice from an id another provider or another model owns', () => {
    expect(parseLocalVoiceId('aura-2-thalia-en')).toBeNull()
    expect(parseLocalVoiceId('pocket-tts:f1')).toBeNull()
    expect(parseLocalVoiceId('nemotron-en:bria')).toBeNull()
  })
})
