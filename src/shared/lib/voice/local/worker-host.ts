import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { fork, type ChildProcess } from 'node:child_process'
import type { HostToWorker, SttEventType, WorkerModelSpec, WorkerRuntimeInfo, WorkerToHost, WorkerTtsVoice } from './worker-protocol'
import { gpuCandidate } from './gpu-runtime'
import { background } from '../../background'

/**
 * The host's end of the voice worker (`voice-worker.ts`). The worker starts
 * on first use and is started again after a crash; a request in flight when
 * it dies fails with an error rather than hanging. Process handles stay in
 * this process: nothing here is shared state.
 */

export interface WorkerProcess {
  post(message: HostToWorker): void
  kill(): void
  onMessage(cb: (message: WorkerToHost) => void): void
  onExit(cb: (code: number | null) => void): void
}

type Listener = (message: WorkerToHost) => void

/**
 * How this process starts the worker. Node forks it (web server, tests); the
 * desktop app's entry point installs a launcher that starts an Electron
 * utility process instead (`main/voice-worker-launcher.ts`), so nothing here
 * imports Electron.
 */
export interface VoiceWorkerLauncher {
  /** The built worker file, and the arguments its runtime needs. */
  entry(): { file: string; execArgv: string[] }
  start(file: string, execArgv: string[], env: NodeJS.ProcessEnv): WorkerProcess
}

