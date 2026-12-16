/**
 * The voice worker: a process of its own that runs the local speech models
 * with sherpa-onnx, so the host's event loop never waits on a decode. Started
 * by `worker-host.ts` as an Electron utility process (desktop) or a forked
 * Node process (web server), always with `--expose-gc`: sherpa frees a
 * stream only from a GC finalizer, so without a collection after each
 * utterance memory grows about 7 MB a time.
 *
 * Live dictation comes first: its audio is decoded as it arrives, while a
 * whole-file transcription is fed a second at a time and yields between
 * steps, so a long file never holds up what someone is saying.
 */
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { PassThrough, Transform } from 'node:stream'
import bunzip from 'unbzip2-stream'
import type { HostToWorker, WorkerModelSpec, WorkerToHost, SttEventType } from './worker-protocol'
import { background } from '../../background'
import { extractTarToEnd } from '../../utils/archive-extraction'
import { STT_INPUT_SAMPLE_RATE, TTS_OUTPUT_SAMPLE_RATE } from './worker-protocol'

/* eslint-disable @typescript-eslint/no-explicit-any -- the native addon is untyped */
type Addon = Record<string, (...args: any[]) => any>

const requireHere = createRequire(import.meta.url)
const THREADS = Number(process.env.GAMUT_VOICE_THREADS) || 2
/** Models unused this long are let go; loading one again takes a second or two. */
const IDLE_UNLOAD_MS = 10 * 60_000
/** Silence fed after the last audio, so a streaming model decodes its final chunk. */
const TAIL_PADDING_S = 0.8
/**
 * Silence fed when a stream opens: the streaming encoder mangles a first word
 * that starts on the very first frame ("Hello there" heard as "There").
 */
const LEAD_PRIMING_S = 0.3
/** A transcription feeds this much audio per step before letting live work in. */
const TRANSCRIBE_STEP_S = 1

// ---------------------------------------------------------------------------
// Channel: an Electron utility process has `process.parentPort`; a forked
// Node process has `process.send`.

const parentPort = (process as any).parentPort as { on(event: 'message', cb: (e: { data: HostToWorker }) => void): void; postMessage(message: WorkerToHost): void } | undefined

function send(message: WorkerToHost): void {
  if (parentPort) parentPort.postMessage(message)
  else process.send?.(message)
}

function onMessage(handler: (message: HostToWorker) => void): void {
  if (parentPort) parentPort.on('message', (event) => handler(event.data))
  else process.on('message', (message) => handler(message as HostToWorker))
}

// ---------------------------------------------------------------------------
// Addon: the npm platform package by default; a GPU runtime the host
// downloaded when it names one. A GPU runtime that cannot load falls back to
// the CPU package, and says why.

async function loadAddon(): Promise<{ addon: Addon; path: string; provider: string; gpuFallbackReason?: string }> {
  const gpuAddon = process.env.GAMUT_VOICE_GPU_ADDON
  let gpuFallbackReason: string | undefined
  if (gpuAddon) {
    try {
      return { addon: requireHere(gpuAddon) as Addon, path: gpuAddon, provider: 'cuda' }
    } catch (error) {
      gpuFallbackReason = error instanceof Error ? error.message.split('\n')[0] : String(error)
    }
  }
  // Imported only now, and only on this path: loading it pins the CPU
  // onnxruntime library, which a GPU runtime's addon could not replace. A
  // literal specifier, so the bundlers keep it external and see it.
  const imported = await import('sherpa-onnx-node/addon.js') as { default?: Addon } & Addon
  return { addon: imported.default ?? imported, path: requireHere.resolve('sherpa-onnx-node/addon.js'), provider: 'cpu', gpuFallbackReason }
}

let runtime!: Awaited<ReturnType<typeof loadAddon>>
let addon!: Addon
let provider = 'cpu'

// ---------------------------------------------------------------------------
// Model cache

interface Loaded<T> { handle: T; lastUsed: number }
const recognizers = new Map<string, Loaded<unknown>>()
const synthesizers = new Map<string, Loaded<unknown> & { sampleRate: number }>()
const referenceClips = new Map<string, { samples: Float32Array; sampleRate: number }>()

