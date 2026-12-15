import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { getDataDir } from '../../config/data-dir'
import { findLocalVoiceModel, LOCAL_VOICE_MODELS, type LocalVoiceModel, type LocalVoiceModelKind } from './catalog'
import type { WorkerModelSpec } from './worker-protocol'

/**
 * Where downloaded voice models live: the app's own data directory, never an
 * agent's workspace. Each model has a folder named by its catalog id holding
 * the archive's folder, and a marker written last, once the archive was
 * verified and fully extracted. A folder without the marker is an
 * interrupted install and counts as absent.
 */
export function voiceModelsDir(): string {
  return path.join(getDataDir(), 'voice-models')
}

export function modelInstallDir(model: LocalVoiceModel): string {
  return path.join(voiceModelsDir(), model.id)
}

/** The folder the worker loads the model from. */
export function modelFilesDir(model: LocalVoiceModel): string {
  return path.join(modelInstallDir(model), model.archive.folder)
}

/** What the worker needs to load a model. */
export function workerModelSpec(model: LocalVoiceModel): WorkerModelSpec {
  return { id: model.id, family: model.family, dir: modelFilesDir(model) }
}

export function modelDownloadPath(model: LocalVoiceModel): string {
  return path.join(voiceModelsDir(), '.downloads', `${model.id}.tar.bz2.part`)
}

const installedMarkerSchema = z.object({
  id: z.string(),
  sha256: z.string(),
  installedAt: z.string(),
})

function markerPath(model: LocalVoiceModel): string {
  return path.join(modelInstallDir(model), 'installed.json')
}

/**
 * What is installed, read once per turn of the event loop: one request asks
 * several times (ready to dictate? to speak? which voices?), and nothing
 * should be held longer than that. Install and delete forget it at once.
 */
let installedThisTurn: Map<string, boolean> | null = null

/**
 * Synchronous on purpose: provider checks ("is a model there?") run inside
 * synchronous provider methods (the voices a provider offers). A read of one
 * small file, once per model per turn.
 */
export function isLocalModelInstalled(model: LocalVoiceModel): boolean {
  if (!installedThisTurn) {
    installedThisTurn = new Map()
    setImmediate(() => { installedThisTurn = null })
  }
  const key = markerPath(model)
  let installed = installedThisTurn.get(key)
  if (installed === undefined) installedThisTurn.set(key, installed = hasMarker(model))
  return installed
}

function hasMarker(model: LocalVoiceModel): boolean {
  try {
    const marker = installedMarkerSchema.parse(JSON.parse(fs.readFileSync(markerPath(model), 'utf8')))
    // A catalog that moved to a new archive treats the old install as absent.
    return marker.sha256 === model.archive.sha256
  } catch {
    return false
  }
}

export async function markLocalModelInstalled(model: LocalVoiceModel): Promise<void> {
  const marker = installedMarkerSchema.parse({ id: model.id, sha256: model.archive.sha256, installedAt: new Date().toISOString() })
  await fs.promises.writeFile(markerPath(model), JSON.stringify(marker))
  installedThisTurn = null
}

export async function deleteLocalModel(model: LocalVoiceModel): Promise<void> {
  // The marker goes first, so a delete cut short leaves an absent model, not a half one.
  await fs.promises.rm(markerPath(model), { force: true })
  installedThisTurn = null
  await fs.promises.rm(modelInstallDir(model), { recursive: true, force: true })
}

export function installedLocalModels(kind?: LocalVoiceModelKind): LocalVoiceModel[] {
  return LOCAL_VOICE_MODELS.filter((model) => (!kind || model.kind === kind) && isLocalModelInstalled(model))
}

/**
 * The speech-to-text model dictation uses: the one picked in settings when it
 * is installed, else the first installed one in catalog order.
 */
export function resolveLocalSttModel(picked: string | undefined): LocalVoiceModel | null {
  const model = picked ? findLocalVoiceModel(picked) : undefined
  if (model?.kind === 'stt' && isLocalModelInstalled(model)) return model
  return installedLocalModels('stt')[0] ?? null
}

/** The catalog with what is downloaded here, for settings. */
export function localModelSummaries() {
  return LOCAL_VOICE_MODELS.map((model) => ({ ...model, installed: isLocalModelInstalled(model) }))
}
