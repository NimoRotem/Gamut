import type { RemoteMcpServer } from '../db/schema'
import { isPrivateHost, tryParseUrl } from '../utils/url-safety'
import { mcpSafeFetch } from './mcp-safe-fetch'
import { applyTokenClientAuth } from './oauth-client-auth'

const REVOCATION_TIMEOUT_MS = 10_000

export type McpRevocableGrant = Pick<
  RemoteMcpServer,
  'id' | 'authType' | 'accessToken' | 'refreshToken' | 'oauthRevocationEndpoint' | 'oauthRevocationAuthMethod' | 'oauthClientId' | 'oauthClientSecret'
>

/**
 * The revocation endpoint if tokens may be sent to it: HTTPS (RFC 7009 §2)
 * on a public host. It comes from the authorization server's metadata, so no
 * localhost exception applies.
 */
export function safeRevocationEndpoint(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const url = tryParseUrl(value)
  if (!url || url.protocol !== 'https:' || isPrivateHost(url.hostname)) return undefined
  return url.href
}

/**
 * Asks the authorization server to revoke an OAuth grant's tokens (RFC 7009),
 * refresh token first since revoking it usually ends the whole grant. Only
 * for a grant the connection got through OAuth; a manual token never leaves.
 * Best effort: failures are logged by status only and never thrown.
 */
export async function revokeMcpTokens(grant: McpRevocableGrant): Promise<void> {
  if (grant.authType !== 'oauth' || !grant.oauthRevocationEndpoint || !grant.oauthClientId) return
  const endpoint = safeRevocationEndpoint(grant.oauthRevocationEndpoint)
  if (!endpoint) {
    console.warn(`[mcp/oauth] Not revoking the tokens of MCP ${grant.id}: the revocation endpoint is not a public HTTPS URL`)
    return
  }
  const tokens = [
    ['refresh_token', grant.refreshToken],
    ['access_token', grant.accessToken],
  ] as const
  for (const [hint, token] of tokens) {
    if (!token) continue
    const body = new URLSearchParams({ token, token_type_hint: hint })
    const headers = new Headers({ 'Content-Type': 'application/x-www-form-urlencoded' })
    applyTokenClientAuth(grant.oauthRevocationAuthMethod, { clientId: grant.oauthClientId, clientSecret: grant.oauthClientSecret }, headers, body)
    try {
      // A redirect is answered as a failure, never followed with the token.
      const res = await mcpSafeFetch(endpoint, {
        method: 'POST', headers, body, signal: AbortSignal.timeout(REVOCATION_TIMEOUT_MS),
      }, { allowLocalhost: false }, { followRedirects: false })
      await res.body?.cancel().catch(() => undefined)
      if (!res.ok) console.warn(`[mcp/oauth] Revoking the ${hint} of MCP ${grant.id} failed (HTTP ${res.status})`)
    } catch (error) {
      console.warn(`[mcp/oauth] Revoking the ${hint} of MCP ${grant.id} failed:`, error instanceof Error ? error.name : 'unknown error')
    }
  }
}
