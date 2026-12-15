import fs from 'node:fs'
import path from 'node:path'
import { getDataDir } from '../../config/data-dir'
import { installedLocalModels, modelFilesDir } from './model-store'

/**
 * Opportunistic GPU use. The npm package's native library runs on the CPU
 * everywhere. On Linux x64 with an NVIDIA driver, a GPU runtime (sherpa-onnx's
 * CUDA build of the same version, plus the cuDNN it needs) can sit in the data
 * dir; when it does, the worker loads the addon from there and asks for the
 * `cuda` execution provider for speech-to-text. A throwaway probe process
 * tries it first: a runtime missing part of cuDNN aborts the process or
 * hangs a decode for good, and the CPU package is used whenever the probe
 * fails, times out, or decodes no faster than the CPU would.
 *
 * `GAMUT_VOICE_GPU=0` turns it off.
 */
export function gpuRuntimeDir(): string {
  return path.join(getDataDir(), 'voice-runtime', 'cuda')
}

/** The kernel driver is loaded: an NVIDIA GPU is there to use. No process is run to find out. */
export function hasNvidiaDriver(): boolean {
  return process.platform === 'linux' && fs.existsSync('/proc/driver/nvidia/version')
}

export function gpuRuntimeSupported(): boolean {
  return process.platform === 'linux' && process.arch === 'x64'
}

export interface GpuRuntimeStatus {
  supported: boolean
  driver: boolean
  installed: boolean
}

export function gpuRuntimeStatus(): GpuRuntimeStatus {
  return {
    supported: gpuRuntimeSupported(),
    driver: hasNvidiaDriver(),
    installed: fs.existsSync(path.join(gpuRuntimeDir(), 'sherpa-onnx.node')),
  }
}

/**
 * What the worker would need to try the GPU: the runtime's addon, and a
 * downloaded speech-to-text model with an encoder built for the GPU (the
 * int8 encoders run slower there than on the CPU). Null when anything is
 * missing; whether it actually works is for the probe (`worker-host.ts`).
 */
export function gpuCandidate(): { env: Record<string, string>; probeModelDir: string } | null {
  if (process.env.GAMUT_VOICE_GPU === '0' || !gpuRuntimeSupported() || !hasNvidiaDriver()) return null
  if (!fs.existsSync(path.join(gpuRuntimeDir(), 'sherpa-onnx.node'))) return null
  const model = installedLocalModels('stt').find((entry) => fs.existsSync(path.join(modelFilesDir(entry), 'encoder.gpu.onnx')))
  if (!model) return null
  // The runtime's libraries carry RUNPATH $ORIGIN, so they find each other without LD_LIBRARY_PATH.
  return { env: { GAMUT_VOICE_GPU_ADDON: path.join(gpuRuntimeDir(), 'sherpa-onnx.node') }, probeModelDir: modelFilesDir(model) }
}
