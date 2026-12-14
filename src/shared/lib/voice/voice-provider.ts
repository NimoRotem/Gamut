import type { z } from 'zod'
import { VoiceProviderError } from './provider-error'
import { getSettings, type ApiKeySettings, type ApiKeyStatus, type AppSettings, type VoiceProvider } from '../config/settings'
import { voiceConnectionSaveSchema, type VoiceAvailability, type VoiceConnectionSave, type VoiceConnectionView, type VoiceModelsView, type VoiceRole } from './connection-types'
import { patchVoiceConnection } from './routing'
import type { TtsConnection, TtsSynthesisProvider } from './tts-types'
import type { LiveConversationProvider } from './live-types'
import type { VoiceConversationEngine } from './conversation-types'
import type { TtsVoiceInfo } from './tts-preferences'
import type { SttProtocol, VoiceTokenResponse } from './stt-protocol'

/**
 * The global settings a voice provider reads its key from. Methods that take
 * them use the settings the request already read, and read them when absent.
 */
export type VoiceProviderSettings = Pick<AppSettings, 'apiKeys' | 'platformAuth' | 'voice'>

/**
 * A checked save, applied inside the settings compare-and-set: synchronous and
 * free of side effects, since it may run more than once. Answers why it refuses, if it does.
 */
export type VoiceConnectionWrite = (draft: AppSettings) => string | undefined

/**
 * A connection with models of its own to download and run (Local), served by
 * the generic `/api/voice/connections/:id/models` routes. Each throws a
 * VoiceProviderError with what to tell the person when it refuses.
 */
export interface VoiceModelStore {
  view(settings: VoiceProviderSettings): Promise<VoiceModelsView>
  download(modelId: string): Promise<void>
  /** Stop a running download, or dismiss a failed one. */
  cancelDownload(modelId: string): Promise<void>
  delete(modelId: string): Promise<void>
}

export interface SttProvider {
  getSttProtocol(): SttProtocol
  getEphemeralToken(settings: VoiceProviderSettings): Promise<VoiceTokenResponse>
  transcribe?(audio: Buffer, mimeType: string, settings: VoiceProviderSettings): Promise<string>
}

export interface TtsProvider {
  getTtsVoices(): readonly TtsVoiceInfo[]
  hasTtsVoice(id: unknown): boolean
  resolveTtsVoice(...picks: unknown[]): string | undefined
  getTtsConnection(settings: VoiceProviderSettings): Promise<TtsConnection>
  getTtsSynthesis(): TtsSynthesisProvider | null
}

export interface RealtimeProvider {
  getConversationEngine(): Exclude<VoiceConversationEngine, 'chained'>
  getLiveConversation(): LiveConversationProvider
}

/** Shared credentials. A connection can implement any subset of the three capabilities. */
export abstract class BaseVoiceProvider {
  abstract readonly id: VoiceProvider
  abstract readonly name: string

  /** Which field in ApiKeySettings stores this provider's key; absent for a provider that needs none. */
  protected readonly settingsKeyField?: keyof ApiKeySettings
  /** Environment variable name for this provider's key; absent for a provider that needs none. */
  protected readonly envVarName?: string

  /** Check whether an API key is configured and its source. */
  async getApiKeyStatus(settings?: VoiceProviderSettings): Promise<ApiKeyStatus> {
    return this.apiKeyStatusFrom(settings ?? await getSettings())
  }

  /** {@link getApiKeyStatus} from settings already read. */
  apiKeyStatusFrom(settings: VoiceProviderSettings): ApiKeyStatus {
    if (this.settingsKeyField && settings.apiKeys?.[this.settingsKeyField]) {
      return { isConfigured: true, source: 'settings' }
    }
    if (this.envVarName && process.env[this.envVarName]) {
      return { isConfigured: true, source: 'env' }
    }
    return { isConfigured: false, source: 'none' }
  }

  /** Get the effective API key (settings take precedence over env var). */
  async getEffectiveApiKey(settings?: VoiceProviderSettings): Promise<string | undefined> {
    return this.effectiveApiKeyFrom(settings ?? await getSettings())
  }

