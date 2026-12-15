import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { findLocalVoiceModel } from './catalog'
import { isLocalModelInstalled, modelFilesDir, workerModelSpec } from './model-store'
import { decodeWav } from './wav'
import { voiceWorker } from './worker-host'

/**
 * The real worker on real models: opt in with LOCAL_VOICE_TEST_DATA_DIR, a
 * data dir where Settings → Voice downloaded Nemotron Speech (English) and
 * Pocket TTS. Skipped otherwise (CI has no models: they are half a gigabyte).
 *
 *   LOCAL_VOICE_TEST_DATA_DIR=~/path/to/data npx vitest run src/shared/lib/voice/local/voice-worker.models.test.ts
 */
const dataDir = process.env.LOCAL_VOICE_TEST_DATA_DIR

describe.skipIf(!dataDir)('the voice worker on downloaded models', () => {
  const stt = findLocalVoiceModel('nemotron-en')!
  const tts = findLocalVoiceModel('pocket-tts')!

  beforeAll(() => {
    vi.stubEnv('SUPERAGENT_DATA_DIR', dataDir!)
    if (!isLocalModelInstalled(stt) || !isLocalModelInstalled(tts)) throw new Error(`Download Nemotron Speech (English) and Pocket TTS into ${dataDir} first`)
  })
  afterAll(async () => {
    await voiceWorker.stop()
    vi.unstubAllEnvs()
  })

  it('dictates a clip streamed in 100 ms chunks, with finals and a closing finalized', async () => {
    const wav = decodeWav(fs.readFileSync(path.join(modelFilesDir(stt), 'test_wavs', '0.wav')))!
    expect(wav.sampleRate).toBe(16_000)
    const pcm = Int16Array.from(wav.samples, (sample) => Math.max(-1, Math.min(1, sample)) * 32767)
    const events: Array<{ type: string; text: string }> = []
    const session = await voiceWorker.openStt(workerModelSpec(stt), undefined, (type, text) => events.push({ type, text }), (message) => { throw new Error(message) })
    for (let i = 0; i < pcm.length; i += 1600) session.audio(new Uint8Array(pcm.slice(i, i + 1600).buffer))
    await session.close(true)

    const said = events.filter((event) => event.type === 'final').map((event) => event.text).join(' ').toLowerCase()
    expect(said).toContain('early nightfall')
    expect(said).toContain('yellow lamps')
    expect(events[0].type).toBe('speech_started')
    expect(events.at(-1)?.type).toBe('finalized')
  }, 60_000)

  it('speaks with a Pocket voice as 24 kHz PCM, which dictation reads back', async () => {
    const chunks: Uint8Array[] = []
    const voice = { referenceClip: path.join(modelFilesDir(tts), 'test_wavs', 'bria.wav') }
    for await (const chunk of voiceWorker.synthesize(workerModelSpec(tts), voice, 'The table is booked for seven people at eight tonight.', 1, undefined)) chunks.push(chunk)
    const bytes = Buffer.concat(chunks)
    expect(bytes.length / 2 / 24_000).toBeGreaterThan(1.5)

    const samples = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length >> 1)
    const heard = await voiceWorker.transcribe(workerModelSpec(stt), Float32Array.from(samples, (sample) => sample / 32768), 24_000)
    expect(heard.toLowerCase()).toMatch(/table.*booked.*seven/)
  }, 60_000)
})
