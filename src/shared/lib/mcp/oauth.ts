import crypto from 'crypto'
import { db } from '@shared/lib/db'
import { remoteMcpServers, type RemoteMcpServer } from '@shared/lib/db/schema'
import { and, eq } from 'drizzle-orm'
import { applyTokenClientAuth, chooseClientAuthMethod } from './oauth-client-auth'
import { revokeMcpTokens, safeRevocationEndpoint } from './oauth-revocation'
import { background } from '@shared/lib/background'
import { computeScopeUnion } from '@modelcontextprotocol/client'
import { mcpSafeFetch } from '@shared/lib/mcp/mcp-safe-fetch'
import { statelessRequest } from '@shared/lib/mcp/discover-tools'
import { validateMcpDiscoveryUrl } from '@shared/lib/utils/url-safety'
import type { OAuthMetadata } from './types'
import { protectedResourceMetadataSchema } from './oauth-metadata-schema'
import {
  mcpOAuthTokenResponseSchema,
  type McpOAuthDelivery,
  type McpOAuthExchange,
  type McpOAuthTokenResponse,
  type PendingMcpOAuthFlow,
} from './oauth-pending-flow-schema'
import {
  claimPendingFlow,
  finishAfterErrorResponse,
  finishClaim,
  MCP_OAUTH_EXCHANGE_TIMEOUT_MS,
  savePendingFlow,
} from './oauth-pending-flows'

/**
 * OAuth setup failure whose message is safe to show in the UI verbatim. Carries
 * the authorization server's own error/error_description (e.g. a dynamic client
 * registration rejection reason) so users see why a connection failed instead
 * of a generic "Failed to initiate OAuth flow".
 */
export class McpOAuthSetupError extends Error {}

/**
 * Summarize an OAuth error response body for a user-facing message: prefer the
 * RFC 6749 error/error_description fields, fall back to the raw (truncated)
 * body — some servers reject with a bare-text body (e.g. Figma's "Forbidden").
 */
async function describeOAuthErrorBody(res: Response): Promise<string> {
  let text: string
  try {
    text = (await res.text()).trim()
  } catch {
    return ''
  }
  if (!text) return ''
  try {
    const parsed = JSON.parse(text) as { error?: unknown; error_description?: unknown }
    const detail = [parsed.error, parsed.error_description]
      .filter((v): v is string => typeof v === 'string' && v.length > 0)
      .join(': ')
    if (detail) return `: ${detail}`
  } catch {
    // Not JSON — fall through to the raw body
  }
  return `: ${text.slice(0, 200)}`
}

/**
 * Build the candidate well-known metadata URLs for an authorization server.
 *
 * For issuers with a path, RFC 8414 inserts /.well-known/<name> between origin
 * and path; OpenID Connect appends to the issuer. We try both, in the order
 * most likely to succeed for MCP servers.
 */
export function buildAuthServerMetadataUrls(authServerUrl: string): string[] {
  let parsed: URL
  try {
    parsed = new URL(authServerUrl)
  } catch {
    return []
  }
  const origin = parsed.origin
  const path = parsed.pathname.replace(/\/+$/, '')
  const appendBase = `${origin}${path}`

  if (path === '' || path === '/') {
    return [
      `${origin}/.well-known/oauth-authorization-server`,
      `${origin}/.well-known/openid-configuration`,
    ]
  }
  return [
    `${origin}/.well-known/oauth-authorization-server${path}`,
    `${appendBase}/.well-known/oauth-authorization-server`,
    `${origin}/.well-known/openid-configuration${path}`,
    `${appendBase}/.well-known/openid-configuration`,
  ]
}

/**
 * Generate PKCE code verifier and challenge.
 */
function generatePKCE(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = crypto.randomBytes(32).toString('base64url')
  const codeChallenge = crypto
    .createHash('sha256')
    .update(codeVerifier)
    .digest('base64url')
  return { codeVerifier, codeChallenge }
}

/**
 * Discover OAuth metadata from an MCP server.
 *
 * Flow:
 * 1. Make an unauthenticated initialize request to the MCP URL (a 2026-07-28
 *    tools/list if the server refuses initialize itself)
 * 2. Use WWW-Authenticate resource_metadata or the resource's well-known URLs
 * 3. Fetch Protected Resource Metadata (RFC 9728)
 * 4. Fetch Authorization Server Metadata (RFC 8414 / OpenID Connect Discovery)
 */