const nodeLauncher: VoiceWorkerLauncher = {
  entry() {
    const execArgv = ['--expose-gc']
    const here = fileURLToPath(import.meta.url)
    // Unbundled source (vite dev server, tsx): run the TypeScript worker through tsx.
    if (here.endsWith('.ts')) return { file: path.join(path.dirname(here), 'voice-worker.ts'), execArgv: [...execArgv, '--import', 'tsx'] }
    return { file: path.join(path.dirname(here), 'voice-worker.mjs'), execArgv }
  },
  start(file, execArgv, env) {
    const child: ChildProcess = fork(file, [], { execArgv, env, serialization: 'advanced', stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
    return {
      post: (message) => { child.send(message) },
      kill: () => { child.kill() },
      onMessage: (cb) => child.on('message', (message) => cb(message as WorkerToHost)),
      onExit: (cb) => child.on('exit', (code) => cb(code)),
    }
  },
}

// A function of this process, installed once by its entry point; not state.
let launcher: VoiceWorkerLauncher = nodeLauncher

export function installVoiceWorkerLauncher(installed: VoiceWorkerLauncher): void {
  launcher = installed
}

/** A GPU decodes a 560 ms chunk in about 10 ms; the CPU takes 40 to 100. Slower than this, the GPU is not worth it. */
const GPU_CHUNK_MS_MAX = 30
const GPU_PROBE_TIMEOUT_MS = 90_000

interface GpuProbeResult { used: boolean; reason?: string; chunkMs?: number }

/** Run the worker once in probe mode with the GPU runtime, in a process that may crash or hang. */
async function probeGpu(candidate: NonNullable<ReturnType<typeof gpuCandidate>>): Promise<GpuProbeResult> {
  const probe = await spawnWorker({ ...candidate.env, GAMUT_VOICE_PROBE_MODEL_DIR: candidate.probeModelDir })
  return new Promise<GpuProbeResult>((resolve) => {
    let settled = false
    const finish = (result: GpuProbeResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      probe.kill()
      resolve(result)
    }
    const timer = setTimeout(() => finish({ used: false, reason: 'The GPU probe did not finish in time' }), GPU_PROBE_TIMEOUT_MS)
    probe.onMessage((message) => {
      if (message.ev === 'done' && message.id === 'probe') {
        const chunkMs = message.stats?.chunkMs ?? -1
        finish(chunkMs > 0 && chunkMs <= GPU_CHUNK_MS_MAX
          ? { used: true, chunkMs }
          : { used: false, chunkMs, reason: `The GPU decoded a chunk in ${Math.round(chunkMs)} ms, no faster than the CPU` })
      } else if (message.ev === 'error' && message.id === 'probe') {
        finish({ used: false, reason: message.message })
      }
    })
    probe.onExit((code) => finish({ used: false, reason: `The GPU probe exited (code ${code})` }))
  })
}

// One probe per process: the machine's GPU does not change while it runs.
// Its result, once in, is kept beside the promise so `ensure()` can read it
// without waiting: nobody's first dictation waits on a probe.
let gpuProbe: Promise<GpuProbeResult> | null = null
let gpuProbeResult: (GpuProbeResult & { env: Record<string, string> }) | null = null

/** Start the probe if there is something to probe; it runs beside a CPU worker. */
function startGpuProbe(): void {
  if (gpuProbe) return
  const candidate = gpuCandidate()
  if (!candidate) return
  gpuProbe = probeGpu(candidate).catch((error: unknown) => ({ used: false, reason: error instanceof Error ? error.message : String(error) }))
  background(gpuProbe.then((result) => {
    gpuProbeResult = { ...result, env: candidate.env }
    console.log(result.used ? `[voice-worker] GPU probe passed: ${result.chunkMs?.toFixed(1)} ms per chunk; the next idle start uses the GPU` : `[voice-worker] GPU not used: ${result.reason}`)
  }), { name: 'voice-worker.gpu-probe' })
}

async function spawnWorker(extraEnv: Record<string, string>): Promise<WorkerProcess> {
  const { file, execArgv } = launcher.entry()
  return launcher.start(file, execArgv, { ...process.env, ...extraEnv })
}

class VoiceWorkerHost {
  private worker: Promise<WorkerProcess> | null = null
  private readonly listeners = new Map<string, Listener>()
  private runtimeInfo: WorkerRuntimeInfo | null = null
  private stopping = false
  private onGpu = false

  /**
   * A probe that passed after this worker started on the CPU: let the worker
   * go while nothing is using it, so the next start runs on the GPU. Called
   * at the top of each request, before it registers anything.
   */
  private swapToGpuIfIdle(): void {
    startGpuProbe()
    if (!this.worker || this.onGpu || !gpuProbeResult?.used || this.listeners.size > 0) return
    const previous = this.worker
    this.worker = null
    this.runtimeInfo = null
    background(previous.then((worker) => worker.kill()).catch(() => {}), { name: 'voice-worker.swap-to-gpu' })
  }

  private ensure(): Promise<WorkerProcess> {
    startGpuProbe()
    const gpu = gpuProbeResult?.used ? gpuProbeResult.env : null
    if (!this.worker) {
      this.stopping = false
      this.onGpu = gpu !== null
      const starting = spawnWorker(gpu ?? {}).then((worker) => {
        // A worker that was replaced (swapped for a GPU one, or stopped) no longer speaks for this host.
        worker.onMessage((message) => { if (this.worker === starting) this.dispatch(message) })
        worker.onExit((code) => {
          if (this.worker !== starting) return
          this.worker = null
          this.runtimeInfo = null
          // Everyone waiting hears about it, so nothing hangs on a dead worker.
          const waiting = [...this.listeners.entries()]
          this.listeners.clear()
          if (!this.stopping) console.warn(`[voice-worker] exited with code ${code}; ${waiting.length} request(s) failed`)
          for (const [id, listener] of waiting) listener({ ev: 'error', id, message: 'The voice engine stopped unexpectedly. Try again.' })
        })
        return worker
      })
      starting.catch(() => { if (this.worker === starting) this.worker = null })
      this.worker = starting
    }
    return this.worker
  }

  private dispatch(message: WorkerToHost): void {
    if (message.ev === 'ready') {
      this.runtimeInfo = message.runtime
      console.log(`[voice-worker] ready: provider=${message.runtime.provider} threads=${message.runtime.threads}${message.runtime.gpuFallbackReason ? ` (GPU not used: ${message.runtime.gpuFallbackReason})` : ''}`)
      return
    }
    this.listeners.get(message.id)?.(message)
  }

  private async post(message: HostToWorker): Promise<void> {
    const worker = await this.ensure()
    worker.post(message)
  }

  /** Post without waiting; a worker that cannot start fails the request through `onFail`. */
  private postSoon(message: HostToWorker, onFail: (error: Error) => void = () => {}): void {
    background(this.post(message).catch((error: unknown) => onFail(error instanceof Error ? error : new Error(String(error)))), { name: `voice-worker.${message.op}` })
  }

  runtime(): WorkerRuntimeInfo | null {
    return this.runtimeInfo
  }

  /** A live dictation session; events arrive in order through `onEvent` until `close`. */
  async openStt(model: WorkerModelSpec, language: string | undefined, onEvent: (type: SttEventType, text: string) => void, onError: (message: string) => void): Promise<SttHandle> {
    // Before this request registers anything, so an idle CPU worker can be swapped for a GPU one.
    this.swapToGpuIfIdle()
    const id = randomUUID()
    const opened = new Promise<void>((resolve, reject) => {
      this.listeners.set(`${id}:open`, (message) => {
        this.listeners.delete(`${id}:open`)
        if (message.ev === 'error') reject(new Error(message.message))
        else resolve()
      })
    })
    let isOpen = false
    let closed = false
    let closeResolve: (() => void) | null = null
    this.listeners.set(id, (message) => {
      if (message.ev === 'stt') onEvent(message.type, message.text)
      else if (message.ev === 'error') {
        this.listeners.delete(id)
        // An open that failed reports under the session's own id, and only through the open.
        this.listeners.get(`${id}:open`)?.(message)
        if (isOpen && !closed) onError(message.message)
        // A failed session posts nothing more: no audio, and no close that would start a worker for it.
        closed = true
        closeResolve?.()
      } else if (message.ev === 'done') {
        this.listeners.delete(id)
        closeResolve?.()
      }
    })
    try {
      await this.post({ op: 'stt.open', id, model, language })
      await opened
    } catch (error) {
      this.listeners.delete(id)
      this.listeners.delete(`${id}:open`)
      throw error
    }
    isOpen = true
    return {
      audio: (pcm) => { if (!closed) this.postSoon({ op: 'stt.audio', id, pcm }) },
      finalize: () => { if (!closed) this.postSoon({ op: 'stt.finalize', id }) },
      close: (flush) => {
        if (closed) return Promise.resolve()
        closed = !flush
        return new Promise<void>((resolve) => {
          closeResolve = () => { closed = true; resolve() }
          this.postSoon({ op: 'stt.close', id, flush }, () => closeResolve?.())
        })
      },
    }
  }

  /** Streams 24 kHz int16 PCM as the model produces it; aborting stops the synthesis. */
  synthesize(model: WorkerModelSpec, voice: WorkerTtsVoice, text: string, speed: number, language: string | undefined, signal?: AbortSignal): ReadableStream<Uint8Array> {
    this.swapToGpuIfIdle()
    const id = randomUUID()
    const cancel = () => {
      this.listeners.delete(id)
      this.postSoon({ op: 'tts.cancel', id })
    }
    return new ReadableStream<Uint8Array>({
      start: (controller) => {
        if (signal?.aborted) { controller.error(signal.reason); return }
        signal?.addEventListener('abort', () => {
          cancel()
          try { controller.error(signal.reason) } catch { /* already closed */ }
        }, { once: true })
        this.listeners.set(id, (message) => {
          if (message.ev === 'tts.audio') controller.enqueue(message.pcm)
          else if (message.ev === 'done') {
            this.listeners.delete(id)
            controller.close()
          } else if (message.ev === 'error') {
            this.listeners.delete(id)
            console.warn(`[voice-worker] speech synthesis failed: ${message.message}`)
            controller.error(new Error(message.message))
          }
        })
        this.postSoon({ op: 'tts.start', id, model, voice, text, speed, language }, (error) => {
          this.listeners.delete(id)
          controller.error(error)
        })
      },
      cancel,
    })
  }

  transcribe(model: WorkerModelSpec, samples: Float32Array, sampleRate: number, language?: string): Promise<string> {
    this.swapToGpuIfIdle()
    const id = randomUUID()
    return new Promise<string>((resolve, reject) => {
      this.listeners.set(id, (message) => {
        if (message.ev === 'done') { this.listeners.delete(id); resolve(message.text ?? '') }
        else if (message.ev === 'error') { this.listeners.delete(id); reject(new Error(message.message)) }
      })
      this.postSoon({ op: 'transcribe', id, model, samples, sampleRate, language }, (error) => {
        this.listeners.delete(id)
        reject(error)
      })
    })
  }

  /** Let a deleted model go, if a worker is running; never starts one for it. */
  unload(model: WorkerModelSpec): void {
    if (!this.worker) return
    this.postSoon({ op: 'unload', dir: model.dir })
  }

  extract(archive: string, dest: string, onProgress: (done: number, total: number) => void): Promise<void> {
    const id = randomUUID()
    return new Promise<void>((resolve, reject) => {
      this.listeners.set(id, (message) => {
        if (message.ev === 'progress') onProgress(message.done, message.total)
        else if (message.ev === 'done') { this.listeners.delete(id); resolve() }
        else if (message.ev === 'error') { this.listeners.delete(id); reject(new Error(message.message)) }
      })
      this.postSoon({ op: 'extract', id, archive, dest }, (error) => {
        this.listeners.delete(id)
        reject(error)
      })
    })
  }

  async stop(): Promise<void> {
    const worker = this.worker
    if (!worker) return
    this.stopping = true
    this.worker = null
    this.runtimeInfo = null
    const running = await worker.catch(() => null)
    running?.kill()
    // Its exit is no longer this host's to report: tell whoever was waiting here.
    const waiting = [...this.listeners.entries()]
    this.listeners.clear()
    for (const [id, listener] of waiting) listener({ ev: 'error', id, message: 'The voice engine was stopped.' })
  }
}

export interface SttHandle {
  audio(pcm: Uint8Array): void
  finalize(): void
  /** Resolves once the worker has let the session go (after the trailing finals, with `flush`). */
  close(flush: boolean): Promise<void>
}

export const voiceWorker = new VoiceWorkerHost()
