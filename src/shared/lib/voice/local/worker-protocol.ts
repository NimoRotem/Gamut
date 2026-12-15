/**
 * Messages between the host and the voice worker, the separate process that
 * runs the speech models. Both ends are this app's own code in the same
 * version, so these are plain types: structured clone carries them (typed
 * arrays included) over Electron's utility-process port or Node's IPC
 * channel with `serialization: 'advanced'`.
 */

export type ModelFamily = 'nemotron-streaming' | 'pocket' | 'supertonic'

/** What the worker needs to load a model: its family and the folder holding its files. */
export interface WorkerModelSpec {
  id: string
  family: ModelFamily
  dir: string
}

export interface WorkerTtsVoice {
  /** Pocket: absolute path to the reference clip. */
  referenceClip?: string
  /** Supertonic: speaker id. */
  speakerId?: number
}

export type HostToWorker =
  | { op: 'stt.open'; id: string; model: WorkerModelSpec; language?: string }
  /** 16 kHz, signed 16-bit little-endian mono PCM. */
  | { op: 'stt.audio'; id: string; pcm: Uint8Array }
  /** Turn what was heard so far into finals, keep listening. Answered by `finalized`. */
  | { op: 'stt.finalize'; id: string }
  /** End the session; with `flush`, the trailing finals and `finalized` come first. */
  | { op: 'stt.close'; id: string; flush: boolean }
  | { op: 'tts.start'; id: string; model: WorkerModelSpec; voice: WorkerTtsVoice; text: string; speed: number; language?: string }
  | { op: 'tts.cancel'; id: string }
  /** Whole-file transcription; float samples at any rate. Runs behind live dictation. */
  | { op: 'transcribe'; id: string; model: WorkerModelSpec; samples: Float32Array; sampleRate: number; language?: string }
  | { op: 'extract'; id: string; archive: string; dest: string }
  /** Drop a model's cached handles (it was deleted); sessions already using it keep theirs. */
  | { op: 'unload'; dir: string }
  | { op: 'shutdown' }

export type SttEventType = 'interim' | 'final' | 'speech_started' | 'speech_ended' | 'finalized'

export type WorkerToHost =
  | { ev: 'ready'; runtime: WorkerRuntimeInfo }
  | { ev: 'stt'; id: string; type: SttEventType; text: string }
  /** 24 kHz, signed 16-bit little-endian mono PCM, whatever the model's own rate. */
  | { ev: 'tts.audio'; id: string; pcm: Uint8Array }
  | { ev: 'done'; id: string; text?: string; stats?: Record<string, number> }
  | { ev: 'progress'; id: string; done: number; total: number }
  | { ev: 'error'; id: string; message: string }

export interface WorkerRuntimeInfo {
  /** The onnxruntime execution provider models run on: 'cpu', or 'cuda' when a GPU runtime loaded. */
  provider: string
  /** Where the native addon was loaded from, for diagnostics. */
  addon: string
  /** Why a GPU runtime that was present is not in use. */
  gpuFallbackReason?: string
  threads: number
}

/** The rate HTTP synthesis streams at (`TtsSynthesisProvider`), whatever the model's own. */
export const TTS_OUTPUT_SAMPLE_RATE = 24_000
export const STT_INPUT_SAMPLE_RATE = 16_000
