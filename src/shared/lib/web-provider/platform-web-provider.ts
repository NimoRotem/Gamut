import { z } from 'zod'
import { getPlatformProxyBaseUrl } from '@shared/lib/platform-auth/config'
import { getPlatformAccessToken, platformAccessTokenFrom } from '@shared/lib/services/platform-auth-service'
import type { ApiKeyStatus } from '../config/settings'
import { NonRetryableError } from '../utils/retry'
import { BaseWebProvider, type WebProviderSettings } from './base-web-provider'
import { ExpectedWebError } from './expected-web-error'
import {
  buildExaContentsBody,
  buildExaSearchBody,
  mapExaContentsResponse,
  mapExaSearchResponse,
} from './exa-web-provider'
import type {
  WebFetchOptions,
  WebFetchResult,
  WebProviderId,
  WebSearchOptions,
  WebSearchResponse,
} from './types'

/** Proxy status → user remedy. 401/403/402 must not share copy (proxy auth.ts, billing/gate.ts). */
const PROXY_REMEDIES: Record<number, string> = {
  401: 'your Gamut session has expired or is invalid. Sign in again, or pick a different provider under the Web provider setting in Settings.',
  403: 'your Gamut account does not have access to it (the trial may have ended, or the membership is inactive). Check your account, or pick a different provider under the Web provider setting in Settings.',
  402: 'your Gamut account has a billing issue. Resolve billing, or switch to Native or Exa under the Web provider setting in Settings.',
}

// The proxy forwards Exa's own 401/402/403 unchanged, so only its own error body means the caller was refused.
const ProxyErrorBodySchema = z.object({ type: z.literal('error'), error: z.object({ type: z.string() }) })

class ProxyRefusal extends NonRetryableError {}

function mapPlatformWebError(err: unknown, surface: 'search' | 'fetch'): unknown {
  const remedy = err instanceof ProxyRefusal && err.status ? PROXY_REMEDIES[err.status] : undefined
  if (!remedy) return err
  return new ExpectedWebError(`Platform web ${surface} is unavailable: ${remedy}`)
}

/** Gamut web vendor: Exa shape via platform proxy (Bearer). Credential is the platform login. */
export class PlatformWebProvider extends BaseWebProvider {
  readonly id: WebProviderId = 'platform'
  readonly name = 'Platform'

  protected readonly envVarName = 'PLATFORM_TOKEN'

  override async getApiKeyStatus(): Promise<ApiKeyStatus> {
    if (await getPlatformAccessToken()) return { isConfigured: true, source: 'settings' }
    if (process.env[this.envVarName]) return { isConfigured: true, source: 'env' }
    return { isConfigured: false, source: 'none' }
  }

  override apiKeyStatusFrom(settings: WebProviderSettings): ApiKeyStatus {
    if (platformAccessTokenFrom(settings)) return { isConfigured: true, source: 'settings' }
    if (process.env[this.envVarName]) return { isConfigured: true, source: 'env' }
    return { isConfigured: false, source: 'none' }
  }

  override async getEffectiveApiKey(): Promise<string | undefined> {
    return (await getPlatformAccessToken()) ?? process.env[this.envVarName] ?? undefined
  }

  override effectiveApiKeyFrom(settings: WebProviderSettings): string | undefined {
    return platformAccessTokenFrom(settings) ?? process.env[this.envVarName] ?? undefined
  }

  private async requireToken(surface: 'search' | 'fetch', settings?: WebProviderSettings): Promise<string> {
    const token = await this.apiKeyFor(settings)
    if (!token) {
      throw new ExpectedWebError(
        `Platform web ${surface} is unavailable: you are not signed into Gamut. Sign in, or pick a different provider under the Web provider setting in Settings.`,
      )
    }
    return token
  }

  private async postToProxy(path: string, token: string, body: string): Promise<unknown> {
    return this.fetchJson(`${getPlatformProxyBaseUrl()}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body,
    })
  }

  async search(query: string, opts: WebSearchOptions, settings?: WebProviderSettings): Promise<WebSearchResponse> {
    const token = await this.requireToken('search', settings)
    const body = buildExaSearchBody(query, opts, this.clampNumResults(opts.numResults))
    try {
      return mapExaSearchResponse(await this.postToProxy('/v1/exa/search', token, body))
    } catch (err) {
      throw mapPlatformWebError(err, 'search')
    }
  }

  async fetch(url: string, opts: WebFetchOptions, settings?: WebProviderSettings): Promise<WebFetchResult> {
    const token = await this.requireToken('fetch', settings)
    const body = buildExaContentsBody(url, this.clampMaxChars(opts.maxChars))
    try {
      const json = await this.postToProxy('/v1/exa/contents', token, body)
      return mapExaContentsResponse(json, new Date().toISOString())
    } catch (err) {
      throw mapPlatformWebError(err, 'fetch')
    }
  }

  protected override async statusError(res: Response): Promise<Error> {
    if (!PROXY_REMEDIES[res.status]) return super.statusError(res)
    const fromProxy = ProxyErrorBodySchema.safeParse(await res.json().catch(() => undefined)).success
    return fromProxy ? new ProxyRefusal(`${this.name} request failed: ${res.status}`, res.status) : super.statusError(res)
  }

  async validateKey(): Promise<{ valid: boolean; error?: string }> {
    return { valid: false, error: 'Platform uses your Gamut login, not an API key.' }
  }
}