export async function discoverOAuthMetadata(mcpUrl: string): Promise<{
  metadata: OAuthMetadata
  resource: string
  scopesSupported?: string[]
  challengeScope?: string
} | null> {
  try {
    // Step 1: Probe with the same valid initialize shape used by tool discovery.
    const probeHeaders = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
    let probeResponse = await mcpSafeFetch(mcpUrl, {
      method: 'POST',
      headers: probeHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0', method: 'initialize', id: 1,
        params: {
          protocolVersion: '2025-03-26', capabilities: {},
          clientInfo: { name: 'Gamut', version: '1.0.0' },
        },
      }),
    })

    // Discovery only needs status and headers. A valid initialize can return an
    // SSE stream that stays open; release it before fetching OAuth metadata.
    await probeResponse.body?.cancel().catch(() => undefined)

    // A server that only speaks MCP 2026-07-28 refuses `initialize` for its
    // shape (400: it lacks that era's headers), which says nothing about
    // credentials. Ask it in its own form, for what tool discovery asks.
    if (probeResponse.status === 400) {
      probeResponse = await mcpSafeFetch(mcpUrl, statelessRequest('tools/list', 1, probeHeaders))
      await probeResponse.body?.cancel().catch(() => undefined)
    }

    if (probeResponse.status !== 401 && !probeResponse.ok) {
      return null
    }

    // Step 2: Extract resource_metadata (and any scope challenge) from
    // WWW-Authenticate. RFC 6750 §3 lets the resource server name the scopes
    // required for access; the MCP auth spec makes this the top-priority source
    // for the scope the client requests, ahead of scopes_supported.
    const wwwAuth = probeResponse.headers.get('WWW-Authenticate') || ''
    const resourceMetadataMatch = wwwAuth.match(/resource_metadata="([^"]+)"/)
    const challengeScopeMatch = wwwAuth.match(/scope="([^"]+)"/)
    const challengeScope = challengeScopeMatch ? challengeScopeMatch[1] : undefined

    let authServerUrl: string
    let resource: string
    // Scopes advertised by the Protected Resource Metadata (RFC 9728). Per the
    // MCP auth spec's scope-selection strategy, when the 401 WWW-Authenticate
    // carries no `scope`, the client requests all of the resource's
    // scopes_supported. Captured here so the caller can put it on the auth URL.
    let resourceScopes: string[] | undefined

    // Some servers allow initialize before login; others omit WWW-Authenticate
    // on their 401. RFC 9728 also permits discovering metadata directly at the
    // resource's well-known location (Gorgias, Deel, Teamwork, Harness, Aiven).
    let discoveredResourceMetadata: ReturnType<typeof protectedResourceMetadataSchema.parse> | undefined
    if (!resourceMetadataMatch) {
      const endpoint = new URL(mcpUrl)
      const path = endpoint.pathname.replace(/\/+$/, '')
      const metadataUrls = [...new Set([
        `${endpoint.origin}/.well-known/oauth-protected-resource${path}`,
        `${endpoint.origin}/.well-known/oauth-protected-resource`,
      ])]
      for (const metadataUrl of metadataUrls) {
        try {
          const res = await mcpSafeFetch(metadataUrl)
          if (!res.ok) continue
          const parsed = protectedResourceMetadataSchema.safeParse(await res.json())
          if (parsed.success) {
            discoveredResourceMetadata = parsed.data
            break
          }
        } catch {
          continue
        }
      }
      if (probeResponse.ok && !discoveredResourceMetadata) return null
    }

    if (discoveredResourceMetadata) {
      resource = discoveredResourceMetadata.resource || mcpUrl
      resourceScopes = discoveredResourceMetadata.scopes_supported
      authServerUrl = discoveredResourceMetadata.authorization_servers[0]
    } else if (resourceMetadataMatch) {
      // RFC 9728: Fetch Protected Resource Metadata.
      // SSRF: server-controlled WWW-Authenticate URL — mcpSafeFetch rejects
      // private/loopback (incl. DNS-rebind) before connecting.
      const resourceMetadataUrl = resourceMetadataMatch[1]
      const resourceRes = await mcpSafeFetch(resourceMetadataUrl)
      if (!resourceRes.ok) {
        throw new Error(`Failed to fetch resource metadata: ${resourceRes.status}`)
      }
      const resourceMetadata = (await resourceRes.json()) as {
        resource?: string
        authorization_servers?: string[]
        scopes_supported?: string[]
      }
      resource = resourceMetadata.resource || new URL(mcpUrl).origin
      resourceScopes = resourceMetadata.scopes_supported
      const authServers = resourceMetadata.authorization_servers || []
      if (authServers.length === 0) {
        throw new Error('No authorization servers found in resource metadata')
      }
      authServerUrl = authServers[0]
    } else {
      // Fallback: try .well-known on the MCP server's origin
      const origin = new URL(mcpUrl).origin
      resource = origin
      authServerUrl = origin
    }

    // Step 3: Fetch Authorization Server Metadata.
    // RFC 8414 §3.1 specifies that when the issuer URL has a path component,
    // the well-known segment is inserted between origin and path (e.g.
    // https://host/.well-known/oauth-authorization-server/path), not appended.
    // Some servers (e.g. Meta's MCP) only expose the path-aware form.
    // OpenID Connect Discovery 1.0 instead appends to the issuer.
    // SSRF guard (SUP-235): authServerUrl is server-supplied (either from the
    // protected-resource metadata's authorization_servers[0] or the MCP
    // origin). Reject private/loopback auth servers before deriving and
    // fetching any well-known URLs from them; throwing fails discovery closed.
    await validateMcpDiscoveryUrl(authServerUrl)

    const wellKnownUrls = buildAuthServerMetadataUrls(authServerUrl)

    for (const url of wellKnownUrls) {
      try {
        // mcpSafeFetch rejects private/loopback; catch skips to the next candidate.
        const res = await mcpSafeFetch(url)
        if (res.ok) {
          const metadata = (await res.json()) as OAuthMetadata
          if (metadata.authorization_endpoint && metadata.token_endpoint) {
            // Prefer the resource's advertised scopes; fall back to the
            // authorization server's scopes_supported.
            return {
              metadata,
              resource,
              scopesSupported: resourceScopes ?? metadata.scopes_supported,
              challengeScope,
            }
          }
        }
      } catch {
        continue
      }
    }

    throw new Error('Could not discover OAuth metadata from authorization server')
  } catch (error) {
    console.error('[mcp/oauth] Discovery failed:', error)
    return null
  }
}

