import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { auditRuleChange, rulesAboutToBeRemoved } from '@shared/lib/proxy/rules/audit-events'
import crypto from 'crypto'
import { db } from '@shared/lib/db'
import { remoteMcpServers, agentRemoteMcps } from '@shared/lib/db/schema'
import { eq, and } from 'drizzle-orm'
import {
  initiateOAuthFlow,
  initiateNewServerOAuth,
  completeOAuthFlow,
  validateAndConsumeOAuthErrorResponse,
  discoverOAuthMetadata,
  McpOAuthSetupError,
} from '@shared/lib/mcp/oauth'
import { readFlowDelivery } from '@shared/lib/mcp/oauth-pending-flows'
import type { McpOAuthDelivery } from '@shared/lib/mcp/oauth-pending-flow-schema'
import type { McpToolInfo } from '@shared/lib/mcp/types'
import { orderRedirectCandidates } from '@shared/lib/mcp/common-servers'
import { getAppBaseUrlFromRequest, getCurrentUserId } from '@shared/lib/auth/config'
import { isAuthMode } from '@shared/lib/auth/mode'
import { getViewerUserId } from '@shared/lib/auth/ownership'
import { Authenticated, UsersMcpServer, IsAdmin, Or } from '../middleware/auth'
import { trackServerEvent } from '@shared/lib/analytics/server-analytics'
import { analyticsUrlOrigin } from '@shared/lib/analytics/url-origin'
import { logAuditEvent } from '@shared/lib/services/audit-log-service'
import { validateMcpDiscoveryUrl } from '@shared/lib/utils/url-safety'
import { discoverTools, McpDiscoveryError } from '@shared/lib/mcp/discover-tools'
import { withMcpAccessToken } from '@shared/lib/mcp/account-connection'
import { revokeMcpTokens } from '@shared/lib/mcp/oauth-revocation'
import { replaceOAuthGrant } from '@shared/lib/mcp/oauth-grant'
import { background } from '@shared/lib/background'
import {
  findAgentsAssignedRemoteMcp,
  resumeMcpReauthWaits,
  syncAgentsAssignedRemoteMcp,
  syncRemoteMcpAgents,
} from '@shared/lib/services/connection-sync-service'

const isUnauthorizedDiscovery = (error: unknown) => error instanceof McpDiscoveryError && error.status === 401

async function deleteServerAndRevoke(id: string): Promise<void> {
  // A refresh can replace the grant between a previous read and this delete.
  const [deleted] = await db.delete(remoteMcpServers).where(eq(remoteMcpServers.id, id)).returning()
  if (deleted) background(revokeMcpTokens(deleted), { name: 'remote-mcps.revoke-deleted-tokens' })
}

function safeParseTools(json: string | null): McpToolInfo[] {
  if (!json) return []
  try {
    return JSON.parse(json)
  } catch {
    return []
  }
}

/** Strip sensitive fields before sending to the frontend. */
function sanitizeServer(server: typeof remoteMcpServers.$inferSelect) {
  return {
    ...server,
    accessToken: undefined,
    refreshToken: undefined,
    oauthClientSecret: undefined,
    tools: safeParseTools(server.toolsJson),
  }
}

/**
 * Escape a string for safe inclusion in HTML content
 */
function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
}

type McpOAuthCallbackPayload = {
  type: 'mcp-oauth-callback'
  state?: string
  success: boolean
  mcpId?: string
  error?: string
}

function safeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
}

function renderMcpOAuthCallbackHtml(payload: McpOAuthCallbackPayload, message: string): string {
  const safeMessage = escapeHtml(message)
  const payloadJson = safeScriptJson(payload)
  const storageValueJson = safeScriptJson(JSON.stringify({
    ...payload,
    deliveredAt: Date.now(),
  }))

  return `
    <html><body><script>
      const payload = ${payloadJson};
      window.opener?.postMessage(payload, window.location.origin);
      try {
        const channel = new BroadcastChannel('mcp-oauth-callback');
        channel.postMessage(payload);
        channel.close();
      } catch {}
      try {
        localStorage.setItem('superagent.mcp-oauth-callback', ${storageValueJson});
        localStorage.removeItem('superagent.mcp-oauth-callback');
      } catch {}
      setTimeout(() => window.close(), 0);
    </script><p>${safeMessage}</p></body></html>
  `
}

