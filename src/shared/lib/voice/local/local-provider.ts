import path from 'node:path'
import type { z } from 'zod'
import { getServerCapabilities } from '../../facts/server-facts'
import { voiceConnectionSaveSchema, type VoiceAvailability, type VoiceConnectionSave, type VoiceRole } from '../connection-types'
import { VoiceProviderError } from '../provider-error'
import { patchVoiceConnection } from '../routing'
import { BaseVoiceProvider, type SttProvider, type TtsProvider, type VoiceConnectionWrite, type VoiceModelStore, type VoiceProviderSettings } from '../voice-provider'
import type { TtsConnection, TtsSynthesisInput, TtsSynthesisProvider } from '../tts-types'
import type { TtsVoiceInfo } from '../tts-preferences'
import type { SttProtocol, VoiceTokenResponse } from '../stt-protocol'
import { findLocalVoiceModel, localVoiceId, parseLocalVoiceId } from './catalog'
import { localModelStore } from './models'
import { installedLocalModels, isLocalModelInstalled, modelFilesDir, resolveLocalSttModel, workerModelSpec } from './model-store'
import { voiceWorker } from './worker-host'
import { mintLocalSttToken } from './stt-token'
import { decodeWav } from './wav'

const NO_STT_MODEL = 'No speech-to-text model is downloaded. Download one in Settings > Voice.'
const NO_TTS_MODEL = 'No text-to-speech model is downloaded. Download one in Settings > Voice.'

/** The dictation model: the one picked for the Local connection, else the first downloaded. */
function sttModelFor(settings: VoiceProviderSettings) {
  return resolveLocalSttModel(settings.voice?.connections?.local?.sttModel)
}

/**
 * Voice on the machine serving the API: open speech models run by the voice
 * worker (`worker-host.ts`), with nothing sent to a vendor and no key. It is
 * ready for a role once a model for it is downloaded. Dictation streams over
 * the app's own socket (`main/local-voice-socket.ts`); speech is synthesized
 * here and streamed back as 24 kHz PCM, like OpenAI's.
 */
export class LocalVoiceProvider extends BaseVoiceProvider implements SttProvider, TtsProvider, TtsSynthesisProvider {
  readonly id = 'local' as const
  readonly name = 'Local'

  // No key: a save picks its default voice and the model dictation uses.
  override readonly connectionSaveSchema: z.ZodType<VoiceConnectionSave> = voiceConnectionSaveSchema.pick({ ttsVoice: true, sttModel: true })
  override readonly models: VoiceModelStore = localModelStore

  /** Only where this host can run the models (not Cloudflare). */
  override isOffered(): boolean {
    return getServerCapabilities().canRunVoiceModels
  }

  /** Ready for a role once a model for it is downloaded. */
  override availability(role: VoiceRole): VoiceAvailability {
    if (!this.isOffered()) return { ready: false, reason: 'Not available on this server' }
    if (role === 'conversation') return { ready: false, reason: 'Not supported' }
    return installedLocalModels(role).length > 0 ? { ready: true } : { ready: false, reason: 'Download a model' }
  }

  /** The dictation model must be a downloaded speech-to-text model: checked here, on disk, before the settings write. */
  override async prepareConnectionSave(input: VoiceConnectionSave): Promise<VoiceConnectionWrite> {
    const { sttModel, ...rest } = input
    if (sttModel !== undefined) {
      const model = findLocalVoiceModel(sttModel)
      if (!this.isOffered()) throw new VoiceProviderError('Local voice models are not available on this server.', 400)
      if (model?.kind !== 'stt') throw new VoiceProviderError('That model does not transcribe speech.', 400)
      if (!isLocalModelInstalled(model)) throw new VoiceProviderError('Download the model first.', 400)
    }
    const write = await super.prepareConnectionSave(rest)
    return (draft) => {
      const refusal = write(draft)
      if (refusal) return refusal
      if (sttModel !== undefined) draft.voice = patchVoiceConnection(draft.voice, this.id, { sttModel })
      return undefined
    }
  }

  protected override missingCredentialMessage(): string {
    return NO_STT_MODEL
  }

  async validateKey(): Promise<{ valid: boolean; error?: string }> {
    return { valid: false, error: 'Local voice needs no API key.' }
  }

  getSttProtocol(): SttProtocol {
    return 'local'
  }

  /** A one-time socket credential that also names the model, so the socket reads no settings. */
  async getEphemeralToken(settings: VoiceProviderSettings): Promise<VoiceTokenResponse> {
    const model = sttModelFor(settings)
    if (!model) throw new VoiceProviderError(NO_STT_MODEL, 400)
    return { provider: this.id, token: await mintLocalSttToken(model.id), protocol: this.getSttProtocol() }
  }

  /**
   * WAV only: compressed voice notes need a decoder the app does not ship.
   * Any other format reads as no transcript, so a chat keeps the attachment
   * as it does with a provider that cannot transcribe files.
   */
  async transcribe(audio: Buffer, mimeType: string, settings: VoiceProviderSettings): Promise<string> {
    const model = sttModelFor(settings)
    if (!model) throw new VoiceProviderError(NO_STT_MODEL, 400)
    const wav = decodeWav(audio)
    if (!wav) {
      console.info(`[voice] Local transcription reads WAV only; kept the ${mimeType || 'unknown'} audio as an attachment.`)
      return ''
    }
    return voiceWorker.transcribe(workerModelSpec(model), wav.samples, wav.sampleRate)
  }

  /** Voices of every downloaded speech model, in catalog order: the voice picked also picks the model. */
  getTtsVoices(): readonly TtsVoiceInfo[] {
    return installedLocalModels('tts').flatMap((model) => (model.voices ?? []).map((voice) => ({
      id: localVoiceId(model, voice.id),
      label: `${voice.label} (${model.label})`,
      description: voice.description,
    })))
  }

  hasTtsVoice(id: unknown): id is string {
    return typeof id === 'string' && this.getTtsVoices().some((voice) => voice.id === id)
  }

  resolveTtsVoice(...picks: unknown[]): string | undefined {
    const voices = this.getTtsVoices()
    return picks.find((pick): pick is string => voices.some((voice) => voice.id === pick)) ?? voices[0]?.id
  }

  async getTtsConnection(): Promise<TtsConnection> {
    if (installedLocalModels('tts').length === 0) throw new VoiceProviderError(NO_TTS_MODEL, 400)
    return { transport: 'http' }
  }

  getTtsSynthesis(): TtsSynthesisProvider {
    return this
  }

  async synthesizeSpeech(input: TtsSynthesisInput, signal?: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    const parsed = parseLocalVoiceId(input.voice)
    if (!parsed || !isLocalModelInstalled(parsed.model)) throw new VoiceProviderError('That voice is not downloaded on this computer.', 400)
    const { model, voice } = parsed
    return voiceWorker.synthesize(workerModelSpec(model), {
      referenceClip: voice.referenceClip ? path.join(modelFilesDir(model), voice.referenceClip) : undefined,
      speakerId: voice.speakerId,
    }, input.text, input.speed, undefined, signal)
  }
}