  /** {@link getEffectiveApiKey} from settings already read. */
  effectiveApiKeyFrom(settings: VoiceProviderSettings): string | undefined {
    const fromSettings = this.settingsKeyField ? settings.apiKeys?.[this.settingsKeyField] : undefined
    if (fromSettings) return fromSettings
    return this.envVarName ? process.env[this.envVarName] : undefined
  }

  /** Validate an API key. Returns { valid: true } or { valid: false, error: string }. */
  abstract validateKey(apiKey: string): Promise<{ valid: boolean; error?: string }>

  protected missingCredentialMessage(): string {
    return `No API key configured for ${this.name}. Add one in Settings > Voice.`
  }

  /** What a save may set on this connection: by default its key and its default voice. */
  readonly connectionSaveSchema: z.ZodType<VoiceConnectionSave> = voiceConnectionSaveSchema.pick({ apiKey: true, ttsVoice: true })

  /** Models of its own to download, for a connection that runs them (Local). */
  readonly models?: VoiceModelStore

  /** Whether this host can use the connection at all; one it cannot is left out of settings. */
  isOffered(): boolean {
    return true
  }

  /**
   * Whether this connection can take a role now, and if not, what it needs.
   * A keyed connection is ready for every role once it has a key; one with
   * per-role requirements (models of its own) answers per role.
   */
  availability(_role: VoiceRole, settings: VoiceProviderSettings): VoiceAvailability {
    return this.apiKeyStatusFrom(settings).isConfigured ? { ready: true } : { ready: false, reason: 'Requires API key' }
  }

  isReadyFor(role: VoiceRole, settings: VoiceProviderSettings): boolean {
    return this.availability(role, settings).ready
  }

  /** Where this connection's key comes from; none for a connection without a key of its own. */
  protected credentialView(settings: VoiceProviderSettings): VoiceConnectionView['credential'] {
    return this.envVarName ? { source: this.apiKeyStatusFrom(settings).source, envVar: this.envVarName } : undefined
  }

  /** This connection as settings show it, for the roles it offers. */
  connectionView(settings: VoiceProviderSettings, roles: readonly VoiceRole[]): VoiceConnectionView {
    return {
      id: this.id,
      name: this.name,
      roles: Object.fromEntries(roles.map((role) => [role, this.availability(role, settings)])),
      credential: this.credentialView(settings),
    }
  }

  /** Whether this connection offers a read-aloud voice. */
  hasTtsVoice(_id: unknown): boolean {
    return false
  }

  /**
   * Check a save (a new key is tried with the provider) before anything is
   * stored, and answer the write to apply. Throws a VoiceProviderError with
   * what to tell the person when the save is refused.
   */
  async prepareConnectionSave(input: VoiceConnectionSave): Promise<VoiceConnectionWrite> {
    if (typeof input.apiKey === 'string') {
      let check: { valid: boolean; error?: string }
      try {
        check = await this.validateKey(input.apiKey)
      } catch (error) {
        throw new VoiceProviderError(`Could not check the key with ${this.name}: ${error instanceof Error ? error.message : 'request failed'}`, 502)
      }
      if (!check.valid) throw new VoiceProviderError(check.error || 'Invalid API key', 400)
    }
    return (draft) => {
      if (input.ttsVoice !== undefined) {
        if (!this.hasTtsVoice(input.ttsVoice)) return `${this.name} does not offer that voice.`
        draft.voice = patchVoiceConnection(draft.voice, this.id, { ttsVoice: input.ttsVoice })
      }
      if (input.apiKey !== undefined && this.settingsKeyField) {
        const apiKeys = { ...draft.apiKeys }
        if (input.apiKey === null) delete apiKeys[this.settingsKeyField]
        else apiKeys[this.settingsKeyField] = input.apiKey
        draft.apiKeys = Object.keys(apiKeys).length > 0 ? apiKeys : undefined
      }
      return undefined
    }
  }