/**
 * Callback page for the Electron http-loopback OAuth path. Unlike the custom
 * scheme path (where the Electron main process fetches this route directly), this
 * page is loaded in the user's external browser after the token exchange has
 * already completed server-side. It hands the result back into the app via the
 * custom scheme so the main process can notify the renderer over IPC.
 */
// Only SuperAgent desktop deep-link schemes — never arbitrary URI schemes from the client.
const DESKTOP_OAUTH_PROTOCOLS = new Set(['superagent', 'superagent-dev'])

function resolveDesktopOAuthProtocol(candidate?: string): string {
  if (candidate && DESKTOP_OAUTH_PROTOCOLS.has(candidate)) return candidate
  const fromEnv = process.env.SUPERAGENT_PROTOCOL
  if (fromEnv && DESKTOP_OAUTH_PROTOCOLS.has(fromEnv)) return fromEnv
  return 'superagent'
}

/**
 * Ordered redirect candidates for an OAuth flow. In Electron we prefer the custom
 * app scheme (port-independent, no external-browser hand-off needed) but fall back
 * to an http loopback URL for authorization servers that reject non-http(s)
 * redirects during dynamic client registration (e.g. cal.com). Web only has the
 * http URL.
 *
 * The loopback base must come from the request URL's origin (http://localhost:<apiPort>),
 * not getAppBaseUrlFromRequest: the packaged renderer is served from file://, so its
 * fetches carry `Origin: null`. The AS redirects the external browser here to complete
 * the flow, so the URL must be one the local API server actually answers on.
 * A cloud workspace driven by the desktop app is not on loopback: it uses its
 * public base URL, as for web, since its request URL is http behind the proxy
 * that ends TLS.
 *
 * Scheme from the Electron client (allowlisted): a cloud deployment serving a
 * proxied client has no SUPERAGENT_PROTOCOL of its own (SUP-560).
 *
 * Shared with the read-only redirect-uris route so the string we show a user to
 * paste into a provider console is the same one we later send.
 */
async function buildRedirectCandidates(
  c: Context,
  options: { electron: boolean; protocol?: string },
): Promise<string[]> {
  const protocol = resolveDesktopOAuthProtocol(options.protocol)
  const baseUrl = options.electron && !isAuthMode()
    // eslint-disable-next-line local-rules/no-unhandled-throwing-builtins -- c.req.url is always a valid URL
    ? new URL(c.req.url).origin
    : await getAppBaseUrlFromRequest(c)
  const httpRedirect = `${baseUrl.replace(/\/+$/, '')}/api/remote-mcps/oauth-callback`
  return options.electron
    ? [`${protocol}://mcp-oauth-callback`, httpRedirect]
    : [httpRedirect]
}

function renderMcpOAuthHandoffHtml(payload: McpOAuthCallbackPayload, desktopProtocol?: string): string {
  const params = new URLSearchParams()
  params.set('success', payload.success ? 'true' : 'false')
  if (payload.state) params.set('state', payload.state)
  if (payload.mcpId) params.set('mcpId', payload.mcpId)
  if (payload.error) params.set('error', payload.error)

  const message = payload.success
    ? 'Authentication successful! Returning to the app…'
    : `Authentication failed${payload.error ? `: ${payload.error}` : ''}. Returning to the app…`
  return renderDeepLinkHtml(params, message, desktopProtocol)
}

function renderDeepLinkHtml(params: URLSearchParams, message: string, desktopProtocol?: string): string {
  // Prefer the scheme recorded on the flow: a cloud deployment serving this
  // callback has no SUPERAGENT_PROTOCOL of its own (SUP-560).
  const protocol = resolveDesktopOAuthProtocol(desktopProtocol)
  const deepLink = `${protocol}://mcp-oauth-callback?${params.toString()}`

  return `
    <html><body><script>
      window.location.replace(${safeScriptJson(deepLink)});
    </script>
    <p>${escapeHtml(message)}</p>
    <p><a href="${escapeHtml(deepLink)}">Click here if you are not returned automatically.</a></p>
    </body></html>
  `
}

/**
 * Pick the right callback response. The Electron http-loopback path (loaded in
 * the external browser) hands back via the custom scheme; every other case (web,
 * or a callback fetched by the Electron main process) uses the
 * postMessage/BroadcastChannel/localStorage bridge. In auth mode a desktop
 * callback only gets here from the main process (see relayCallbackToDesktop).
 */