function file(dir: string, ...candidates: string[]): string {
  for (const name of candidates) {
    const full = path.join(dir, name)
    if (fs.existsSync(full)) return full
  }
  throw new Error(`Model file missing: ${candidates[0]} in ${dir}`)
}

/**
 * The GPU runs speech-to-text only, and only with an encoder built for it
 * (`encoder.gpu.onnx`: fp16, depthwise convs as 2-D). The int8 models run
 * slower on CUDA than on the CPU, since their quantized ops have no CUDA
 * kernels, so without that encoder the CPU does the work.
 */
function sttProvider(model: WorkerModelSpec): string {
  return provider !== 'cpu' && fs.existsSync(path.join(model.dir, GPU_ENCODER)) ? provider : 'cpu'
}
const GPU_ENCODER = 'encoder.gpu.onnx'

function recognizerConfig(model: WorkerModelSpec, onProvider: string) {
  return {
    featConfig: { sampleRate: STT_INPUT_SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      transducer: {
        encoder: onProvider === 'cpu' ? file(model.dir, 'encoder.int8.onnx', 'encoder.onnx') : file(model.dir, GPU_ENCODER),
        decoder: file(model.dir, 'decoder.int8.onnx', 'decoder.onnx'),
        joiner: file(model.dir, 'joiner.int8.onnx', 'joiner.onnx'),
      },
      tokens: file(model.dir, 'tokens.txt'),
      numThreads: THREADS,
      provider: onProvider,
      debug: 0,
    },
    decodingMethod: 'greedy_search',
    enableEndpoint: 1,
    // No words yet: a long pause ends nothing worth sending.
    rule1MinTrailingSilence: 2.4,
    // After words: this much silence ends the utterance (Deepgram's utterance_end is 1 s).
    rule2MinTrailingSilence: 1.0,
    rule3MinUtteranceLength: 60,
  }
}

/** Try the GPU provider once; if the model will not build there, run everything on the CPU from then on. */
function withProviderFallback<T>(build: (onProvider: string) => T): T {
  if (provider === 'cpu') return build('cpu')
  try {
    return build(provider)
  } catch (error) {
    runtime.gpuFallbackReason = error instanceof Error ? error.message : String(error)
    provider = 'cpu'
    send({ ev: 'ready', runtime: runtimeInfo() })
    return build('cpu')
  }
}

function warmUp(handle: unknown): number[] {
  const stream = addon.createOnlineStream(handle)
  const timings: number[] = []
  // Low noise rather than silence, so every layer does real work.
  const second = Float32Array.from({ length: STT_INPUT_SAMPLE_RATE }, () => (Math.random() - 0.5) * 0.01)
  for (let i = 0; i < 3; i++) {
    addon.acceptWaveformOnline(stream, { samples: second, sampleRate: STT_INPUT_SAMPLE_RATE })
    while (addon.isOnlineStreamReady(handle, stream)) {
      const started = performance.now()
      addon.decodeOnlineStream(handle, stream)
      timings.push(performance.now() - started)
    }
  }
  return timings
}

function recognizer(model: WorkerModelSpec): unknown {
  const cached = recognizers.get(model.dir)
  if (cached) { cached.lastUsed = Date.now(); return cached.handle }
  const onProvider = sttProvider(model)
  const handle = onProvider === 'cpu'
    ? addon.createOnlineRecognizer(recognizerConfig(model, 'cpu'))
    : withProviderFallback((chosen) => addon.createOnlineRecognizer(recognizerConfig(model, chosen)))
  // cuDNN builds its plans on the first decode (about half a second): do it now, not on someone's first word.
  if (onProvider !== 'cpu') warmUp(handle)
  recognizers.set(model.dir, { handle, lastUsed: Date.now() })
  return handle
}

