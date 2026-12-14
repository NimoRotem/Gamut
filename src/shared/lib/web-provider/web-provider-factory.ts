import { getSettings, type ApiKeyStatus, type AppSettings } from '../config/settings'
import type { BaseWebProvider, WebProviderSettings } from './base-web-provider'
import { WEB_PROVIDER_KEYS, type WebApiKeyProviderId } from './api-keys'
import { ContextWebProvider } from './context-web-provider'
import { ExaWebProvider } from './exa-web-provider'
import { FirecrawlWebProvider } from './firecrawl-web-provider'
import { ParallelWebProvider } from './parallel-web-provider'
import { YouComWebProvider } from './youcom-web-provider'
import { KeenableWebProvider } from './keenable-web-provider'
import { PlatformWebProvider } from './platform-web-provider'
import { TavilyWebProvider } from './tavily-web-provider'
import type { WebProviderId } from './types'

type WebVendorId = Exclude<WebProviderId, 'native'>

const WEB_PROVIDERS: Record<WebVendorId, BaseWebProvider> = {
  exa: new ExaWebProvider(),
  parallel: new ParallelWebProvider(),
  platform: new PlatformWebProvider(),
  context: new ContextWebProvider(),
  youcom: new YouComWebProvider(),
  tavily: new TavilyWebProvider(),
  firecrawl: new FirecrawlWebProvider(),
  keenable: new KeenableWebProvider(),
}

function isVendorId(id: string): id is WebVendorId {
  return id !== 'native' && id in WEB_PROVIDERS
}

export function getWebProvider(id: WebVendorId): BaseWebProvider {
  return WEB_PROVIDERS[id]
}

export function hasWebProviderKey(id: WebApiKeyProviderId, settings: WebProviderSettings): boolean {
  return getWebProvider(id).apiKeyStatusFrom(settings).isConfigured
}

export function webProviderKeyStatusesFrom(settings: WebProviderSettings) {
  const statuses = {} as Record<WebApiKeyProviderId, ApiKeyStatus>
  for (const { id } of WEB_PROVIDER_KEYS) {
    statuses[id] = getWebProvider(id).apiKeyStatusFrom(settings)
  }
  return statuses
}

/** Look up by untrusted id string; null for a miss. */
export function findWebProvider(id: string): BaseWebProvider | null {
  return isVendorId(id) ? WEB_PROVIDERS[id] : null
}

/**
 * Sticky like LLM/STT: a stored pin is a contract (broken credential fails loud). A vendor that also
 * works without a key (Exa, You.com, Tavily, Firecrawl, Keenable) does so when none is configured,
 * never when one is refused.
 * Unset → Platform if Gamut login, else native. Exa is never auto-selected.
 */
export async function resolveEffectiveWebVendor(): Promise<WebProviderId> {
  return resolveEffectiveWebVendorFrom(await getSettings())
}

/** {@link resolveEffectiveWebVendor} from settings the caller already read. */
export function resolveEffectiveWebVendorFrom(settings: Pick<AppSettings, 'webProvider' | 'apiKeys' | 'platformAuth'>): WebProviderId {
  const stored = settings.webProvider
  if (stored === 'native') return 'native'
  if (stored && isVendorId(stored)) return stored
  if (WEB_PROVIDERS.platform.apiKeyStatusFrom(settings).isConfigured) return 'platform'
  return 'native'
}

/** Active host provider, or null when effective vendor is native. */
export async function getActiveWebProvider(): Promise<BaseWebProvider | null> {
  return activeWebProviderFrom(await getSettings())
}

/** {@link getActiveWebProvider} from settings the caller already read. */
export function activeWebProviderFrom(settings: Pick<AppSettings, 'webProvider' | 'apiKeys' | 'platformAuth'>): BaseWebProvider | null {
  const id = resolveEffectiveWebVendorFrom(settings)
  return isVendorId(id) ? WEB_PROVIDERS[id] : null
}

/** Null leaves page reading to the agent's built-in WebFetch. */
export function activeWebFetchProviderFrom(
  settings: Pick<AppSettings, 'webProvider' | 'webFetchMode' | 'apiKeys' | 'platformAuth'>,
  provider = activeWebProviderFrom(settings),
): BaseWebProvider | null {
  return settings.webFetchMode !== 'native' && provider?.fetch ? provider : null
}