function mcpOAuthCallbackBody(
  payload: McpOAuthCallbackPayload,
  message: string,
  delivery: { electron?: boolean; redirectWasScheme?: boolean; desktopProtocol?: string },
): string {
  if (delivery.electron && delivery.redirectWasScheme === false && !isAuthMode()) {
    return renderMcpOAuthHandoffHtml(payload, delivery.desktopProtocol)
  }
  return renderMcpOAuthCallbackHtml(payload, message)
}

// Entry-path SSRF guard for the user-supplied MCP server URL. Delegates to the
// shared policy so it cannot drift from the OAuth-discovery checks, which must
// reject the same private/loopback hosts on every server-supplied metadata URL.
async function validateMcpServerUrl(url: string): Promise<URL> {
  return validateMcpDiscoveryUrl(url)
}

/** On the relayed deep link, and so on the app's own request, which must finish the flow and not be relayed again. */
const DESKTOP_RELAY_PARAM = 'desktop_relay'
const RELAYED_CALLBACK_PARAMS = ['code', 'state', 'iss', 'error']

/**
 * A desktop sign-in on a cloud workspace returns to the user's external
 * browser, which may have no session here. Pass the provider's answer to the
 * app, whose signed-in request finishes the flow.
 */
const relayCallbackToDesktop: MiddlewareHandler = async (c, next) => {
  const state = c.req.query('state')
  if (!isAuthMode() || !state || c.req.query(DESKTOP_RELAY_PARAM)) return next()
  let delivery: McpOAuthDelivery | null
  try {
    delivery = await readFlowDelivery(state)
  } catch (error) {
    // Which client is waiting is unknown, so no code is exchanged and the flow stays pending.
    console.error('[remote-mcps] Could not read how to deliver the OAuth callback:', error)
    return c.html(renderMcpOAuthCallbackHtml(
      { type: 'mcp-oauth-callback', state, success: false, error: 'Could not finish the sign-in. Try again' },
      'Could not finish the sign-in. Try again. You can close this window.',
    ))
  }
  if (!delivery?.electron || delivery.redirectWasScheme) return next()

  const params = new URLSearchParams({ [DESKTOP_RELAY_PARAM]: '1' })
  for (const name of RELAYED_CALLBACK_PARAMS) {
    const value = c.req.query(name)
    if (value !== undefined) params.set(name, value)
  }
  return c.html(renderDeepLinkHtml(params, 'Returning to the app…', delivery.desktopProtocol))
}

const remoteMcps = new Hono()

// Before Authenticated(): the relay needs no session, and finishes nothing.
remoteMcps.get('/oauth-callback', relayCallbackToDesktop)
remoteMcps.use('*', Authenticated())

// List remote MCP servers (scoped to user in auth mode)
remoteMcps.get('/', async (c) => {
  let query = db.select().from(remoteMcpServers).orderBy(remoteMcpServers.createdAt).$dynamic()

  if (isAuthMode()) {
    query = query.where(eq(remoteMcpServers.userId, getCurrentUserId(c)))
  }

  const servers = await query
  return c.json({
    servers: servers.map(sanitizeServer),
  })
})

// Register a new MCP server
remoteMcps.post('/', async (c) => {
  const body = await c.req.json<{
    name: string
    url: string
    authType?: 'none' | 'oauth' | 'bearer'
    accessToken?: string
  }>()

  if (!body.name?.trim() || !body.url?.trim()) {
    return c.json({ error: 'Name and URL are required' }, 400)
  }

  try {
    await validateMcpServerUrl(body.url.trim())
  } catch (e: any) {
    return c.json({ error: e.message }, 400)
  }

  const authType = body.authType || 'none'

  if (authType === 'oauth') {
    return c.json({ error: 'OAuth servers must be added via /initiate-oauth' }, 400)
  }

  // Verify connection and discover tools before saving
  let tools: McpToolInfo[] = []
  try {
    tools = await discoverTools(body.url.trim(), body.accessToken || null)
  } catch (error: any) {
    // 401 means either auth is needed or the supplied token was rejected. Read
    // from the status: the message can carry the server's own error text.
    if (error instanceof McpDiscoveryError && error.status === 401) {
      const discovery = await discoverOAuthMetadata(body.url.trim())
      if (body.accessToken) {
        if (discovery) {
          return c.json({
            error: 'The bearer token was rejected by this MCP server (401). This server supports OAuth — connect via OAuth instead.',
            needsOAuth: true,
            tokenRejected: true,
          }, 401)
        }
        return c.json({
          error: 'The bearer token was rejected by this MCP server (401). Verify it is valid and has access to this server.',
          tokenRejected: true,
        }, 401)
      }
      if (discovery) {
        return c.json({ error: 'This MCP server requires OAuth authentication', needsOAuth: true }, 400)
      }
      return c.json({ error: 'This MCP server requires authentication. Try adding a bearer token.', needsAuth: true }, 400)
    }
    return c.json({ error: `Failed to connect to MCP server: ${error.message}` }, 502)
  }

  const now = new Date()
  const id = crypto.randomUUID()

  await db.insert(remoteMcpServers).values({
    id,
    name: body.name.trim(),
    url: body.url.trim(),
    userId: getViewerUserId(c),
    authType,
    accessToken: body.accessToken || null,
    toolsJson: JSON.stringify(tools),
    toolsDiscoveredAt: now,
    status: 'active',
    createdAt: now,
    updatedAt: now,
  })

  const [server] = await db
    .select()
    .from(remoteMcpServers)
    .where(eq(remoteMcpServers.id, id))
    .limit(1)

  await logAuditEvent({ userId: getCurrentUserId(c), object: 'mcp', objectId: id, action: 'created', details: { name: body.name.trim(), url: body.url.trim() } })

  return c.json({
    server: sanitizeServer(server),
  }, 201)
})

