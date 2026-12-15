import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const worker = vi.hoisted(() => ({ transcribe: vi.fn(async () => 'hello there'), synthesize: vi.fn(() => new ReadableStream()) }))
vi.mock('./worker-host', () => ({ voiceWorker: worker }))

import { findLocalVoiceModel } from './catalog'
import { LocalVoiceProvider } from './local-provider'
import { markLocalModelInstalled, modelInstallDir } from './model-store'

async function install(id: string) {
  const model = findLocalVoiceModel(id)!
  await fs.promises.mkdir(modelInstallDir(model), { recursive: true })
  await markLocalModelInstalled(model)
}

/** A mono 16-bit WAV of `samples` at 16 kHz. */
function wav(samples: number): Buffer {
  const data = Buffer.alloc(samples * 2)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVE', 8)
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22)
  header.writeUInt32LE(16_000, 24); header.writeUInt32LE(32_000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34)
  header.write('data', 36); header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

describe('LocalVoiceProvider', () => {
  const provider = new LocalVoiceProvider()
  let dataDir: string
  beforeEach(async () => {
    worker.transcribe.mockClear()
    worker.synthesize.mockClear()
    dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'local-voice-provider-'))
    vi.stubEnv('SUPERAGENT_DATA_DIR', dataDir)
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    await fs.promises.rm(dataDir, { recursive: true, force: true })
  })

  it('transcribes WAV with the picked model, and leaves other formats to the attachment', async () => {
    await install('nemotron-en')
    await install('nemotron-multilingual')
    const settings = { voice: { connections: { local: { sttModel: 'nemotron-multilingual' } } } }
    expect(await provider.transcribe(wav(1600), 'audio/wav', settings)).toBe('hello there')
    expect(worker.transcribe).toHaveBeenCalledWith(expect.objectContaining({ id: 'nemotron-multilingual' }), expect.any(Float32Array), 16_000)

    expect(await provider.transcribe(Buffer.from('OggS not a wav'), 'audio/ogg', settings)).toBe('')
    expect(worker.transcribe).toHaveBeenCalledTimes(1)
  })

  it('offers the voices of downloaded speech models, and speaks only with those', async () => {
    expect(provider.getTtsVoices()).toEqual([])
    expect(provider.resolveTtsVoice('pocket-tts:bria')).toBeUndefined()
    await expect(provider.getTtsConnection()).rejects.toThrow('No text-to-speech model is downloaded')

    await install('pocket-tts')
    expect(provider.resolveTtsVoice('aura-2-thalia-en', 'pocket-tts:loona')).toBe('pocket-tts:loona')
    expect(provider.resolveTtsVoice('supertonic-3:f1')).toBe('pocket-tts:bria')
    await expect(provider.synthesizeSpeech({ text: 'Hi', voice: 'supertonic-3:f1', speed: 1 })).rejects.toThrow('not downloaded')

    await provider.synthesizeSpeech({ text: 'Hi', voice: 'pocket-tts:loona', speed: 1.2 })
    expect(worker.synthesize).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'pocket-tts', family: 'pocket' }),
      { referenceClip: expect.stringMatching(/test_wavs[/\\]loona\.wav$/), speakerId: undefined },
      'Hi', 1.2, undefined, undefined,
    )
  })
})