/**
 * Register a dynamic client with the authorization server (RFC 7591).
 * Throws McpOAuthSetupError with the server's rejection reason on failure.
 */
export async function registerDynamicClient(
  registrationEndpoint: string,
  redirectUri: string,
  clientName: string,
): Promise<{ clientId: string; clientSecret?: string; scope?: string; tokenEndpointAuthMethod?: string }> {
  let res: Response
  try {
    res = await mcpSafeFetch(registrationEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: clientName,
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    })
  } catch (error) {
    throw new McpOAuthSetupError(
      `Could not reach the authorization server's registration endpoint: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  if (!res.ok) {
    throw new McpOAuthSetupError(
      `The authorization server rejected client registration (HTTP ${res.status})${await describeOAuthErrorBody(res)}`,
    )
  }

  let data: { client_id: string; client_secret?: string; scope?: string; token_endpoint_auth_method?: string }
  try {
    data = await res.json()
  } catch {
    throw new McpOAuthSetupError(
      'The authorization server returned an invalid client registration response',
    )
  }
  return {
    clientId: data.client_id,
    clientSecret: data.client_secret,
    scope: data.scope,
    tokenEndpointAuthMethod: data.token_endpoint_auth_method,
  }
}

function isCustomSchemeRedirect(redirectUri: string): boolean {
  return !/^https?:/i.test(redirectUri)
}

// 4xx body / Location only — a 200 login page must not match on page text.
function authorizeResponseRejectsRedirect(
  status: number,
  body: string,
  location: string | null,
): boolean {
  if (location) {
    const query = location.includes('?') ? location.slice(location.indexOf('?') + 1) : ''
    if (query) {
      const error = new URLSearchParams(query).get('error')
      if (error === 'invalid_redirect_uri') return true
    }
  }
  if (status < 400 || status > 499) return false
  try {
    const parsed = JSON.parse(body) as { error?: unknown; error_description?: unknown }
    if (parsed.error === 'invalid_redirect_uri') return true
    if (
      typeof parsed.error_description === 'string' &&
      /invalid redirect uri|redirect uri must use https|redirect uri.*does not match allowed patterns/i.test(parsed.error_description)
    ) {
      return true
    }
  } catch {
    // Not JSON — Canva returns text/plain "Invalid redirect URI."
  }
  return /invalid[_\s-]?redirect[_\s-]?uri/i.test(body)
}

async function authorizeRejectsRedirect(
  authorizationEndpoint: string,
  clientId: string,
  redirectUri: string,
  resource?: string,
): Promise<boolean> {
  let authUrl: URL
  try {
    authUrl = new URL(authorizationEndpoint)
  } catch {
    return false
  }
  const { codeChallenge } = generatePKCE()
  authUrl.searchParams.set('response_type', 'code')
  authUrl.searchParams.set('client_id', clientId)
  authUrl.searchParams.set('redirect_uri', redirectUri)
  authUrl.searchParams.set('code_challenge', codeChallenge)
  authUrl.searchParams.set('code_challenge_method', 'S256')
  authUrl.searchParams.set('state', 'redirect-probe')
  if (resource) authUrl.searchParams.set('resource', resource)

  try {
    const res = await mcpSafeFetch(authUrl.toString(), { method: 'GET' }, undefined, {
      followRedirects: false,
    })
    const body = await res.text().catch(() => '')
    return authorizeResponseRejectsRedirect(res.status, body, res.headers.get('location'))
  } catch (error) {
    console.error(
      `[mcp/oauth] Authorize redirect probe failed for ${redirectUri}; keeping candidate:`,
      error,
    )
    return false
  }
}

// Try each redirect until register AND authorize accept it (Canva 400s only at authorize).
async function registerDynamicClientWithFallback(
  registrationEndpoint: string,
  redirectCandidates: string[],
  clientName: string,
  authorizationEndpoint: string,
  resource?: string,
): Promise<{ clientId: string; clientSecret?: string; scope?: string; tokenEndpointAuthMethod?: string; redirectUri: string }> {
  let lastError: McpOAuthSetupError | undefined
  for (let i = 0; i < redirectCandidates.length; i++) {
    const redirectUri = redirectCandidates[i]
    try {
      const registration = await registerDynamicClient(registrationEndpoint, redirectUri, clientName)
      const hasFallback = i < redirectCandidates.length - 1
      if (hasFallback && isCustomSchemeRedirect(redirectUri)) {
        const rejected = await authorizeRejectsRedirect(
          authorizationEndpoint,
          registration.clientId,
          redirectUri,
          resource,
        )
        if (rejected) {
          console.error(
            `[mcp/oauth] Authorization rejected redirect ${redirectUri}; trying next candidate`,
          )
          lastError = new McpOAuthSetupError(
            'The authorization server rejected the redirect URI',
          )
          continue
        }
      }
      return { ...registration, redirectUri }
    } catch (error) {
      if (!(error instanceof McpOAuthSetupError)) throw error
      console.error(`[mcp/oauth] Dynamic registration failed for redirect ${redirectUri}:`, error.message)
      lastError = error
    }
  }
  throw lastError ?? new McpOAuthSetupError('No redirect URLs available for client registration')
}

/**
 * How the callback route hands the result back to the client: the custom app
 * scheme path is fetched and parsed by the Electron main process, while the
 * http loopback path is loaded in the external browser and must hand back to
 * the app. Stored with the flow, since the callback may reach another process.
 */
type DeliveryFlags = {
  electron?: boolean
  redirectWasScheme?: boolean
  desktopProtocol?: string
}

function deliveryFlags(delivery: McpOAuthDelivery | undefined): DeliveryFlags {
  if (!delivery) return {}
  return {
    electron: delivery.electron,
    redirectWasScheme: delivery.redirectWasScheme,
    desktopProtocol: delivery.desktopProtocol,
  }
}

// The custom app scheme candidate (if any) names the desktop deep-link protocol.
function desktopProtocolFromCandidates(redirectCandidates: string[]): string | undefined {
  return redirectCandidates.find((c) => !/^https?:/i.test(c))?.split('://')[0] || undefined
}

/**
 * The serializable descriptor of a started flow: everything the callback
 * needs, on whichever process it lands, to check the response and rebuild the
 * token request.
 */
function pendingFlowDescriptor(options: {
  metadata: OAuthMetadata
  redirectUri: string
  redirectCandidates: string[]
  electron: boolean
  resource: string
  clientId: string
  clientSecret?: string
  registeredAuthMethod?: string
  codeVerifier: string
  requestedScope?: string
  target: McpOAuthExchange['target']
}): Omit<PendingMcpOAuthFlow, 'state'> {
  const { metadata } = options
  const client = { clientId: String(options.clientId), clientSecret: options.clientSecret, registeredMethod: options.registeredAuthMethod }
  const revocationEndpoint = safeRevocationEndpoint(metadata.revocation_endpoint)
  return {
    issuer: {
      expected: typeof metadata.issuer === 'string' && metadata.issuer ? metadata.issuer : undefined,
      required: metadata.authorization_response_iss_parameter_supported === true,
    },
    delivery: {
      electron: options.electron,
      redirectWasScheme: isCustomSchemeRedirect(options.redirectUri),
      desktopProtocol: desktopProtocolFromCandidates(options.redirectCandidates),
    },
    exchange: {
      tokenEndpoint: metadata.token_endpoint,
      redirectUri: options.redirectUri,
      resource: options.resource,
      clientId: String(options.clientId),
      clientSecret: options.clientSecret ? String(options.clientSecret) : undefined,
      tokenAuthMethod: chooseClientAuthMethod(client, metadata.token_endpoint_auth_methods_supported),
      ...(revocationEndpoint ? {
        revocationEndpoint,
        revocationAuthMethod: chooseClientAuthMethod(client, metadata.revocation_endpoint_auth_methods_supported),
      } : {}),
      codeVerifier: options.codeVerifier,
      requestedScope: options.requestedScope,
      target: options.target,
    },
  }
}

/**
 * Checks an authorization error response (`?error=…`) against its flow, and
 * ends the flow when the response is genuine. A response with the wrong issuer
 * leaves the flow for the legitimate callback.
 */
export async function validateAndConsumeOAuthErrorResponse(
  state: string | null | undefined,
  iss: string | null | undefined,
): Promise<{ valid: true; error?: undefined } & DeliveryFlags | { valid: false; error: string } & DeliveryFlags> {
  if (!state) {
    return {
      valid: false,
      error: 'Missing OAuth state parameter',
    }
  }

  const validation = await finishAfterErrorResponse(state, iss)
  if (!validation.valid) {
    console.error('[mcp/oauth] Authorization error response refused:', validation.error)
    return { valid: false, error: validation.error, ...deliveryFlags(validation.delivery) }
  }
  return { valid: true, ...deliveryFlags(validation.delivery) }
}

/**
 * Initiate an OAuth flow for a remote MCP server.
 * Returns the authorization URL to redirect the user to.
 */
/**
 * The method a stored client registered with, kept on reconnect while the
 * issuer is the same. A client saved before methods were recorded sent its
 * secret in the body, so it keeps doing that.
 */
function storedClientAuthMethod(
  existing: Pick<RemoteMcpServer, 'oauthIssuer' | 'oauthTokenAuthMethod' | 'oauthClientSecret'>,
  metadata: OAuthMetadata,
): string | undefined {
  if (existing.oauthIssuer && existing.oauthIssuer !== metadata.issuer) return undefined
  if (existing.oauthTokenAuthMethod) return existing.oauthTokenAuthMethod
  return existing.oauthClientSecret ? 'client_secret_post' : undefined
}

/**
 * Pick the redirect to send when the caller supplied its own client_id.
 *
 * Dynamic registration learns which redirect an authorization server accepts by
 * trying each candidate, but a supplied client_id skips registration entirely,
 * so there is nothing to learn it from. A supplied client_id also means the
 * redirect was registered by hand in the provider's console, and those consoles
 * take http(s) only — a custom app scheme could never have been registered
 * there. Prefer the http(s) candidate, which on desktop is the loopback URL.
 */
function redirectForSuppliedClient(redirectCandidates: string[], fallback: string): string {
  return redirectCandidates.find((candidate) => /^https?:/i.test(candidate)) ?? fallback
}

/**
 * What the connection's last completed authorization asked for and was granted,
 * while the same authorization server is in charge. offline_access is left to
 * withOfflineAccess, which pairs it with prompt=consent.
 */
function previousGrant(existing: RemoteMcpServer | undefined, metadata: OAuthMetadata): string | undefined {
  if (!existing || (existing.oauthIssuer && existing.oauthIssuer !== metadata.issuer)) return undefined
  const scopes = computeScopeUnion(existing.oauthRequestedScope ?? undefined, existing.oauthGrantedScope ?? undefined)
  return scopes?.split(' ').filter(token => token !== 'offline_access').join(' ') || undefined
}

/** A satisfied challenge belongs to the old grant. Only outstanding requests can follow an issuer change. */
function pendingChallenges(existing: RemoteMcpServer | undefined): string | undefined {
  if (!existing?.oauthStepUpScope) return undefined
  const granted = new Set(existing.oauthGrantedScope?.split(/\s+/))
  return existing.oauthStepUpScope.split(/\s+/).filter(scope => !granted.has(scope)).join(' ') || undefined
}

/**
 * MCP auth spec "Refresh Tokens" (SEP-2207): resource servers never list
 * `offline_access`, so OIDC servers like Amplitude's (Ory Hydra) issue no
 * refresh token unless the client adds it from the AS metadata. OIDC Core
 * §11 has the AS ignore it without `prompt=consent`. With no scope selected
 * nothing is added: a lone `offline_access` would replace the AS's default
 * scopes and yield a token that can't call the server.
 */
export function withOfflineAccess(
  scope: string | undefined,
  authServerScopes: string[] | undefined,
): { scope?: string; prompt?: 'consent' } {
  if (!scope || !authServerScopes?.includes('offline_access')) return { scope }
  if (scope.split(/\s+/).includes('offline_access')) return { scope }
  return { scope: `${scope} offline_access`, prompt: 'consent' }
}

export async function initiateOAuthFlow(
  mcpId: string,
  mcpUrl: string,
  redirectCandidates: string[],
  electron = false,
  clientNameOverride?: string,
  clientIdOverride?: string,
  clientSecretOverride?: string,
): Promise<{
  authorizationUrl: string
  state: string
} | null> {
  // Discover OAuth endpoints
  const discovery = await discoverOAuthMetadata(mcpUrl)
  if (!discovery) return null

  const { metadata, resource, scopesSupported, challengeScope } = discovery

  // Verify S256 is supported
  const supportedMethods = metadata.code_challenge_methods_supported || []
  if (supportedMethods.length > 0 && !supportedMethods.includes('S256')) {
    console.error('[mcp/oauth] Server does not support S256 PKCE')
    throw new McpOAuthSetupError(
      `The authorization server does not support the required S256 PKCE method (supports: ${supportedMethods.join(', ')})`,
    )
  }

  // Resolve client credentials: explicit override > dynamic registration > stored.
  let clientId: string | undefined
  let clientSecret: string | undefined
  let registeredScope: string | undefined
  let registeredAuthMethod: string | undefined
  // Redirect actually used on the authorization + token requests. Defaults to the
  // preferred candidate; dynamic registration may switch it to a fallback the AS
  // accepts (e.g. an http loopback URL when the custom app scheme is rejected),
  // and a supplied client_id pins it to the http(s) candidate.
  let redirectUri = redirectCandidates[0]

  // Check if we already have client credentials stored
  const [existing] = await db
    .select()
    .from(remoteMcpServers)
    .where(eq(remoteMcpServers.id, mcpId))
    .limit(1)

  if (clientIdOverride) {
    clientId = clientIdOverride
    clientSecret = clientSecretOverride || undefined
    redirectUri = redirectForSuppliedClient(redirectCandidates, redirectUri)
  } else if (metadata.registration_endpoint) {
    // Prefer a fresh dynamic registration over a stored client_id on re-auth: it
    // self-heals which redirect the AS accepts (custom scheme vs http loopback)
    // and re-binds to the current loopback port, so a client first registered
    // against a rejected scheme or a stale port doesn't break reconnection.
    try {
      const registration = await registerDynamicClientWithFallback(
        metadata.registration_endpoint,
        redirectCandidates,
        clientNameOverride && clientNameOverride.length > 0 ? clientNameOverride : 'Gamut',
        metadata.authorization_endpoint,
        resource,
      )
      clientId = registration.clientId
      clientSecret = registration.clientSecret
      registeredScope = registration.scope
      registeredAuthMethod = registration.tokenEndpointAuthMethod
      redirectUri = registration.redirectUri
    } catch (error) {
      if (!(error instanceof McpOAuthSetupError)) throw error
      if (existing?.oauthClientId) {
        // Registration failed unexpectedly — fall back to the stored client.
        clientId = existing.oauthClientId
        clientSecret = existing.oauthClientSecret || undefined
        registeredAuthMethod = storedClientAuthMethod(existing, metadata)
      } else {
        throw error
      }
    }
  } else if (existing?.oauthClientId) {
    clientId = existing.oauthClientId
    clientSecret = existing.oauthClientSecret || undefined
    registeredAuthMethod = storedClientAuthMethod(existing, metadata)
  }

  if (!clientId) {
    console.error('[mcp/oauth] No client_id available')
    throw new McpOAuthSetupError(
      'The authorization server does not support automatic client registration — provide an OAuth Client ID in the advanced connection options',
    )
  }

  // Generate PKCE and state
  const { codeVerifier, codeChallenge } = generatePKCE()
  const state = crypto.randomBytes(16).toString('hex')

  // Scope selection follows the MCP auth spec's priority order:
  //   1. the scope challenged in the 401 WWW-Authenticate header (RFC 6750 §3)
  //   2. the scope granted at dynamic client registration
  //   3. all scopes the resource/AS advertise in scopes_supported
  // Servers like Robinhood challenge no scope and their DCR echoes none, so we
  // fall to (3) and send scopes_supported (["internal"]); without any scope the
  // AS ignores the request and bounces the user back with no consent screen.
  // A reconnect keeps what was granted before and what step-up demanded since:
  // a fresh probe may advertise less, and dropping a scope breaks tools that used it.
  const requestedScope = computeScopeUnion(
    challengeScope || registeredScope || scopesSupported?.join(' '),
    previousGrant(existing, metadata),
    pendingChallenges(existing),
  )

  // The grant is written whole by the callback. Until then the server keeps
  // its current one, and only this flow's id marks it as the latest started.
  const flowId = crypto.randomUUID()
  await db.update(remoteMcpServers).set({ oauthPendingFlowId: flowId }).where(eq(remoteMcpServers.id, mcpId))

  // Store flow state for the callback, which may reach another process.
  await savePendingFlow(state, pendingFlowDescriptor({
    metadata,
    redirectUri,
    redirectCandidates,
    electron,
    resource,
    clientId,
    clientSecret,
    registeredAuthMethod,
    codeVerifier,
    requestedScope,
    target: { kind: 'existing', mcpId, flowId },
  }))

  // Build authorization URL
  let authUrl: URL
  try {
    authUrl = new URL(metadata.authorization_endpoint)
  } catch {
    throw new Error(`Invalid authorization endpoint URL: ${metadata.authorization_endpoint}`)
  }
  authUrl.searchParams.set('response_type', 'code')
  authUrl.searchParams.set('client_id', clientId)
  authUrl.searchParams.set('redirect_uri', redirectUri)
  authUrl.searchParams.set('code_challenge', codeChallenge)
  authUrl.searchParams.set('code_challenge_method', 'S256')
  authUrl.searchParams.set('state', state)
  // RFC 8707: bind the token's audience to this MCP resource. Required by the
  // MCP auth spec on both the authorization AND token requests — omitting it
  // here lets the AS issue a token with the wrong audience, which the resource
  // server then rejects on initialize (401).
  authUrl.searchParams.set('resource', resource)
  const { scope, prompt } = withOfflineAccess(requestedScope, metadata.scopes_supported)
  if (scope) {
    authUrl.searchParams.set('scope', scope)
  }
  if (prompt) {
    authUrl.searchParams.set('prompt', prompt)
  }

  return {
    authorizationUrl: authUrl.toString(),
    state,
  }
}

/**
 * Initiate an OAuth flow for a new MCP server (not yet in DB).
 * The server record is created only after tokens are obtained.
 */
export async function initiateNewServerOAuth(
  mcpUrl: string,
  name: string,
  redirectCandidates: string[],
  electron = false,
  userId?: string,
  clientNameOverride?: string,
  clientIdOverride?: string,
  clientSecretOverride?: string,
): Promise<{
  authorizationUrl: string
  state: string
} | null> {
  const discovery = await discoverOAuthMetadata(mcpUrl)
  if (!discovery) return null

  const { metadata, resource, scopesSupported, challengeScope } = discovery

  const supportedMethods = metadata.code_challenge_methods_supported || []
  if (supportedMethods.length > 0 && !supportedMethods.includes('S256')) {
    console.error('[mcp/oauth] Server does not support S256 PKCE')
    throw new McpOAuthSetupError(
      `The authorization server does not support the required S256 PKCE method (supports: ${supportedMethods.join(', ')})`,
    )
  }

  let clientId: string | undefined
  let clientSecret: string | undefined
  let registeredScope: string | undefined
  let registeredAuthMethod: string | undefined
  // Redirect actually used on the authorization + token requests. Defaults to the
  // preferred candidate; dynamic registration may switch it to a fallback the AS
  // accepts (e.g. an http loopback URL when the custom app scheme is rejected),
  // and a supplied client_id pins it to the http(s) candidate.
  let redirectUri = redirectCandidates[0]

  if (clientIdOverride) {
    clientId = clientIdOverride
    clientSecret = clientSecretOverride || undefined
    redirectUri = redirectForSuppliedClient(redirectCandidates, redirectUri)
  } else if (metadata.registration_endpoint) {
    const registration = await registerDynamicClientWithFallback(
      metadata.registration_endpoint,
      redirectCandidates,
      clientNameOverride && clientNameOverride.length > 0 ? clientNameOverride : 'Gamut',
      metadata.authorization_endpoint,
      resource,
    )
    clientId = registration.clientId
    clientSecret = registration.clientSecret
    registeredScope = registration.scope
    registeredAuthMethod = registration.tokenEndpointAuthMethod
    redirectUri = registration.redirectUri
  }

  if (!clientId) {
    console.error('[mcp/oauth] No client_id available — provide an OAuth Client ID or use a server that supports dynamic registration')
    throw new McpOAuthSetupError(
      'The authorization server does not support automatic client registration — provide an OAuth Client ID in the advanced connection options',
    )
  }

  // Scope selection follows the MCP auth spec's priority order:
  //   1. the scope challenged in the 401 WWW-Authenticate header (RFC 6750 §3)
  //   2. the scope granted at dynamic client registration
  //   3. all scopes the resource/AS advertise in scopes_supported
  // Servers like Robinhood challenge no scope and their DCR echoes none, so we
  // fall to (3) and send scopes_supported (["internal"]); without any scope the
  // AS ignores the request and bounces the user back with no consent screen.
  const requestedScope = challengeScope || registeredScope || scopesSupported?.join(' ') || undefined

  const { codeVerifier, codeChallenge } = generatePKCE()
  const state = crypto.randomBytes(16).toString('hex')

  await savePendingFlow(state, pendingFlowDescriptor({
    metadata,
    redirectUri,
    redirectCandidates,
    electron,
    resource,
    clientId,
    clientSecret,
    registeredAuthMethod,
    codeVerifier,
    requestedScope,
    target: { kind: 'new', name, url: mcpUrl, userId: userId || undefined },
  }))

  let authUrl: URL
  try {
    authUrl = new URL(metadata.authorization_endpoint)
  } catch {
    throw new Error(`Invalid authorization endpoint URL: ${metadata.authorization_endpoint}`)
  }
  authUrl.searchParams.set('response_type', 'code')
  authUrl.searchParams.set('client_id', clientId)
  authUrl.searchParams.set('redirect_uri', redirectUri)
  authUrl.searchParams.set('code_challenge', codeChallenge)
  authUrl.searchParams.set('code_challenge_method', 'S256')
  authUrl.searchParams.set('state', state)
  // RFC 8707: bind the token's audience to this MCP resource. Required by the
  // MCP auth spec on both the authorization AND token requests — omitting it
  // here lets the AS issue a token with the wrong audience, which the resource
  // server then rejects on initialize (401).
  authUrl.searchParams.set('resource', resource)
  const { scope, prompt } = withOfflineAccess(requestedScope, metadata.scopes_supported)
  if (scope) {
    authUrl.searchParams.set('scope', scope)
  }
  if (prompt) {
    authUrl.searchParams.set('prompt', prompt)
  }

  return { authorizationUrl: authUrl.toString(), state }
}

/**
 * Sends the authorization code to the token endpoint, once, and returns the
 * validated tokens or null. Logs say what failed, never the request or a
 * response that may hold a token.
 */
async function exchangeAuthorizationCode(
  exchange: McpOAuthExchange,
  code: string,
): Promise<McpOAuthTokenResponse | null> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: exchange.redirectUri,
    code_verifier: exchange.codeVerifier,
    resource: exchange.resource,
  })
  const headers = new Headers({ 'Content-Type': 'application/x-www-form-urlencoded' })
  applyTokenClientAuth(exchange.tokenAuthMethod, { clientId: exchange.clientId, clientSecret: exchange.clientSecret }, headers, body)

  let res: Response
  try {
    res = await mcpSafeFetch(exchange.tokenEndpoint, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(MCP_OAUTH_EXCHANGE_TIMEOUT_MS),
    })
  } catch (error) {
    console.error('[mcp/oauth] Token exchange error:', error)
    return null
  }

  if (!res.ok) {
    console.error(`[mcp/oauth] Token exchange failed (HTTP ${res.status})${await describeOAuthErrorBody(res)}`)
    return null
  }

  // Parsed by hand so a parse error, which quotes the body, never reaches a log:
  // some token endpoints answer form-encoded, tokens included.
  let tokens: unknown
  try {
    tokens = JSON.parse(await res.text())
  } catch {
    console.error(`[mcp/oauth] Token exchange response is not JSON (content-type: ${res.headers.get('content-type') ?? 'none'})`)
    return null
  }
  const parsed = mcpOAuthTokenResponseSchema.safeParse(tokens)
  if (!parsed.success) {
    console.error('[mcp/oauth] Token exchange response has no access token')
    return null
  }
  return parsed.data
}

/**
 * What a failed write says about itself, without the statement's parameters
 * (drizzle quotes them, tokens included, in its own error's message).
 */
function describeSaveError(error: unknown): string {
  if (error instanceof Error && error.cause instanceof Error) return `${error.cause.name}: ${error.cause.message}`
  return error instanceof Error ? error.name : 'unknown error'
}

/** RFC 6749 §5.1: a token response without `scope` was granted what was requested. */
function grantedScopes(exchange: McpOAuthExchange, tokens: McpOAuthTokenResponse) {
  return {
    oauthRequestedScope: exchange.requestedScope ?? null,
    oauthGrantedScope: tokens.scope || exchange.requestedScope || null,
  }
}

/**
 * Writes the flow's whole grant (client, endpoints, methods, issuer, tokens)
 * to the server row, creating it for a new server. An existing server is
 * written only while this is still its latest started flow; null when a later
 * start replaced it or the server was deleted, and the row is left as it was.
 */
async function saveConnectionCredentials(
  flow: PendingMcpOAuthFlow,
  tokens: McpOAuthTokenResponse,
): Promise<string | null> {
  const { exchange } = flow
  const now = new Date()
  const expiresIn = tokens.expires_in === null || tokens.expires_in === undefined ? Number.NaN : Number(tokens.expires_in)
  const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0
    ? new Date(now.getTime() + expiresIn * 1000)
    : null
  const grant = {
    authType: 'oauth' as const,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token || null,
    tokenExpiresAt: expiresAt,
    oauthTokenEndpoint: exchange.tokenEndpoint,
    oauthClientId: exchange.clientId,
    oauthClientSecret: exchange.clientSecret || null,
    oauthResource: exchange.resource,
    oauthTokenAuthMethod: exchange.tokenAuthMethod ?? null,
    oauthRevocationEndpoint: exchange.revocationEndpoint ?? null,
    oauthRevocationAuthMethod: exchange.revocationAuthMethod ?? null,
    oauthIssuer: flow.issuer.expected ?? null,
    ...grantedScopes(exchange, tokens),
    status: 'active' as const,
    updatedAt: now,
  }

  if (exchange.target.kind === 'new') {
    const id = crypto.randomUUID()
    await db.insert(remoteMcpServers).values({
      id,
      name: exchange.target.name,
      url: exchange.target.url,
      userId: exchange.target.userId,
      ...grant,
      createdAt: now,
    })
    return id
  }

  const [saved] = await db
    .update(remoteMcpServers)
    .set({ ...grant, errorMessage: null, oauthPendingFlowId: null })
    .where(and(
      eq(remoteMcpServers.id, exchange.target.mcpId),
      eq(remoteMcpServers.oauthPendingFlowId, exchange.target.flowId),
    ))
    .returning({ id: remoteMcpServers.id })
  return saved?.id ?? null
}

/**
 * Complete an OAuth flow by exchanging the authorization code for tokens.
 * Handles both new server creation and existing server re-auth.
 *
 * The flow may have been started by another process. The callback is checked
 * against the stored flow first; a wrong state or issuer changes nothing.
 * Then one callback claims the flow, so duplicates, on any process, never
 * exchange the code twice. Once the code has gone to the provider the flow is
 * finished whatever the answer: the code is single-use, a provider may already
 * have spent one whose answer was lost, and a provider may revoke the tokens
 * of a code presented twice (RFC 6749 §4.1.2). Starting the connection again
 * gets a fresh code. The credentials are written only by the callback that
 * finished the flow, after it did.
 */
export async function completeOAuthFlow(
  state: string,
  code: string,
  iss?: string | null,
): Promise<{
  success: boolean
  mcpId?: string
  /** True when this sign-in created the connection rather than reconnecting an existing one. */
  created?: boolean
  /** For the user, when there is more to say than that the exchange failed. */
  error?: string
} & DeliveryFlags> {
  const claimed = await claimPendingFlow(state, iss)
  if (!claimed.claimed) {
    console.error(`[mcp/oauth] Callback refused (${claimed.refusal})${claimed.detail ? `: ${claimed.detail}` : ''}`)
    return { success: false, error: claimed.error, ...deliveryFlags(claimed.delivery) }
  }

  const { claim } = claimed
  const delivery = deliveryFlags(claim.flow.delivery)
  const tokens = await exchangeAuthorizationCode(claim.flow.exchange, code)
  const finished = await finishClaim(claim)
  if (!tokens) return { success: false, ...delivery }
  if (!finished) {
    // The claim lapsed before the exchange returned, so this callback may no
    // longer write: by now the user may have started over and connected.
    console.error('[mcp/oauth] The flow ended before its token exchange returned; the tokens are dropped')
    return { success: false, error: 'The sign-in took too long to finish. Start the connection again', ...delivery }
  }

  try {
    const mcpId = await saveConnectionCredentials(claim.flow, tokens)
    if (mcpId) return { success: true, mcpId, created: claim.flow.exchange.target.kind === 'new', ...delivery }
    // Nothing holds these tokens, so they are given back to the provider.
    const { exchange } = claim.flow
    background(revokeMcpTokens({
      id: exchange.target.kind === 'existing' ? exchange.target.mcpId : 'new',
      authType: 'oauth',
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || null,
      oauthRevocationEndpoint: exchange.revocationEndpoint ?? null,
      oauthRevocationAuthMethod: exchange.revocationAuthMethod ?? null,
      oauthClientId: exchange.clientId,
      oauthClientSecret: exchange.clientSecret ?? null,
    }), { name: 'mcp-oauth.revoke-superseded-grant' })
    console.error('[mcp/oauth] A later sign-in replaced this one, or the server was deleted; the tokens are dropped')
    return { success: false, error: 'A newer sign-in for this connection replaced this one. Finish that one, or start the connection again', ...delivery }
  } catch (error) {
    console.error('[mcp/oauth] Could not save the connection:', describeSaveError(error))
    return { success: false, error: 'Could not save the connection. Start the connection again', ...delivery }
  }
}