async function synthesizer(model: WorkerModelSpec): Promise<{ handle: unknown; sampleRate: number }> {
  const cached = synthesizers.get(model.dir)
  if (cached) { cached.lastUsed = Date.now(); return cached }
  const config = (onProvider: string) => {
    const common = { numThreads: THREADS, provider: onProvider, debug: 0 }
    if (model.family === 'pocket') {
      return { model: { ...common, pocket: {
        lmFlow: file(model.dir, 'lm_flow.int8.onnx', 'lm_flow.onnx'),
        lmMain: file(model.dir, 'lm_main.int8.onnx', 'lm_main.onnx'),
        encoder: file(model.dir, 'encoder.onnx', 'encoder.int8.onnx'),
        decoder: file(model.dir, 'decoder.int8.onnx', 'decoder.onnx'),
        textConditioner: file(model.dir, 'text_conditioner.onnx'),
        vocabJson: file(model.dir, 'vocab.json'),
        tokenScoresJson: file(model.dir, 'token_scores.json'),
      } }, maxNumSentences: 1 }
    }
    if (model.family === 'supertonic') {
      return { model: { ...common, supertonic: {
        durationPredictor: file(model.dir, 'duration_predictor.int8.onnx', 'duration_predictor.onnx'),
        textEncoder: file(model.dir, 'text_encoder.int8.onnx', 'text_encoder.onnx'),
        vectorEstimator: file(model.dir, 'vector_estimator.int8.onnx', 'vector_estimator.onnx'),
        vocoder: file(model.dir, 'vocoder.int8.onnx', 'vocoder.onnx'),
        ttsJson: file(model.dir, 'tts.json'),
        unicodeIndexer: file(model.dir, 'unicode_indexer.bin'),
        voiceStyle: file(model.dir, 'voice.bin'),
      } }, maxNumSentences: 1 }
    }
    throw new Error(`Not a speech synthesis model: ${model.family}`)
  }
  // Speech is generated a step at a time with batch size 1: the GPU spends it
  // on launches and KV-cache copies, and is slower than the CPU. Always the CPU.
  const handle = await addon.createOfflineTtsAsync(config('cpu'))
  const loaded = { handle, sampleRate: addon.getOfflineTtsSampleRate(handle) as number, lastUsed: Date.now() }
  synthesizers.set(model.dir, loaded)
  return loaded
}

function referenceClip(file: string) {
  let clip = referenceClips.get(file)
  if (!clip) {
    // Electron refuses N-API external buffers (V8's memory cage); sherpa makes them unless told not to.
    const wave = addon.readWave(file, false) as { samples: Float32Array; sampleRate: number }
    clip = { samples: wave.samples, sampleRate: wave.sampleRate }
    referenceClips.set(file, clip)
  }
  return clip
}

// The worker's own timer: it is a process apart, with no task manager, and
// this only frees its memory.
const unloadTimer = setInterval(() => {
  const cutoff = Date.now() - IDLE_UNLOAD_MS
  let dropped = false
  for (const [dir, loaded] of recognizers) {
    if (loaded.lastUsed < cutoff && ![...sessions.values()].some((session) => session.dir === dir)) { recognizers.delete(dir); dropped = true }
  }
  for (const [dir, loaded] of synthesizers) {
    if (loaded.lastUsed < cutoff && !ttsBusy) { synthesizers.delete(dir); dropped = true }
  }
  if (dropped) collect()
}, 60_000)
unloadTimer.unref()

function collect(): void {
  // Sherpa frees streams from GC finalizers, which need a turn of the loop to run.
  ;(globalThis as { gc?: () => void }).gc?.()
}

// ---------------------------------------------------------------------------
// PCM helpers

function int16ToFloat(pcm: Uint8Array): Float32Array {
  // Node's IPC hands bytes over in pooled Buffers at any offset; an Int16Array needs an even one.
  const aligned = pcm.byteOffset % 2 === 0 ? pcm : new Uint8Array(pcm)
  const samples = new Int16Array(aligned.buffer, aligned.byteOffset, aligned.byteLength >> 1)
  const out = new Float32Array(samples.length)
  for (let i = 0; i < samples.length; i++) out[i] = samples[i] / 32768
  return out
}

function floatToInt16Bytes(samples: Float32Array): Uint8Array {
  const out = new Int16Array(samples.length)
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    out[i] = s < 0 ? s * 32768 : s * 32767
  }
  return new Uint8Array(out.buffer)
}

/** Linear resampler that keeps its place across chunks, so a stream of chunks resamples as one signal. */
class StreamResampler {
  private position = 0
  private last = 0
  constructor(private readonly from: number, private readonly to: number) {}
  push(input: Float32Array): Float32Array {
    if (this.from === this.to) return input
    const step = this.from / this.to
    const out: number[] = []
    // `position` is measured from the sample before input[0] (the previous chunk's last).
    while (this.position < input.length) {
      const index = Math.floor(this.position)
      const frac = this.position - index
      const a = index === 0 ? this.last : input[index - 1]
      const b = input[index]
      out.push(a + (b - a) * frac)
      this.position += step
    }
    this.position -= input.length
    if (input.length) this.last = input[input.length - 1]
    return Float32Array.from(out)
  }
}