// Initiate OAuth flow for an MCP server (existing or new)
/**
 * The redirect URIs this deployment will send for an OAuth flow, so the connect
 * UI can show a user exactly what to allowlist in a provider console. Built by
 * the same helper initiate-oauth uses, so the two cannot drift.
 */
remoteMcps.get('/oauth-redirect-uris', async (c) => {
  const electron = c.req.query('electron') === '1'
  const candidates = await buildRedirectCandidates(c, {
    electron,
    protocol: c.req.query('protocol') ?? undefined,
  })
  return c.json({
    candidates,
    // What a hand-registered client_id will actually be paired with.
    preferred: candidates.find((candidate) => /^https?:/i.test(candidate)) ?? candidates[0],
  })
})

remoteMcps.post('/initiate-oauth', async (c) => {
  const body = await c.req.json<{
    mcpId?: string
    name?: string
    url?: string
    electron?: boolean
    protocol?: string
    clientName?: string
    clientId?: string
    clientSecret?: string
  }>()

  const clientNameOverride =
    typeof body.clientName === 'string' && body.clientName.trim().length > 0
      ? body.clientName.trim()
      : undefined
  const clientIdOverride =
    typeof body.clientId === 'string' && body.clientId.trim().length > 0
      ? body.clientId.trim()
      : undefined
  const clientSecretOverride =
    typeof body.clientSecret === 'string' && body.clientSecret.trim().length > 0
      ? body.clientSecret.trim()
      : undefined

  const redirectCandidates = await buildRedirectCandidates(c, {
    electron: !!body.electron,
    protocol: typeof body.protocol === 'string' ? body.protocol : undefined,
  })

  if (body.mcpId) {
    // Existing server re-auth
    const userId = getCurrentUserId(c)
    const [server] = await db
      .select()
      .from(remoteMcpServers)
      .where(and(
        eq(remoteMcpServers.id, body.mcpId),
        isAuthMode() ? eq(remoteMcpServers.userId, userId) : undefined
      ))
      .limit(1)

    if (!server) {
      return c.json({ error: 'MCP server not found' }, 404)
    }

    let result
    try {
      result = await initiateOAuthFlow(body.mcpId, server.url, orderRedirectCandidates(server.url, redirectCandidates), !!body.electron, clientNameOverride, clientIdOverride, clientSecretOverride, getViewerUserId(c) ?? undefined)
    } catch (e) {
      if (e instanceof McpOAuthSetupError) return c.json({ error: e.message }, 500)
      throw e
    }

    if (!result) {
      const discoveryResult = await discoverOAuthMetadata(server.url)
      if (!discoveryResult) {
        return c.json({ error: 'This MCP server does not require OAuth authentication' }, 400)
      }
      return c.json({ error: 'Failed to initiate OAuth flow' }, 500)
    }

    return c.json({ redirectUrl: result.authorizationUrl, state: result.state })
  } else if (body.name && body.url) {
    try {
      await validateMcpServerUrl(body.url.trim())
    } catch (e: any) {
      return c.json({ error: e.message }, 400)
    }

    // New server: OAuth-first flow (no DB insert yet)
    let result
    try {
      result = await initiateNewServerOAuth(body.url.trim(), body.name.trim(), orderRedirectCandidates(body.url, redirectCandidates), !!body.electron, getViewerUserId(c) ?? undefined, clientNameOverride, clientIdOverride, clientSecretOverride)
    } catch (e) {
      if (e instanceof McpOAuthSetupError) return c.json({ error: e.message }, 500)
      throw e
    }

    if (!result) {
      const discoveryResult = await discoverOAuthMetadata(body.url.trim())
      if (!discoveryResult) {
        return c.json({ error: 'This MCP server does not require OAuth authentication' }, 400)
      }
      return c.json({ error: 'Failed to initiate OAuth flow' }, 500)
    }

    return c.json({ redirectUrl: result.authorizationUrl, state: result.state })
  } else {
    return c.json({ error: 'Either mcpId or name+url is required' }, 400)
  }
})

