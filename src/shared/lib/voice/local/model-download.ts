import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { z } from 'zod'
import { appState, defineNamespace, reduceRecord } from '../../app-state'
import { Task, taskManager, type TaskContext, type TaskResult } from '../../background-work'
import { findLocalVoiceModel, type LocalVoiceModel } from './catalog'
import { isLocalModelInstalled, markLocalModelInstalled, modelDownloadPath, modelInstallDir, deleteLocalModel } from './model-store'
import { voiceWorker } from './worker-host'
import { background } from '../../background'
import { announceVoiceConnectionChange } from '../connection-events'

/**
 * Downloading a voice model: fetch the archive while hashing it, refuse it if
 * a byte differs from the catalog's SHA-256, then have the worker unpack it
 * and write the installed marker last. One record per model in a strong
 * AppState namespace carries the progress the settings page shows; the bytes
 * are a Task's, so Cancel stops them.
 */

const PROGRESS_WRITE_INTERVAL_MS = 500
const STALL_TIMEOUT_MS = 2 * 60_000

const downloadSchema = z.object({
  model: z.string(),
  state: z.enum(['running', 'failed']),
  phase: z.enum(['starting', 'downloading', 'verifying', 'unpacking']),
  completedBytes: z.number(),
  totalBytes: z.number(),
  error: z.string().optional(),
})
export type LocalModelDownload = z.infer<typeof downloadSchema>

const downloads = defineNamespace({
  name: 'voice:local-model-downloads',
  consistency: 'strong',
  schema: z.record(z.string(), downloadSchema),
  expiry: { ttlMs: 10 * 60_000, onUpdate: 'reset' },
})
const downloadsKey = () => downloads.key('all')
const jobId = (model: string) => `voice-model-download:${model}`

// Every change reaches open settings pages over the live feed: progress at
// most every PROGRESS_WRITE_INTERVAL_MS, so a page needs no polling.
async function writeDownload(download: LocalModelDownload): Promise<void> {
  await reduceRecord(downloadsKey(), (current) => (current?.[download.model]
    ? { result: undefined, value: { ...current, [download.model]: download } }
    : { result: undefined }))
  announceVoiceConnectionChange()
}

async function clearDownload(model: string): Promise<void> {
  await reduceRecord(downloadsKey(), (current) => {
    if (!current) return { result: undefined, value: null }
    const rest = Object.fromEntries(Object.entries(current).filter(([id]) => id !== model))
    return { result: undefined, value: Object.keys(rest).length ? rest : null }
  })
  announceVoiceConnectionChange()
}

export async function listLocalModelDownloads(): Promise<LocalModelDownload[]> {
  return Object.values((await appState().get(downloadsKey()))?.value ?? {})
}

async function fetchArchive(model: LocalVoiceModel, signal: AbortSignal): Promise<string> {
  const target = modelDownloadPath(model)
  await fs.promises.mkdir(path.dirname(target), { recursive: true })
  const stall = new AbortController()
  let stallTimer = setTimeout(() => stall.abort(), STALL_TIMEOUT_MS)
  const hash = createHash('sha256')
  let completed = 0
  let lastWrite = 0
  try {
    await streamArchive()
  } catch (error) {
    // A partial archive is up to half a gigabyte: never leave one behind.
    await fs.promises.rm(target, { force: true })
    throw error
  } finally {
    clearTimeout(stallTimer)
  }
  await writeDownload({ model: model.id, state: 'running', phase: 'verifying', completedBytes: completed, totalBytes: model.archive.sizeBytes })
  if (hash.digest('hex') !== model.archive.sha256) {
    await fs.promises.rm(target, { force: true })
    throw new Error('The downloaded file does not match the expected checksum')
  }
  return target

  async function streamArchive(): Promise<void> {
    const response = await fetch(model.archive.url, { signal: AbortSignal.any([signal, stall.signal]), redirect: 'follow' })
    if (!response.ok || !response.body) throw new Error(`The download failed (${response.status})`)
    const out = fs.createWriteStream(target)
    try {
      for await (const chunk of Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>)) {
        clearTimeout(stallTimer)
        stallTimer = setTimeout(() => stall.abort(), STALL_TIMEOUT_MS)
        const bytes = chunk as Buffer
        hash.update(bytes)
        completed += bytes.length
        if (completed > model.archive.sizeBytes) throw new Error('The download is larger than expected')
        if (!out.write(bytes)) await new Promise<void>((resolve) => out.once('drain', () => resolve()))
        if (Date.now() - lastWrite >= PROGRESS_WRITE_INTERVAL_MS) {
          lastWrite = Date.now()
          await writeDownload({ model: model.id, state: 'running', phase: 'downloading', completedBytes: completed, totalBytes: model.archive.sizeBytes })
        }
      }
    } finally {
      await new Promise<void>((resolve) => out.end(() => resolve()))
    }
  }
}