function resampleAll(samples: Float32Array, from: number, to: number): Float32Array {
  return new StreamResampler(from, to).push(samples)
}

// ---------------------------------------------------------------------------
// Live dictation

interface SttSession {
  id: string
  dir: string
  recognizer: unknown
  stream: unknown
  language?: string
  /** Text of the utterance in progress, as last sent. */
  partial: string
  speaking: boolean
}
const sessions = new Map<string, SttSession>()

function emitStt(id: string, type: SttEventType, text = ''): void {
  send({ ev: 'stt', id, type, text })
}

function newStream(recognizerHandle: unknown, language?: string): unknown {
  const stream = addon.createOnlineStream(recognizerHandle)
  if (language) addon.onlineStreamSetOption(stream, 'language', language)
  addon.acceptWaveformOnline(stream, { samples: new Float32Array(Math.round(STT_INPUT_SAMPLE_RATE * LEAD_PRIMING_S)), sampleRate: STT_INPUT_SAMPLE_RATE })
  return stream
}

function resultText(session: { recognizer: unknown; stream: unknown }): string {
  try {
    const result = JSON.parse(addon.getOnlineStreamResultAsJson(session.recognizer, session.stream) as string) as { text?: string }
    return (result.text ?? '').trim()
  } catch {
    return ''
  }
}

function decodeReady(session: { recognizer: unknown; stream: unknown }): void {
  while (addon.isOnlineStreamReady(session.recognizer, session.stream)) addon.decodeOnlineStream(session.recognizer, session.stream)
}

/** After decoding: say what changed, and close the utterance at an endpoint. */
function advance(session: SttSession): void {
  const text = resultText(session)
  if (text && !session.speaking) {
    session.speaking = true
    emitStt(session.id, 'speech_started')
  }
  if (text !== session.partial) {
    session.partial = text
    if (text) emitStt(session.id, 'interim', text)
  }
  if (addon.isEndpoint(session.recognizer, session.stream)) {
    endUtterance(session)
  }
}

function endUtterance(session: SttSession): void {
  const text = resultText(session)
  if (text) emitStt(session.id, 'final', text)
  addon.reset(session.recognizer, session.stream)
  session.partial = ''
  if (session.speaking) {
    session.speaking = false
    emitStt(session.id, 'speech_ended')
  }
}

/** Decode what is still buffered, by feeding silence behind it, then end the utterance. */
function flushUtterance(session: SttSession): void {
  addon.acceptWaveformOnline(session.stream, { samples: new Float32Array(Math.round(STT_INPUT_SAMPLE_RATE * TAIL_PADDING_S)), sampleRate: STT_INPUT_SAMPLE_RATE })
  decodeReady(session)
  endUtterance(session)
}

function openStt(id: string, model: WorkerModelSpec, language?: string): void {
  const handle = recognizer(model)
  sessions.set(id, { id, dir: model.dir, recognizer: handle, stream: newStream(handle, language), language, partial: '', speaking: false })
}

function closeStt(id: string, flush: boolean): void {
  const session = sessions.get(id)
  if (!session) return
  sessions.delete(id)
  if (flush) {
    flushUtterance(session)
    emitStt(id, 'finalized')
  }
  send({ ev: 'done', id })
  setImmediate(collect)
}

// ---------------------------------------------------------------------------
// Speech synthesis: one at a time per worker, cancellable between chunks.

let ttsBusy = false
const ttsQueue: Array<() => Promise<void>> = []
const cancelledTts = new Set<string>()

function enqueueTts(work: () => Promise<void>): void {
  ttsQueue.push(work)
  if (!ttsBusy) background(drainTts(), { name: 'voice-worker.tts-queue' })
}

async function drainTts(): Promise<void> {
  ttsBusy = true
  while (ttsQueue.length) {
    const work = ttsQueue.shift()!
    await work().catch(() => {})
  }
  ttsBusy = false
}