  getLiveConversation(): LiveConversationProvider | null {
    return null
  }
}

/** Shared implementation for the existing providers that offer both speech services. */
export abstract class BaseSpeechProvider extends BaseVoiceProvider implements SttProvider, TtsProvider {
  abstract getSttProtocol(): SttProtocol
  abstract getTtsVoices(): readonly TtsVoiceInfo[]

  /** Mint a short-lived ephemeral token for client-side use. */
  abstract mintEphemeralToken(apiKey: string): Promise<string>

  /** Convenience: resolve the effective key and mint an ephemeral token. */
  async getEphemeralToken(settings?: VoiceProviderSettings): Promise<VoiceTokenResponse> {
    const apiKey = await this.getEffectiveApiKey(settings)
    if (!apiKey) {
      throw new VoiceProviderError(this.missingCredentialMessage(), 400)
    }
    const token = await this.mintEphemeralToken(apiKey)
    return { provider: this.id, token, protocol: this.getSttProtocol() }
  }

  /** Optional server-side synthesis; token-based providers use their own socket. */
  getTtsSynthesis(): TtsSynthesisProvider | null {
    return null
  }

  /** `settings`: those the request already read; read here when absent. */
  async getTtsConnection(given?: VoiceProviderSettings): Promise<TtsConnection> {
    if (!this.supportsTts()) throw new VoiceProviderError(`Text-to-speech not supported by ${this.name}`, 400)
    const settings = given ?? await getSettings()
    if (!this.apiKeyStatusFrom(settings).isConfigured) throw new VoiceProviderError(this.missingCredentialMessage(), 400)
    if (this.getTtsSynthesis()) return { transport: 'http' }
    const { token } = await this.getTtsToken(settings)
    return { transport: 'websocket', token }
  }

  /** Whether this provider supports streaming text-to-speech. */
  supportsTts(): boolean {
    return this.getTtsVoices().length > 0
  }

  /** The voice used when nobody has picked one. Undefined when the provider cannot speak. */
  getDefaultTtsVoice(): string | undefined {
    return this.getTtsVoices()[0]?.id
  }

  hasTtsVoice(id: unknown): id is string {
    return typeof id === 'string' && this.getTtsVoices().some((voice) => voice.id === id)
  }

  /**
   * The first pick this provider can honour, else its default: a user's own
   * choice, then the deployment's. A stored id the provider no longer offers
   * (a retired voice, or a pick made under another provider) falls through.
   */
  resolveTtsVoice(...picks: unknown[]): string | undefined {
    return picks.find((pick) => this.hasTtsVoice(pick)) as string | undefined ?? this.getDefaultTtsVoice()
  }

  /** Mint a token for a text-to-speech session. Override in providers that support it. */
  async mintTtsToken(apiKey: string): Promise<string> {
    void apiKey
    throw new VoiceProviderError(`Text-to-speech not supported by ${this.name}`, 400)
  }

  /** Convenience: resolve the effective key and mint a text-to-speech token. */
  async getTtsToken(settings?: VoiceProviderSettings): Promise<{ provider: VoiceProvider; token: string }> {
    if (!this.supportsTts()) {
      throw new VoiceProviderError(`Text-to-speech not supported by ${this.name}`, 400)
    }
    const apiKey = await this.getEffectiveApiKey(settings)
    if (!apiKey) {
      throw new VoiceProviderError(this.missingCredentialMessage(), 400)
    }
    const token = await this.mintTtsToken(apiKey)
    return { provider: this.id, token }
  }

  abstract transcribeAudio(apiKey: string, audioBuffer: Buffer, mimeType: string): Promise<string>

  async transcribe(audioBuffer: Buffer, mimeType: string, settings?: VoiceProviderSettings): Promise<string> {
    const apiKey = await this.getEffectiveApiKey(settings)
    if (!apiKey) throw new VoiceProviderError(this.missingCredentialMessage(), 400)
    return this.transcribeAudio(apiKey, audioBuffer, mimeType)
  }
}