async function install(model: LocalVoiceModel, signal: AbortSignal): Promise<void> {
  const archive = await fetchArchive(model, signal)
  try {
    if (signal.aborted) return
    // A previous half install goes first; the marker is written only at the end.
    await deleteLocalModel(model)
    await writeDownload({ model: model.id, state: 'running', phase: 'unpacking', completedBytes: 0, totalBytes: model.archive.sizeBytes })
    let lastWrite = 0
    await voiceWorker.extract(archive, modelInstallDir(model), (done, total) => {
      if (Date.now() - lastWrite < PROGRESS_WRITE_INTERVAL_MS) return
      lastWrite = Date.now()
      background(writeDownload({ model: model.id, state: 'running', phase: 'unpacking', completedBytes: done, totalBytes: total }), { name: 'voice.local-model-download.progress' })
    })
    if (signal.aborted) {
      await deleteLocalModel(model)
      return
    }
    await markLocalModelInstalled(model)
    announceVoiceConnectionChange({ capabilities: true })
  } finally {
    await fs.promises.rm(archive, { force: true })
  }
}

const payloadSchema = z.object({ model: z.string() })
type DownloadPayload = z.infer<typeof payloadSchema>

class LocalModelDownloadTask extends Task<DownloadPayload> {
  readonly type = 'voice.local-model-download'
  readonly payloadSchema = payloadSchema

  async execute({ model: id }: DownloadPayload, ctx: TaskContext): Promise<TaskResult<DownloadPayload>> {
    const model = findLocalVoiceModel(id)
    if (!model) return { kind: 'done' }
    try {
      await install(model, ctx.signal)
    } catch (error) {
      if (!ctx.signal.aborted) {
        console.error(`[voice] Downloading ${model.id} failed:`, error)
        await writeDownload({ model: model.id, state: 'failed', phase: 'downloading', completedBytes: 0, totalBytes: 0,
          error: error instanceof Error ? error.message : 'The download failed' })
      }
      return { kind: 'done' }
    }
    await clearDownload(model.id)
    return { kind: 'done' }
  }
}
export const localModelDownloadTask = new LocalModelDownloadTask()

export async function startLocalModelDownload(model: LocalVoiceModel): Promise<void> {
  if (!taskManager().handles(localModelDownloadTask.type)) throw new Error('Downloads are not available yet. Try again in a moment.')
  if (isLocalModelInstalled(model)) return
  const started = await reduceRecord(downloadsKey(), (current) => {
    if (current?.[model.id]?.state === 'running') return { result: false }
    return { result: true, value: { ...current, [model.id]: { model: model.id, state: 'running' as const, phase: 'starting' as const, completedBytes: 0, totalBytes: model.archive.sizeBytes } } }
  })
  if (!started) return
  announceVoiceConnectionChange()
  try {
    await taskManager().at(Date.now(), jobId(model.id), { taskType: localModelDownloadTask.type, payload: { model: model.id } })
  } catch (error) {
    await clearDownload(model.id)
    throw error
  }
}

/** Stop a running download, or dismiss a failed one. */
export async function cancelLocalModelDownload(model: LocalVoiceModel): Promise<void> {
  await taskManager().cancel(jobId(model.id))
  await clearDownload(model.id)
  await fs.promises.rm(modelDownloadPath(model), { force: true })
}