function startTts(message: Extract<HostToWorker, { op: 'tts.start' }>): void {
  enqueueTts(async () => {
    const { id } = message
    if (cancelledTts.delete(id)) return
    const started = Date.now()
    try {
      const tts = await synthesizer(message.model)
      const resampler = new StreamResampler(tts.sampleRate, TTS_OUTPUT_SAMPLE_RATE)
      const generationConfig: Record<string, unknown> = { speed: message.speed, extra: {} }
      if (message.voice.referenceClip) {
        const clip = referenceClip(message.voice.referenceClip)
        generationConfig.referenceAudio = clip.samples
        generationConfig.referenceSampleRate = clip.sampleRate
      }
      if (message.voice.speakerId !== undefined) generationConfig.sid = message.voice.speakerId
      if (message.model.family === 'supertonic') generationConfig.extra = { lang: message.language ?? 'en' }
      let firstChunkMs: number | undefined
      let samples = 0
      await addon.offlineTtsGenerateAsyncWithConfig(tts.handle, {
        text: message.text,
        enableExternalBuffer: false,
        generationConfig,
        callback: (info: { samples: Float32Array }) => {
          if (cancelledTts.has(id)) return 0
          firstChunkMs ??= Date.now() - started
          samples += info.samples.length
          const out = resampler.push(info.samples)
          if (out.length) send({ ev: 'tts.audio', id, pcm: floatToInt16Bytes(out) })
          return 1
        },
      })
      if (cancelledTts.delete(id)) return
      send({ ev: 'done', id, stats: { firstChunkMs: firstChunkMs ?? -1, totalMs: Date.now() - started, audioMs: Math.round(samples / tts.sampleRate * 1000) } })
    } catch (error) {
      cancelledTts.delete(id)
      send({ ev: 'error', id, message: error instanceof Error ? error.message : 'Speech synthesis failed' })
    }
  })
}

// ---------------------------------------------------------------------------
// Whole-file transcription

async function transcribe(message: Extract<HostToWorker, { op: 'transcribe' }>): Promise<void> {
  const { id } = message
  const samples = resampleAll(message.samples, message.sampleRate, STT_INPUT_SAMPLE_RATE)
  const handle = recognizer(message.model)
  const session = { recognizer: handle, stream: newStream(handle, message.language) }
  const texts: string[] = []
  const step = STT_INPUT_SAMPLE_RATE * TRANSCRIBE_STEP_S
  const started = Date.now()
  for (let offset = 0; offset < samples.length; offset += step) {
    addon.acceptWaveformOnline(session.stream, { samples: samples.subarray(offset, offset + step), sampleRate: STT_INPUT_SAMPLE_RATE })
    decodeReady(session)
    if (addon.isEndpoint(handle, session.stream)) {
      const text = resultText(session)
      if (text) texts.push(text)
      addon.reset(handle, session.stream)
    }
    if (offset % (step * 10) === 0) send({ ev: 'progress', id, done: offset, total: samples.length })
    // Let live dictation's audio in between steps.
    await new Promise((resolve) => setImmediate(resolve))
  }
  addon.acceptWaveformOnline(session.stream, { samples: new Float32Array(Math.round(STT_INPUT_SAMPLE_RATE * TAIL_PADDING_S)), sampleRate: STT_INPUT_SAMPLE_RATE })
  addon.inputFinished(session.stream)
  decodeReady(session)
  const tail = resultText(session)
  if (tail) texts.push(tail)
  send({ ev: 'done', id, text: texts.join(' '), stats: { totalMs: Date.now() - started, audioMs: Math.round(samples.length / STT_INPUT_SAMPLE_RATE * 1000) } })
  setImmediate(collect)
}

// ---------------------------------------------------------------------------
// Model archives: verified by the host, unpacked here because bzip2 in
// JavaScript is CPU work the host should not do.

async function extract(message: Extract<HostToWorker, { op: 'extract' }>): Promise<void> {
  const { id, archive, dest } = message
  const total = (await fs.promises.stat(archive)).size
  let done = 0
  let lastReport = 0
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      done += chunk.length
      if (done - lastReport > 4 * 1024 * 1024) {
        lastReport = done
        send({ ev: 'progress', id, done, total })
      }
      callback(null, chunk)
    },
  })
  await fs.promises.mkdir(dest, { recursive: true })
  await pipeline(
    fs.createReadStream(archive),
    counter,
    bunzip(),
    // unbzip2-stream uses a legacy stream. Bridge its output for async iteration.
    new PassThrough(),
    (source) => extractTarToEnd(source[Symbol.asyncIterator](), {
      cwd: dest,
      // Only plain files and folders: a model archive has no reason to hold links.
      filter: (_path, { type }) => type === 'File' || type === 'OldFile' || type === 'Directory',
    }),
  )
  send({ ev: 'done', id })
}

