import { getServerCapabilities } from '../../facts/server-facts'
import type { VoiceModelView, VoiceModelsView } from '../connection-types'
import { announceVoiceConnectionChange } from '../connection-events'
import { VoiceProviderError } from '../provider-error'
import type { VoiceModelStore, VoiceProviderSettings } from '../voice-provider'
import { findLocalVoiceModel, LOCAL_VOICE_MODELS, type LocalVoiceModel } from './catalog'
import { gpuRuntimeStatus } from './gpu-runtime'
import { cancelLocalModelDownload, listLocalModelDownloads, startLocalModelDownload } from './model-download'
import { deleteLocalModel, isLocalModelInstalled, resolveLocalSttModel, workerModelSpec } from './model-store'
import { voiceWorker } from './worker-host'

/** Where Local's models run, in the line under its model lists. */
function runtimeLine(): string {
  const runtime = voiceWorker.runtime()
  if (!runtime) {
    const gpu = gpuRuntimeStatus()
    return gpu.driver && gpu.installed ? 'Will use the GPU when a model first loads.' : 'Runs on the CPU, 2 threads per model. Models load on first use.'
  }
  if (runtime.provider === 'cuda') return `Speech-to-text runs on the NVIDIA GPU (CUDA); speech is generated on the CPU, ${runtime.threads} threads.`
  const fallback = runtime.gpuFallbackReason ? ` GPU runtime present but not used: ${runtime.gpuFallbackReason}` : ''
  return `Running on the CPU, ${runtime.threads} threads per model.${fallback}`
}

function modelView(model: LocalVoiceModel): VoiceModelView {
  return {
    id: model.id,
    role: model.kind,
    label: model.label,
    description: model.description,
    downloadBytes: model.archive.sizeBytes,
    installedBytes: model.installedBytes,
    languageSummary: model.languageSummary,
    license: model.license,
    installed: isLocalModelInstalled(model),
  }
}

/** A model of the catalog this host can download, or a refusal saying why not. */
function localModel(id: string): LocalVoiceModel {
  if (!getServerCapabilities().canRunVoiceModels) throw new VoiceProviderError('Local voice models are not available on this server.', 400)
  const model = findLocalVoiceModel(id)
  if (!model) throw new VoiceProviderError('Unknown voice model.', 400)
  return model
}

/** Local's models: the catalog, what is downloaded here, and downloads under way (`VoiceModelStore`). */
export const localModelStore: VoiceModelStore = {
  async view(settings: VoiceProviderSettings): Promise<VoiceModelsView> {
    return {
      models: LOCAL_VOICE_MODELS.map(modelView),
      downloads: await listLocalModelDownloads(),
      sttModel: resolveLocalSttModel(settings.voice?.connections?.local?.sttModel)?.id ?? null,
      runtime: runtimeLine(),
    }
  },

  async download(id) {
    await startLocalModelDownload(localModel(id))
  },

  async cancelDownload(id) {
    await cancelLocalModelDownload(localModel(id))
  },

  async delete(id) {
    const model = localModel(id)
    await deleteLocalModel(model)
    // Loaded models are in memory, so sessions using this one finish; the worker drops it after them.
    voiceWorker.unload(workerModelSpec(model))
    announceVoiceConnectionChange({ capabilities: true })
  },
}
