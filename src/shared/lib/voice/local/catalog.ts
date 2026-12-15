import { z } from 'zod'

/**
 * The open speech models the Local voice provider can download, in the order
 * settings lists them; the first downloaded speech-to-text model dictates
 * until another is picked. Nothing is bundled: a model reaches the computer
 * only when someone downloads it in Settings → Voice. Each entry pins the archive's address, size and SHA-256,
 * so a download that differs in any byte is refused.
 *
 * `family` says how the worker builds the model's sherpa-onnx config from the
 * files in its folder; the folder is the archive's top-level directory.
 */
const localVoiceModelSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  kind: z.enum(['stt', 'tts']),
  family: z.enum(['nemotron-streaming', 'pocket', 'supertonic']),
  label: z.string(),
  description: z.string(),
  /** How settings names the languages it handles. */
  languageSummary: z.string(),
  license: z.object({ name: z.string(), url: z.string().url(), notice: z.string().optional() }),
  archive: z.object({
    url: z.string().url(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    sizeBytes: z.number().int().positive(),
    /** The archive's single top-level folder. */
    folder: z.string(),
    format: z.literal('tar.bz2'),
  }),
  /** Disk space once extracted, for settings. */
  installedBytes: z.number().int().positive(),
  /** TTS voices: id → label. Pocket clones a reference clip; Supertonic picks a speaker. */
  voices: z.array(z.object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    label: z.string(),
    description: z.string(),
    /** Pocket: the reference clip inside the model folder. */
    referenceClip: z.string().optional(),
    /** Supertonic: the speaker id in voice.bin. */
    speakerId: z.number().int().nonnegative().optional(),
  })).optional(),
})
export type LocalVoiceModel = z.infer<typeof localVoiceModelSchema>
export type LocalVoiceModelKind = LocalVoiceModel['kind']

const SHERPA_RELEASES = 'https://github.com/k2-fsa/sherpa-onnx/releases/download'

const NVIDIA_OPEN_MODEL_LICENSE = {
  name: 'NVIDIA Open Model License',
  url: 'https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-open-model-license/',
}

export const LOCAL_VOICE_MODELS: readonly LocalVoiceModel[] = z.array(localVoiceModelSchema).parse([
  {
    id: 'nemotron-en',
    kind: 'stt',
    family: 'nemotron-streaming',
    label: 'Nemotron Speech (English)',
    description: 'Streaming dictation, English only. Most accurate for English.',
    languageSummary: 'English',
    license: NVIDIA_OPEN_MODEL_LICENSE,
    archive: {
      url: `${SHERPA_RELEASES}/asr-models/sherpa-onnx-nemotron-speech-streaming-en-0.6b-560ms-int8-2026-04-25.tar.bz2`,
      sha256: '78e2b79fcf7271553a74402a76b771b09ea40117a39566a79f52235b23db6358',
      sizeBytes: 463_945_051,
      folder: 'sherpa-onnx-nemotron-speech-streaming-en-0.6b-560ms-int8-2026-04-25',
      format: 'tar.bz2',
    },
    installedBytes: 640_000_000,
  },
  {
    id: 'nemotron-multilingual',
    kind: 'stt',
    family: 'nemotron-streaming',
    label: 'Nemotron 3.5 (about 40 languages)',
    description: 'Streaming dictation in about 40 languages, with punctuation and capitals.',
    languageSummary: 'About 40 languages',
    license: NVIDIA_OPEN_MODEL_LICENSE,
    archive: {
      url: `${SHERPA_RELEASES}/asr-models/sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-560ms-int8-2026-06-11.tar.bz2`,
      sha256: 'c6bf5e0df765f9d5b43bc9e0536d4b4b3e7d40bdf5ecf13e45f134c51c05ae3a',
      sizeBytes: 475_271_763,
      folder: 'sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-560ms-int8-2026-06-11',
      format: 'tar.bz2',
    },
    installedBytes: 660_000_000,
  },
  {
    id: 'pocket-tts',
    kind: 'tts',
    family: 'pocket',
    label: 'Pocket TTS',
    description: 'Starts speaking fastest, so replies in voice mode feel quick. English.',
    languageSummary: 'English',
    license: {
      name: 'CC-BY-4.0',
      url: 'https://huggingface.co/kyutai/pocket-tts',
      notice: 'Pocket TTS by Kyutai, licensed under CC-BY-4.0.',
    },
    archive: {
      url: `${SHERPA_RELEASES}/tts-models/sherpa-onnx-pocket-tts-int8-2026-01-26.tar.bz2`,
      sha256: 'f4da7c7bd465f7b91e89191487fe90504396a51d6f0bcf94d0787633e2657293',
      sizeBytes: 98_337_865,
      folder: 'sherpa-onnx-pocket-tts-int8-2026-01-26',
      format: 'tar.bz2',
    },
    installedBytes: 223_000_000,
    voices: [
      { id: 'bria', label: 'Bria', description: 'Warm, even', referenceClip: 'test_wavs/bria.wav' },
      { id: 'loona', label: 'Loona', description: 'Bright, lively', referenceClip: 'test_wavs/loona.wav' },
    ],
  },
  {
    id: 'supertonic-3',
    kind: 'tts',
    family: 'supertonic',
    label: 'Supertonic 3',
    // The model speaks 31 languages, but a reply reaches it with no language, so it reads English.
    description: 'Sounds a little better, but waits for each whole sentence before speaking. English.',
    languageSummary: 'English',
    license: {
      name: 'OpenRAIL-M',
      url: 'https://huggingface.co/Supertone/supertonic-3/blob/main/LICENSE',
      notice: 'Supertonic is licensed under OpenRAIL-M, which restricts some uses. Read the licence before you use it.',
    },
    archive: {
      url: `${SHERPA_RELEASES}/tts-models/sherpa-onnx-supertonic-3-tts-int8-2026-05-11.tar.bz2`,
      sha256: '82fa96f91c4ef8abaae3a14a3f4153facf88bed821d1f7331cec2700f432c427',
      sizeBytes: 128_774_318,
      folder: 'sherpa-onnx-supertonic-3-tts-int8-2026-05-11',
      format: 'tar.bz2',
    },
    installedBytes: 140_000_000,
    voices: [
      { id: 'f1', label: 'F1', description: 'Female', speakerId: 0 },
      { id: 'f2', label: 'F2', description: 'Female', speakerId: 1 },
      { id: 'm1', label: 'M1', description: 'Male', speakerId: 5 },
      { id: 'm2', label: 'M2', description: 'Male', speakerId: 6 },
    ],
  },
])

export function findLocalVoiceModel(id: string): LocalVoiceModel | undefined {
  return LOCAL_VOICE_MODELS.find((model) => model.id === id)
}

/**
 * A local TTS voice id names its model too (`pocket-tts:bria`), so the voice
 * a person picks also picks the model that speaks it.
 */
export function localVoiceId(model: LocalVoiceModel, voiceId: string): string {
  return `${model.id}:${voiceId}`
}

export function parseLocalVoiceId(id: string): { model: LocalVoiceModel; voice: NonNullable<LocalVoiceModel['voices']>[number] } | null {
  const [modelId, voiceId] = id.split(':')
  const model = modelId ? findLocalVoiceModel(modelId) : undefined
  const voice = model?.voices?.find((entry) => entry.id === voiceId)
  return model && voice ? { model, voice } : null
}