// ---------------------------------------------------------------------------

function runtimeInfo() {
  return { provider, addon: runtime.path, gpuFallbackReason: runtime.gpuFallbackReason, threads: THREADS }
}

function fail(id: string, error: unknown): void {
  send({ ev: 'error', id, message: error instanceof Error ? error.message : String(error) })
}

function handle(message: HostToWorker): void {
  try {
    switch (message.op) {
      case 'stt.open':
        openStt(message.id, message.model, message.language)
        send({ ev: 'done', id: `${message.id}:open` })
        return
      case 'stt.audio': {
        const session = sessions.get(message.id)
        if (!session) return
        addon.acceptWaveformOnline(session.stream, { samples: int16ToFloat(message.pcm), sampleRate: STT_INPUT_SAMPLE_RATE })
        decodeReady(session)
        advance(session)
        return
      }
      case 'stt.finalize': {
        const session = sessions.get(message.id)
        if (!session) return
        flushUtterance(session)
        emitStt(message.id, 'finalized')
        return
      }
      case 'stt.close':
        closeStt(message.id, message.flush)
        return
      case 'tts.start':
        startTts(message)
        return
      case 'tts.cancel':
        cancelledTts.add(message.id)
        return
      case 'transcribe':
        background(transcribe(message).catch((error) => fail(message.id, error)), { name: 'voice-worker.transcribe' })
        return
      case 'extract':
        background(extract(message).catch((error) => fail(message.id, error)), { name: 'voice-worker.extract' })
        return
      case 'unload':
        recognizers.delete(message.dir)
        synthesizers.delete(message.dir)
        for (const clip of referenceClips.keys()) if (clip.startsWith(message.dir)) referenceClips.delete(clip)
        setImmediate(collect)
        return
      case 'shutdown':
        process.exit(0)
    }
  } catch (error) {
    fail('id' in message ? message.id : 'worker', error)
  }
}

// Messages that arrive while the addon loads wait for it, in order.
const loaded = loadAddon().then((result) => {
  runtime = result
  addon = result.addon
  provider = result.provider
})
onMessage((message) => {
  background(loaded.then(() => handle(message), (error: unknown) => fail('id' in message ? message.id : 'worker', error)), { name: 'voice-worker.message' })
})

/**
 * Probe mode (`GAMUT_VOICE_PROBE_MODEL_DIR`): load the model on the GPU,
 * decode a few seconds, report the time per chunk, and exit. The host runs
 * this in a throwaway process first, because a GPU runtime missing a cuDNN
 * library can abort the process or hang a call for good.
 */
background(loaded.then(() => {
  const probeDir = process.env.GAMUT_VOICE_PROBE_MODEL_DIR
  if (!probeDir) {
    send({ ev: 'ready', runtime: runtimeInfo() })
    return
  }
  try {
    const model: WorkerModelSpec = { id: 'probe', family: 'nemotron-streaming', dir: probeDir }
    const onProvider = sttProvider(model)
    if (onProvider === 'cpu') throw new Error(runtime.gpuFallbackReason ?? 'No GPU runtime or GPU encoder to probe')
    const handle = addon.createOnlineRecognizer(recognizerConfig(model, onProvider))
    const timings = warmUp(handle).slice(1).sort((a, b) => a - b)
    send({ ev: 'done', id: 'probe', stats: { chunkMs: timings[Math.floor(timings.length / 2)] ?? -1 } })
  } catch (error) {
    send({ ev: 'error', id: 'probe', message: error instanceof Error ? error.message : String(error) })
  }
  setTimeout(() => process.exit(0), 100)
}, (error: unknown) => {
  // No addon at all: nothing this worker can do. The host fails what it sent.
  console.error('[voice-worker] could not load sherpa-onnx:', error)
  process.exit(1)
}), { name: 'voice-worker.start' })
