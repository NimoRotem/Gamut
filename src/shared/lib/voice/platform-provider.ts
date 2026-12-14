import { platformAccessTokenFrom } from '@shared/lib/services/platform-auth-service'
import { getPlatformProxyBaseUrl } from '@shared/lib/platform-auth/config'
import { OpenaiVoiceProvider } from './openai-provider'
import { PLATFORM_VOICE_MESSAGES, type OpenaiVoiceMessages } from './openai-voice-messages'
import type { z } from 'zod'
import type { ApiKeyStatus } from '../config/settings'
import { voiceConnectionSaveSchema, type VoiceAvailability, type VoiceConnectionSave, type VoiceRole } from './connection-types'
import type { VoiceProviderSettings } from './voice-provider'

/** OpenAI voice through the platform proxy: same endpoints, platform token instead of a BYOK key. */
export class PlatformVoiceProvider extends OpenaiVoiceProvider {
  override readonly id = 'platform' as const
  override readonly name = 'Platform'

  override apiKeyStatusFrom(settings: VoiceProviderSettings): ApiKeyStatus {
    if (platformAccessTokenFrom(settings)) return { isConfigured: true, source: 'settings' }
    return { isConfigured: false, source: 'none' }
  }

  override effectiveApiKeyFrom(settings: VoiceProviderSettings): string | undefined {
    return platformAccessTokenFrom(settings) ?? undefined
  }

  // The platform sign-in is its credential: it takes no key, and it is managed under Account.
  override readonly connectionSaveSchema: z.ZodType<VoiceConnectionSave> = voiceConnectionSaveSchema.pick({ ttsVoice: true })

  override availability(_role: VoiceRole, settings: VoiceProviderSettings): VoiceAvailability {
    return this.apiKeyStatusFrom(settings).isConfigured ? { ready: true } : { ready: false, reason: 'Sign in required' }
  }

  protected override credentialView(): undefined {
    return undefined
  }

  protected override apiBaseUrl(): string {
    return `${getPlatformProxyBaseUrl()}/v1/openai`
  }

  protected override messages(): OpenaiVoiceMessages {
    return PLATFORM_VOICE_MESSAGES
  }
}
