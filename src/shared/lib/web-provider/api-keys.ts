import type { ApiKeySettings } from '../config/settings'
import type { WebProviderId } from './types'

/** Shared by the settings UI and host. Providers without a key input have no entry. */
export const WEB_PROVIDER_KEYS = [
  { id: 'exa', field: 'exaApiKey', env: 'EXA_API_KEY', requiresApiKey: false },
  { id: 'youcom', field: 'ydcApiKey', env: 'YDC_API_KEY', requiresApiKey: false },
  { id: 'tavily', field: 'tavilyApiKey', env: 'TAVILY_API_KEY', requiresApiKey: false },
  { id: 'firecrawl', field: 'firecrawlApiKey', env: 'FIRECRAWL_API_KEY', requiresApiKey: false },
  { id: 'keenable', field: 'keenableApiKey', env: 'KEENABLE_API_KEY', requiresApiKey: false },
  { id: 'context', field: 'contextApiKey', env: 'CONTEXT_DEV_API_KEY', requiresApiKey: true },
] as const satisfies readonly {
  id: WebProviderId
  field: keyof ApiKeySettings
  env: string
  requiresApiKey: boolean
}[]

export type WebApiKeyProviderId = (typeof WEB_PROVIDER_KEYS)[number]['id']

export function webProviderKey(id: WebProviderId | null | undefined) {
  return WEB_PROVIDER_KEYS.find(key => key.id === id)
}
