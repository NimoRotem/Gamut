import { z } from 'zod'
import type { ApiKeySource } from '../config/settings'
import type { VoiceProvider } from './provider-types'
import type { VoiceRouting } from './routing'

/**
 * A voice connection's contract with settings, shared by the host and the
 * renderer: what Settings → Voice shows for a connection
 * (`GET /api/voice/connections`), and what a save may set on it
 * (`PUT /api/voice/connections/:id`). Each provider says which fields of the
 * save it takes; the host checks the save before anything is stored.
 */

export type VoiceRole = keyof VoiceRouting

/** Whether a connection can take a role now, and if not, what it needs (shown beside it). */
export type VoiceAvailability = { ready: true } | { ready: false; reason: string }

/** One connection as settings show it. Never carries a secret. */
export interface VoiceConnectionView {
  id: VoiceProvider
  name: string
  /** The roles this connection can take, each with whether it can take it now. */
  roles: Partial<Record<VoiceRole, VoiceAvailability>>
  /** Where the key comes from, for a connection that takes one. */
  credential?: { source: ApiKeySource; envVar: string }
  /** For a connection with models of its own to download (Local): what it has and is getting. */
  models?: VoiceModelsView
}

/** A model a connection can download and run itself. */
export interface VoiceModelView {
  id: string
  /** What it does: transcribe speech, or speak. */
  role: 'stt' | 'tts'
  label: string
  description: string
  downloadBytes: number
  installedBytes: number
  languageSummary: string
  license: { name: string; url: string; notice?: string }
  installed: boolean
}

export interface VoiceModelDownloadView {
  model: string
  state: 'running' | 'failed'
  phase: 'starting' | 'downloading' | 'verifying' | 'unpacking'
  completedBytes: number
  totalBytes: number
  error?: string
}

export interface VoiceModelsView {
  models: VoiceModelView[]
  downloads: VoiceModelDownloadView[]
  /** The speech-to-text model dictation uses (the save's `sttModel`), when one is downloaded. */
  sttModel: string | null
  /** Where the models run, in one line ("Running on the CPU, 2 threads per model."). */
  runtime: string
}

/**
 * The live feed's hint that a connection changed by itself (a download moved
 * on, a model landed). `capabilities` when what members can use changed too.
 */
export const VOICE_CONNECTIONS_CHANGED = 'voice_connections_changed'

export interface VoiceConnectionsResponse {
  connections: VoiceConnectionView[]
}

/** Every field a save can carry. A provider's own schema picks the ones it takes. */
export const voiceConnectionSaveSchema = z.object({
  /** A new key, checked with the provider before it is stored. Null removes the saved key. */
  apiKey: z.string().trim().min(1).max(4096).nullable(),
  /** The default read-aloud voice, for when this connection reads aloud. */
  ttsVoice: z.string().min(1).max(200),
  /** For a connection with models of its own: the downloaded speech-to-text model dictation uses. */
  sttModel: z.string().min(1).max(200),
}).partial().strict()
export type VoiceConnectionSave = z.infer<typeof voiceConnectionSaveSchema>
