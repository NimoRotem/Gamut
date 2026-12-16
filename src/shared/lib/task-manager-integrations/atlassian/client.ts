import type { z } from 'zod'
import { defineLease } from '../../app-state'
import { atlassianTokenSchema } from './api-schema'
import type { AtlassianConfig } from './config-schema'
import { readAtlassianIntegration, revokeAtlassianAuthorization } from './store'

export class AtlassianApiError extends Error {
  constructor(readonly status: number) { super(`Atlassian request failed (${status})`); this.name = 'AtlassianApiError' }
}
const REQUEST_TIMEOUT_MS = 20_000
export async function atlassianRequest<T>(url: string, schema: z.ZodType<T>, token?: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const response = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  if (!response.ok) { await response.body?.cancel(); throw new AtlassianApiError(response.status) }
  return schema.parse(await response.json())
}
export function mintAtlassianToken(credentials: Pick<AtlassianConfig, 'clientId' | 'clientSecret'>, signal?: AbortSignal) {
  return atlassianRequest('https://auth.atlassian.com/oauth/token', atlassianTokenSchema, undefined,
    { grant_type: 'client_credentials', client_id: credentials.clientId, client_secret: credentials.clientSecret }, signal)
}
interface Token { value: string; expiresAt: number; version: string }
const tokens = new Map<string, Token>()
const refreshing = new Map<string, Promise<Token>>()
const mintClaims = defineLease({ name: 'claim:atlassian-token', ttlMs: 30_000 })
export function forgetAtlassianToken(id: string): void { tokens.delete(id) }
async function mint(id: string, config: AtlassianConfig): Promise<Token> {
  const turn = await mintClaims.acquireWhenFree(mintClaims.key(id, config.authorizationVersion), { timeoutMs: mintClaims.ttlMs + REQUEST_TIMEOUT_MS })
  if (!turn.acquired) return turn.result
  return mintClaims.hold(turn.lease, async holding => {
    await holding.confirm({ minRemainingMs: REQUEST_TIMEOUT_MS })
    const result = await mintAtlassianToken(config, holding.signal)
    return { value: result.access_token, expiresAt: Date.now() + result.expires_in * 1000, version: config.authorizationVersion }
  })
}
export class AtlassianClient {
  constructor(readonly integrationId: string) {}
  async authorization(expected?: { version: string; agentSlug: string }): Promise<string> {
    const { row, config } = await readAtlassianIntegration(this.integrationId)
    if (expected && (config.authorizationVersion !== expected.version || row.agentSlug !== expected.agentSlug)) throw new Error('Atlassian authorization changed')
    if (!['active', 'error'].includes(row.status) || config.authorizationError) throw new Error('Atlassian integration is not active')
    let token = tokens.get(row.id)
    if (!token || token.version !== config.authorizationVersion || token.expiresAt < Date.now() + 60_000) {
      const key = `${row.id}:${config.authorizationVersion}`
      let request = refreshing.get(key)
      if (!request) {
        request = mint(row.id, config).catch(async (error: unknown) => {
          if (error instanceof AtlassianApiError && error.status === 401) await revokeAtlassianAuthorization(row.id, config.authorizationVersion)
          throw error
        }).finally(() => { refreshing.delete(key) })
        refreshing.set(key, request)
      }
      token = await request
      const latest = await readAtlassianIntegration(row.id)
      if (!['active', 'error'].includes(latest.row.status) || latest.config.authorizationError || latest.config.authorizationVersion !== config.authorizationVersion) throw new Error('Atlassian authorization changed')
      tokens.set(row.id, token)
    }
    return token.value
  }
  async request<T>(path: string, schema: z.ZodType<T>, body?: unknown): Promise<T> {
    if (!path.startsWith('/') || path.startsWith('//')) throw new Error('Invalid Jira API path')
    const { row, config } = await readAtlassianIntegration(this.integrationId)
    const expected = { version: config.authorizationVersion, agentSlug: row.agentSlug }
    const url = `https://api.atlassian.com/ex/jira/${config.cloudId}/rest/api${path}`
    try { return await atlassianRequest(url, schema, await this.authorization(expected), body) }
    catch (error) { if (!(error instanceof AtlassianApiError) || error.status !== 401) throw error }
    // Only a failed token mint revokes, as on GitHub: one rejected request must not force re-entering credentials.
    forgetAtlassianToken(this.integrationId)
    return await atlassianRequest(url, schema, await this.authorization(expected), body)
  }
}