// OAuth callback handler (must be before /:id to avoid route shadowing)
remoteMcps.get('/oauth-callback', async (c) => {
  const code = c.req.query('code')
  const state = c.req.query('state')
  const error = c.req.query('error')
  const iss = c.req.query('iss')
  const userId = getViewerUserId(c) ?? undefined

  if (error) {
    const issuerValidation = await validateAndConsumeOAuthErrorResponse(state, iss, userId)
    if (!issuerValidation.valid) {
      return c.html(mcpOAuthCallbackBody(
        { type: 'mcp-oauth-callback', state, success: false, error: 'OAuth callback validation failed' },
        'OAuth callback validation failed. You can close this window.',
        issuerValidation,
      ))
    }

    return c.html(mcpOAuthCallbackBody(
      { type: 'mcp-oauth-callback', state, success: false, error },
      `OAuth error: ${error}. You can close this window.`,
      issuerValidation,
    ))
  }

  if (!code || !state) {
    return c.json({ error: 'Missing code or state parameter' }, 400)
  }

  const result = await completeOAuthFlow(state, code, iss, userId)
  const delivery = {
    electron: result.electron,
    redirectWasScheme: result.redirectWasScheme,
    desktopProtocol: result.desktopProtocol,
  }

  if (!result.success || !result.mcpId) {
    // A refused callback (an expired or already used sign-in) says why.
    return c.html(mcpOAuthCallbackBody(
      { type: 'mcp-oauth-callback', state, success: false, error: result.error ?? 'Token exchange failed' },
      result.error ? `OAuth failed: ${result.error}. You can close this window.` : 'OAuth failed. You can close this window.',
      delivery,
    ))
  }

  // Discover tools to verify the connection works
  let serverUrl: string | undefined
  let assignedAgentSlugs: string[] | null = null
  try {
    assignedAgentSlugs = await findAgentsAssignedRemoteMcp(result.mcpId)
  } catch (error) {
    console.warn('Failed to resolve agents assigned to OAuth MCP:', error)
  }
  try {
    const [server] = await db
      .select()
      .from(remoteMcpServers)
      .where(eq(remoteMcpServers.id, result.mcpId))
      .limit(1)

    if (server) {
      serverUrl = server.url
      const tools = await discoverTools(server.url, server.accessToken)
      await db
        .update(remoteMcpServers)
        .set({
          toolsJson: JSON.stringify(tools),
          toolsDiscoveredAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(remoteMcpServers.id, result.mcpId))
    }
    // This HTML callback has no renderer response channel for a refresh
    // warning. The sync remains best-effort and logs failures server-side.
    if (assignedAgentSlugs) await syncRemoteMcpAgents(assignedAgentSlugs)
  } catch (err: any) {
    const errorMsg = err.message || 'Tool discovery failed'
    if (!result.created) {
      // A reconnect keeps the connection, its last good tool list, its
      // assignments and its policies: the new tokens are saved, and only the
      // tool listing needs another try.
      return c.html(mcpOAuthCallbackBody(
        {
          type: 'mcp-oauth-callback',
          state,
          success: false,
          error: `Reconnected, but listing tools failed: ${errorMsg}. The connection was kept; refresh its tools to try again.`,
        },
        'Reconnected, but tool discovery failed. The connection was kept; refresh its tools to try again. You can close this window.',
        delivery,
      ))
    }
    // A connection this sign-in created is removed rather than left broken.
    await deleteServerAndRevoke(result.mcpId)
    if (assignedAgentSlugs) await syncRemoteMcpAgents(assignedAgentSlugs)
    return c.html(mcpOAuthCallbackBody(
      {
        type: 'mcp-oauth-callback',
        state,
        success: false,
        error: `Connected but failed to discover tools: ${errorMsg}`,
      },
      'OAuth succeeded but tool discovery failed. You can close this window.',
      delivery,
    ))
  }

  // OAuth and tool discovery both succeeded, so every proxy request parked
  // on this MCP can safely reload its token and retry.
  await resumeMcpReauthWaits(result.mcpId)

  trackServerEvent('mcp_oauth_succeeded', { url: serverUrl ? analyticsUrlOrigin(serverUrl) : undefined, mcpId: result.mcpId })
  return c.html(mcpOAuthCallbackBody(
    { type: 'mcp-oauth-callback', state, success: true, mcpId: result.mcpId },
    'OAuth successful! You can close this window.',
    delivery,
  ))
})

// Get a single MCP server
remoteMcps.get('/:id', Or(UsersMcpServer(), IsAdmin()), async (c) => {
  const id = c.req.param('id')
  const [server] = await db
    .select()
    .from(remoteMcpServers)
    .where(eq(remoteMcpServers.id, id))
    .limit(1)

  if (!server) {
    return c.json({ error: 'MCP server not found' }, 404)
  }

  return c.json({
    server: sanitizeServer(server),
  })
})

// List agent slugs that have this MCP server mapped
remoteMcps.get('/:id/agents', Or(UsersMcpServer(), IsAdmin()), async (c) => {
  try {
    const id = c.req.param('id')
    const mappings = await db
      .select({ agentSlug: agentRemoteMcps.agentSlug })
      .from(agentRemoteMcps)
      .where(eq(agentRemoteMcps.remoteMcpId, id))
    return c.json({ agentSlugs: mappings.map((m) => m.agentSlug) })
  } catch (error) {
    console.error('Failed to list agents for MCP server:', error)
    return c.json({ error: 'Failed to list agents' }, 500)
  }
})

// Update an MCP server
remoteMcps.patch('/:id', Or(UsersMcpServer(), IsAdmin()), async (c) => {
  const id = c.req.param('id')
  const body = await c.req.json<{
    name?: string
    url?: string
    authType?: 'none' | 'oauth' | 'bearer'
    accessToken?: string
    status?: 'active' | 'error' | 'auth_required'
  }>()

  const [existing] = await db
    .select()
    .from(remoteMcpServers)
    .where(eq(remoteMcpServers.id, id))
    .limit(1)

  if (!existing) {
    return c.json({ error: 'MCP server not found' }, 404)
  }

  if (body.url !== undefined) {
    try {
      await validateMcpServerUrl(body.url.trim())
    } catch (e: any) {
      return c.json({ error: e.message }, 400)
    }
  }

  const updates: Partial<typeof remoteMcpServers.$inferInsert> = { updatedAt: new Date() }
  if (body.name !== undefined) updates.name = body.name.trim()
  if (body.url !== undefined) updates.url = body.url.trim()
  if (body.authType !== undefined) updates.authType = body.authType
  if (body.accessToken !== undefined) updates.accessToken = body.accessToken
  const changesTarget = updates.url !== undefined && updates.url !== existing.url
  if (changesTarget && body.accessToken === undefined) updates.accessToken = null
  if (body.status !== undefined) updates.status = body.status

  const replacesGrant = existing.authType === 'oauth'
    && (changesTarget || (body.authType !== undefined && body.authType !== 'oauth') || body.accessToken !== undefined)
  if (replacesGrant) {
    await replaceOAuthGrant(id, updates, existing)
  } else {
    await db.update(remoteMcpServers).set(updates).where(eq(remoteMcpServers.id, id))
  }

  const [updated] = await db
    .select()
    .from(remoteMcpServers)
    .where(eq(remoteMcpServers.id, id))
    .limit(1)

  await logAuditEvent({ userId: getCurrentUserId(c), object: 'mcp', objectId: id, action: 'updated' })
  const liveRefresh = await syncAgentsAssignedRemoteMcp(id)

  return c.json({
    server: sanitizeServer(updated),
    liveRefresh,
  })
})

// Delete an MCP server
remoteMcps.delete('/:id', Or(UsersMcpServer(), IsAdmin()), async (c) => {
  const id = c.req.param('id')

  const [existing] = await db
    .select()
    .from(remoteMcpServers)
    .where(eq(remoteMcpServers.id, id))
    .limit(1)

  if (!existing) {
    return c.json({ error: 'MCP server not found' }, 404)
  }

  let assignedAgentSlugs: string[] | null = null
  try {
    assignedAgentSlugs = await findAgentsAssignedRemoteMcp(id)
  } catch (error) {
    console.warn(`Failed to resolve agents assigned MCP ${id} before delete:`, error)
  }
  const removedRules = await rulesAboutToBeRemoved({ kind: 'mcp', targetId: id })
  await deleteServerAndRevoke(id)
  for (const rule of removedRules) await auditRuleChange('deleted', rule, { by: 'system', reason: 'mcp_deleted' }, getCurrentUserId(c))
  const liveRefresh = assignedAgentSlugs
    ? await syncRemoteMcpAgents(assignedAgentSlugs)
    : false

  await logAuditEvent({ userId: getCurrentUserId(c), object: 'mcp', objectId: id, action: 'deleted', details: { name: existing.name } })

  return c.json({ success: true, liveRefresh })
})

// Discover tools from an MCP server
remoteMcps.post('/:id/discover-tools', Or(UsersMcpServer(), IsAdmin()), async (c) => {
  const id = c.req.param('id')

  const [server] = await db
    .select()
    .from(remoteMcpServers)
    .where(eq(remoteMcpServers.id, id))
    .limit(1)

  if (!server) {
    return c.json({ error: 'MCP server not found' }, 404)
  }

  try {
    const tools = await withMcpAccessToken(server, token => discoverTools(server.url, token), isUnauthorizedDiscovery)

    const now = new Date()
    await db
      .update(remoteMcpServers)
      .set({
        toolsJson: JSON.stringify(tools),
        toolsDiscoveredAt: now,
        status: 'active',
        errorMessage: null,
        updatedAt: now,
      })
      .where(eq(remoteMcpServers.id, id))

    const liveRefresh = await syncAgentsAssignedRemoteMcp(id)
    await resumeMcpReauthWaits(id)
    return c.json({ tools, liveRefresh })
  } catch (error: any) {
    const errorMessage = error.message || 'Tool discovery failed'
    await db
      .update(remoteMcpServers)
      .set({
        status: 'error',
        errorMessage,
        updatedAt: new Date(),
      })
      .where(eq(remoteMcpServers.id, id))

    const liveRefresh = await syncAgentsAssignedRemoteMcp(id)
    return c.json({ error: errorMessage, liveRefresh }, 502)
  }
})

// Test connection to an MCP server
remoteMcps.post('/:id/test-connection', Or(UsersMcpServer(), IsAdmin()), async (c) => {
  const id = c.req.param('id')

  const [server] = await db
    .select()
    .from(remoteMcpServers)
    .where(eq(remoteMcpServers.id, id))
    .limit(1)

  if (!server) {
    return c.json({ error: 'MCP server not found' }, 404)
  }

  try {
    await validateMcpServerUrl(server.url)

    try {
      await withMcpAccessToken(server, token => discoverTools(server.url, token), isUnauthorizedDiscovery)
    } catch (error) {
      if (!(error instanceof McpDiscoveryError) || error.status !== 401) throw error
      await db
        .update(remoteMcpServers)
        .set({ status: 'auth_required', errorMessage: 'Authentication required', updatedAt: new Date() })
        .where(eq(remoteMcpServers.id, id))
      const liveRefresh = await syncAgentsAssignedRemoteMcp(id)
      return c.json({
        success: false,
        error: 'Authentication required',
        needsAuth: true,
        liveRefresh,
      })
    }

    await db
      .update(remoteMcpServers)
      .set({ status: 'active', errorMessage: null, updatedAt: new Date() })
      .where(eq(remoteMcpServers.id, id))

    const liveRefresh = await syncAgentsAssignedRemoteMcp(id)
    await resumeMcpReauthWaits(id)
    return c.json({ success: true, liveRefresh })
  } catch (error: any) {
    const errorMessage = error.message || 'Connection test failed'
    await db
      .update(remoteMcpServers)
      .set({ status: 'error', errorMessage, updatedAt: new Date() })
      .where(eq(remoteMcpServers.id, id))
    const liveRefresh = await syncAgentsAssignedRemoteMcp(id)
    return c.json({ success: false, error: errorMessage, liveRefresh })
  }
})

export default remoteMcps
