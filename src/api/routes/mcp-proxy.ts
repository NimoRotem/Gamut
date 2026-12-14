import { Hono } from 'hono'
import { routePath } from 'hono/route'
import crypto from 'crypto'
import { validateProxyToken } from '@shared/lib/proxy/token-store'
import { canonicalizeTargetPath, rawRouteTail } from '@shared/lib/proxy/target-path'
import { withUserReason } from '@shared/lib/proxy/user-reason'
import { db } from '@shared/lib/db'
import { mcpAuditLog, type McpAuditLogEntry } from '@shared/lib/db/schema'
import { mcpSafeFetch } from '@shared/lib/mcp/mcp-safe-fetch'
import { background } from '@shared/lib/background'
import { parseMcpResponse } from '@shared/lib/mcp/discover-tools'
import { classicMcpTools } from '@shared/lib/mcp/connection-schema'
import { resolveMcpConnection } from '@shared/lib/mcp/connections'
import type { McpAuthorization, McpRecoveryResult } from '@shared/lib/mcp/connection-types'
import { extractWWWAuthenticateParams } from '@modelcontextprotocol/client'
import { agents, type AgentOperations } from '@shared/lib/agent-actor'

// MCP 2026-07-28 clients (Claude Code CLI 2.1.274+ by default) open every
// connection with a `server/discover` era probe before `initialize`. It carries
// no data and a server that predates the era answers it with a JSON-RPC
// "method not found", after which the client falls back to the classic
// handshake. Treat it as protocol chatter: without this every remote MCP
// server raised an "Allow POST request?" review card per session.
const MCP_ERA_PROBE_METHOD = 'server/discover'

// The agent session behind an MCP call, sent by the container so a card the
// call raises (re-auth, review) shows in that session only. It places the card
// and nothing else, and is never forwarded to the upstream server.
export const CALLER_SESSION_HEADER = 'x-superagent-session-id'

class McpSessionInitializationError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
    this.name = 'McpSessionInitializationError'
  }
}

// The SDK must receive a session id from the local initialize stub so it keeps
// sending one after re-authentication. That stable client-facing id is bound
// to the real upstream id lazily, once fresh credentials are available. The
// sessions are the agent's (`actor.mcpSessions`).

/**
 * The upstream session a proxy-opened session speaks for now, initializing one
 * if it has none. The binding is read here, at the point of use, never from
 * the request's start: another request may have reconnected and bound a new
 * upstream session while this one waited for authorization. One
 * initialization at a time per session: a request that waited behind another
 * reads what that one bound. `handshake` says the binding was not there on
 * arrival, so the caller's credentials predate the wait.
 */
async function upstreamSessionFor(options: {
  actor: AgentOperations
  mcpId: string
  sessionId: string
  protocolVersion: string
  targetUrl: string
  accessToken: string | null
  headers: Headers
  signal?: AbortSignal
}): Promise<{ upstreamSessionId: string | null; handshake: boolean }> {
  const { actor, mcpId, sessionId, targetUrl, accessToken } = options
  const current = await actor.mcpSessions.get(mcpId, sessionId)
  if (current && current.upstreamSessionId !== undefined) return { upstreamSessionId: current.upstreamSessionId, handshake: false }

  const lockKey = `mcp-session-init:${sessionId}`
  const lock = await actor.locks.acquire(lockKey)
  try {
    // Gone since the request read it (expired): initialize for this request alone.
    const session = await actor.mcpSessions.get(mcpId, sessionId)
    if (session && session.upstreamSessionId !== undefined) return { upstreamSessionId: session.upstreamSessionId, handshake: true }

    const headers = new Headers(options.headers)
    headers.delete('Mcp-Session-Id')
    headers.set('Content-Type', 'application/json')
    headers.set('Accept', 'application/json, text/event-stream')
    if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`)

    const initializeResponse = await mcpSafeFetch(targetUrl, {
      signal: options.signal,
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: `superagent-reauth-${crypto.randomUUID()}`,
        method: 'initialize',
        params: {
          protocolVersion: session?.protocolVersion ?? options.protocolVersion,
          capabilities: {},
          clientInfo: { name: 'SuperAgent MCP proxy', version: '1.0.0' },
        },
      }),
    })

    if (!initializeResponse.ok) {
      await initializeResponse.body?.cancel().catch(() => undefined)
      throw new McpSessionInitializationError(
        `MCP session re-initialization failed with status ${initializeResponse.status}`,
        initializeResponse.status,
      )
    }

    const upstreamSessionId = initializeResponse.headers.get('Mcp-Session-Id')
    try {
      await parseMcpResponse(initializeResponse)
    } catch (error) {
      throw new McpSessionInitializationError(
        `MCP session re-initialization returned an invalid response: ${error}`,
      )
    }

    const initializedHeaders = new Headers(headers)
    if (upstreamSessionId) {
      initializedHeaders.set('Mcp-Session-Id', upstreamSessionId)
    }
    const initializedResponse = await mcpSafeFetch(targetUrl, {
      signal: options.signal,
      method: 'POST',
      headers: initializedHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      }),
    })
    if (!initializedResponse.ok) {
      await initializedResponse.body?.cancel().catch(() => undefined)
      throw new McpSessionInitializationError(
        `MCP initialized notification failed with status ${initializedResponse.status}`,
        initializedResponse.status,
      )
    }
    await initializedResponse.body?.cancel().catch(() => undefined)
    await actor.mcpSessions.bind(sessionId, upstreamSessionId)
    return { upstreamSessionId, handshake: true }
  } finally {
    await actor.locks.release(lockKey, lock)
  }
}

/** What made a call, for its log entry (`mcp_audit_log.called_from`). */
export type McpCalledFrom = NonNullable<McpAuditLogEntry['calledFrom']>

interface McpAuditInput {
  agentSlug: string
  remoteMcpId: string
  remoteMcpName: string
  method: string
  requestPath: string
  statusCode?: number
  errorMessage?: string
  durationMs?: number
  policyDecision?: string
  matchedTool?: string
  ruleVersionId?: string
  ruleOutcomes?: string
  decidedByUserId?: string
}

async function writeMcpAuditEntry(entry: McpAuditInput & { calledFrom?: McpCalledFrom }): Promise<void> {
  try {
    await db.insert(mcpAuditLog).values({
      id: crypto.randomUUID(),
      ...entry,
      statusCode: entry.statusCode ?? null,
      errorMessage: entry.errorMessage ?? null,
      durationMs: entry.durationMs ?? null,
      policyDecision: entry.policyDecision ?? null,
      matchedTool: entry.matchedTool ?? null,
      ruleVersionId: entry.ruleVersionId ?? null,
      ruleOutcomes: entry.ruleOutcomes ?? null,
      decidedByUserId: entry.decidedByUserId ?? null,
      calledFrom: entry.calledFrom ?? null,
      createdAt: new Date(),
    })
  } catch (error) {
    console.error('[mcp-proxy] Failed to write audit log:', error)
  }
}

// GET listen must be SSE or 405; 200+HTML (Attio) makes Claude Agent SDK reconnect forever.
function isSseContentType(contentType: string | null): boolean {
  return (contentType ?? '').toLowerCase().includes('text/event-stream')
}

function shouldRewriteNonSseGet(method: string, response: Response): boolean {
  return method === 'GET' && response.status === 200 && !isSseContentType(response.headers.get('content-type'))
}

/** Whether the headers describe the body the way the proxy reads it: uncompressed UTF-8. */
function isPlainUtf8Body(headers: Headers): boolean {
  const codings = (headers.get('content-encoding') ?? '').split(',').map((coding) => coding.trim().toLowerCase())
  const charsets = (headers.get('content-type') ?? '').matchAll(/charset\s*=\s*"?([^\s;",]*)/gi)
  return codings.every((coding) => coding === '' || coding === 'identity')
    && [...charsets].every(([, charset]) => /^utf-?8$/i.test(charset))
}

interface JsonRpcMessage {
  id?: unknown
  method?: string
  params?: { name?: string; protocolVersion?: unknown; arguments?: unknown } | null
}

/** One JSON-RPC message whose method, and tool for a tools/call, can be read. */
function isJsonRpcMessage(value: unknown): value is JsonRpcMessage {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const { method, params } = value as { method?: unknown; params?: { name?: unknown } | null }
  if (method !== undefined && typeof method !== 'string') return false
  return method !== 'tools/call' || params?.name === undefined || typeof params.name === 'string'
}

// `calledFrom` is set by the plain HTTP tool routes (mcp-tools.ts), which send
// their calls through this route in process. A request cannot set it.
const mcpProxy = new Hono<{ Bindings: { calledFrom?: McpCalledFrom } }>()

// Catch-all route: /api/mcp-proxy/:agentSlug/:mcpId and optional trailing path
/**
 * How each way of failing a parked re-auth is reported to the agent. Split out
 * of the response builder because three parallel ternaries over the same four
 * cases is a place for them to drift apart.
 *
 * `dismissed` is deliberately a 403, not the 408 the timeout returns: a person
 * decided this, and a timeout reads to an agent as an invitation to retry.
 */
const MCP_REAUTH_FAILURES = {
  timeout: {
    statusCode: 408,
    error: 'mcp_reauth_timeout',
    message: 'The request timed out while waiting for the MCP server to be reconnected.',
  },
  dismissed: {
    statusCode: 403,
    error: 'mcp_reauth_dismissed',
    message: 'A user dismissed the reconnection request, so this call was not made. '
      + 'Do not retry it until the MCP server is reconnected.',
  },
  missing: {
    statusCode: 404,
    error: 'mcp_reauth_failed',
    message: 'The MCP server disappeared while re-authenticating.',
  },
  inactive: {
    statusCode: 502,
    error: 'mcp_reauth_failed',
    message: 'The MCP server did not become active after re-authentication.',
  },
} as const

mcpProxy.all('/:agentSlug/:mcpId/:rest{.*}?', async (c) => {
  const agentSlug = c.req.param('agentSlug')
  const mcpId = c.req.param('mcpId')
  const rest = c.req.param('rest') || ''
  const startTime = Date.now()

  // 1. Validate proxy token
  const authHeader = c.req.header('Authorization')
  if (!authHeader?.startsWith('Bearer ')) {
    return c.json({ error: 'Missing or invalid Authorization header' }, 401)
  }

  const synthToken = authHeader.slice(7)
  const validatedAgent = await validateProxyToken(synthToken)
  if (!validatedAgent) {
    return c.json({ error: 'Invalid proxy token' }, 401)
  }

  if (validatedAgent !== agentSlug) {
    return c.json({ error: 'Token does not match agent' }, 403)
  }

  const resolved = await resolveMcpConnection(agentSlug, mcpId)
  if (!resolved.ok) {
    return resolved.reason === 'unavailable'
      ? c.json({ error: 'MCP connection unavailable' }, 403)
      : c.json({ error: 'MCP server not found or not assigned to this agent' }, 404)
  }
  const mcp = resolved.connection

  const method = c.req.method
  const clientMcpSessionId = c.req.header('Mcp-Session-Id')
  const callerSessionId = c.req.header(CALLER_SESSION_HEADER) || undefined
  // Only the agent's MCP client names its session on this route.
  const calledFrom = c.env?.calledFrom ?? (callerSessionId ? 'tool' : undefined)
  const logMcpAuditEntry = (entry: McpAuditInput) => writeMcpAuditEntry({ ...entry, calledFrom })
  // The proxy's own sessions with this MCP are the agent's.
  const actor = await agents.require(agentSlug)

  const refuseRequest = async (error: string, message: string) => {
    await logMcpAuditEntry({
      agentSlug, remoteMcpId: mcp.descriptor.id, remoteMcpName: mcp.descriptor.name,
      method, requestPath: rest || '/', statusCode: 400, errorMessage: message,
      durationMs: Date.now() - startTime,
    })
    return c.json({ error, message }, 400)
  }

  // 2.4 The forwarded URL stays under the MCP's own: the path is checked and
  // forwarded in the API proxy's canonical form, which has no dot segments.
  const target = canonicalizeTargetPath(rawRouteTail(c.req.url, routePath(c), 'mcpId'), mcpId)
  if (!target.ok) {
    return refuseRequest('invalid_target_path',
      `Invalid target path: ${target.error}. Send requests to the MCP server's proxy URL as it was given.`)
  }

  // 2.5 Parse JSON-RPC body early for policy enforcement and audit logging.
  // Policy is decided on the one message read here, so a body that holds
  // several, or that the upstream server would decode differently, is refused.
  let bodyBuffer: ArrayBuffer | undefined
  // What the audit log and review card show: the HTTP path until the body names a method.
  let mcpMethodInfo = rest || '/'
  // The body's JSON-RPC method: the only thing that makes a POST a protocol request.
  let rpcMethod = ''
  let toolName: string | null = null
  let toolArgs: unknown
  let jsonRpcId: string | number | null = null
  let requestedProtocolVersion = '2025-03-26'
  if (method !== 'GET' && method !== 'HEAD') {
    bodyBuffer = await c.req.arrayBuffer()
    if (bodyBuffer.byteLength > 0 && !isPlainUtf8Body(c.req.raw.headers)) {
      return refuseRequest('invalid_message',
        'The MCP proxy reads request bodies as uncompressed UTF-8 JSON, so this request was not forwarded. '
        + 'Send one JSON-RPC message per request, without a Content-Encoding and in UTF-8.')
    }
    let jsonRpc: unknown
    try {
      jsonRpc = JSON.parse(new TextDecoder().decode(bodyBuffer))
    } catch {
      // Not JSON: refused below, unless the body is empty (DELETE).
    }
    if (Array.isArray(jsonRpc)) {
      return refuseRequest('batch_not_supported',
        'The MCP proxy accepts one JSON-RPC message per request, so this batch was not forwarded. '
        + 'Send the calls one at a time, each in its own request.')
    }
    if (isJsonRpcMessage(jsonRpc)) {
      if (
        typeof jsonRpc.id === 'string' ||
        typeof jsonRpc.id === 'number' ||
        jsonRpc.id === null
      ) {
        jsonRpcId = jsonRpc.id
      }
      if (typeof jsonRpc.params?.protocolVersion === 'string') {
        requestedProtocolVersion = jsonRpc.params.protocolVersion
      }
      if (jsonRpc.method) {
        rpcMethod = jsonRpc.method
        mcpMethodInfo = rpcMethod
        if (rpcMethod === 'tools/call' && jsonRpc.params?.name) {
          toolName = jsonRpc.params.name
          toolArgs = jsonRpc.params.arguments
          mcpMethodInfo = `tools/call: ${toolName}`
        }
      }
    } else if (bodyBuffer.byteLength > 0) {
      return refuseRequest('invalid_message',
        'The request body is not a JSON-RPC message in standard UTF-8 JSON, so it was not forwarded. '
        + 'Send one JSON-RPC message per request.')
    }
  }

  const reauthFailureResponse = async (
    result: Exclude<McpRecoveryResult, { ok: true }>,
  ) => {
    if (result.reason === 'reconnect_required') {
      await logMcpAuditEntry({ agentSlug, remoteMcpId: mcpId, remoteMcpName: mcp.descriptor.name,
        method, requestPath: mcpMethodInfo, statusCode: 409, errorMessage: result.message,
        durationMs: Date.now() - startTime, matchedTool: toolName ?? undefined })
      return c.json({ error: result.error, message: result.message, ...result.context }, 409)
    }
    if (result.reason === 'replaced') {
      const message = `This MCP connection was replaced. Use the tools for MCP ID ${result.replacementMcpId} instead of ${mcpId}.`
      await logMcpAuditEntry({
        agentSlug, remoteMcpId: mcpId, remoteMcpName: mcp.descriptor.name,
        method, requestPath: mcpMethodInfo, statusCode: 409, errorMessage: message,
        durationMs: Date.now() - startTime, matchedTool: toolName ?? undefined,
      })
      return c.json({ error: 'mcp_replaced', message, replacementMcpId: result.replacementMcpId }, 409)
    }
    const failure = MCP_REAUTH_FAILURES[result.reason]
    const { statusCode, error } = failure
    const message = withUserReason(failure.message, result.dismissReason)

    await logMcpAuditEntry({
      agentSlug,
      remoteMcpId: mcpId,
      remoteMcpName: mcp.descriptor.name,
      method,
      requestPath: mcpMethodInfo,
      statusCode,
      errorMessage: message,
      durationMs: Date.now() - startTime,
      matchedTool: toolName ?? undefined,
    })

    return c.json({ error, message, mcpStatus: 'auth_required' }, statusCode)
  }

  // Let the SDK complete its eager MCP handshake without contacting an
  // upstream server whose credentials are known to be invalid. We advertise
  // cached tool definitions, then park only the eventual tools/call. This
  // preserves a seamless reconnect/resume flow without freezing session init
  // or unrelated chat turns.
  const authRequiredProtocolResponse = async (): Promise<Response | null> => {
    if ((method === 'GET' || method === 'HEAD') && !rest) {
      return new Response(null, { status: 405, headers: { Allow: 'POST' } })
    }
    if (rpcMethod.startsWith('notifications/')) {
      return new Response(null, { status: 202 })
    }
    if (rpcMethod === 'initialize') {
      const syntheticSessionId = await actor.mcpSessions.open(mcpId, requestedProtocolVersion)
      const response = c.json({
        jsonrpc: '2.0',
        id: jsonRpcId,
        result: {
          protocolVersion: requestedProtocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: mcp.descriptor.name, version: '1.0.0' },
        },
      })
      response.headers.set('Mcp-Session-Id', syntheticSessionId)
      return response
    }
    if (rpcMethod === 'tools/list') {
      return c.json({
        jsonrpc: '2.0',
        id: jsonRpcId,
        // The era probe below is refused, so only classic clients list tools here.
        result: { tools: classicMcpTools(mcp.descriptor.tools) },
      })
    }
    if (rpcMethod === 'ping') {
      return c.json({ jsonrpc: '2.0', id: jsonRpcId, result: {} })
    }
    if (rpcMethod === MCP_ERA_PROBE_METHOD) {
      // A pre-2026-07-28 server answers the era probe with "method not
      // found"; the client then negotiates through `initialize` as before.
      return c.json({
        jsonrpc: '2.0',
        id: jsonRpcId,
        error: { code: -32601, message: `Method not found: ${MCP_ERA_PROBE_METHOD}` },
      })
    }
    return null
  }

  // A previously failed request may already have marked this server. Complete
  // eager protocol discovery locally without entering the authorization path.
  // Non-protocol calls are parked only after their policy gate below.
  if (mcp.descriptor.status === 'auth_required') {
    const protocolResponse = await authRequiredProtocolResponse()
    if (protocolResponse) return protocolResponse
  }

  // 2.6 Policy enforcement
  // Skip review for MCP protocol-level methods (handshake, discovery, pings).
  // Only tool invocations (tools/call) need policy checks.
  const MCP_PROTOCOL_METHODS = new Set([
    'initialize',
    MCP_ERA_PROBE_METHOD,
    'ping',
    'tools/list',
    'prompts/list',
    'resources/list',
    'resources/templates/list',
    'logging/setLevel',
    'completion/complete',
    'roots/list',
    // MCP 2026-07-28 notification stream; replaces the auto-allowed GET SSE stream.
    'subscriptions/listen',
  ])
  // GET/HEAD requests are SSE transport setup — always protocol-level.
  // All `notifications/*` are fire-and-forget protocol chatter with no data transfer.
  const isProtocolMethod =
    method === 'GET' ||
    method === 'HEAD' ||
    MCP_PROTOCOL_METHODS.has(rpcMethod) ||
    rpcMethod.startsWith('notifications/')

  const access = await mcp.authorizeInvocation({
    method, requestPath: mcpMethodInfo, toolName, args: toolArgs, isProtocolMethod, signal: c.req.raw.signal, callerSessionId,
  })
  if (!access.ok) {
    const failures = {
      blocked: { status: 403, policyDecision: 'block', body: {
        error: 'blocked_by_policy', message: 'This request was blocked by your MCP access policy.',
        tool: toolName, settingsHint: `You can change this on the agent's Connections page: open ${mcp.descriptor.name} and edit its Permissions.`,
      } },
      denied: { status: 403, policyDecision: 'denied_by_user', body: { error: 'denied_by_user', message: withUserReason('Request denied by user.', access.denyReason), rules: access.rules ?? [] } },
      review_timeout: { status: 408, policyDecision: 'review_timeout', body: { error: 'review_timeout', message: 'Request required user approval but timed out.', rules: access.rules ?? [] } },
      rules_unavailable: { status: 503, policyDecision: 'rules_unavailable', body: { error: 'rules_unavailable', message: 'Proxy rules could not be checked. Try again shortly.' } },
      missing: { status: 404, policyDecision: undefined, errorMessage: 'MCP server not found or not assigned to agent', body: { error: 'MCP server not found or not assigned to this agent' } },
    } as const
    const failure = failures[access.reason]
    await logMcpAuditEntry({ agentSlug, remoteMcpId: mcp.descriptor.id, remoteMcpName: mcp.descriptor.name,
      method, requestPath: mcpMethodInfo, policyDecision: failure.policyDecision, matchedTool: toolName ?? undefined,
      errorMessage: 'errorMessage' in failure ? failure.errorMessage : undefined,
      ruleVersionId: access.ruleVersionId, ruleOutcomes: access.ruleOutcomes, decidedByUserId: access.decidedByUserId })
    return c.json(failure.body, failure.status)
  }
  const resolvedPolicyDecision = access.policyDecision
  const ruleAudit = { ruleVersionId: access.ruleVersionId, ruleOutcomes: access.ruleOutcomes, decidedByUserId: access.decidedByUserId }

  // Re-authentication cannot make a policy-blocked tool call permissible.
  // Wait only after policy enforcement so blocked calls remain immediate 403s
  // and cannot raise reconnect prompts.
  if (mcp.descriptor.status === 'auth_required') {
    const reauthResult = await mcp.recoverAuthorization(c.req.raw.signal, callerSessionId)
    if (!reauthResult.ok) return reauthFailureResponse(reauthResult)
  }

  // No reconnect card: the stored refresh token may still work, so only this call fails.
  const refreshUnavailableResponse = async () => {
    const message = 'The MCP server\'s sign-in could not be refreshed because its token endpoint did not answer. Try the call again.'
    await logMcpAuditEntry({ agentSlug, remoteMcpId: mcpId, remoteMcpName: mcp.descriptor.name,
      method, requestPath: mcpMethodInfo, statusCode: 503, errorMessage: message,
      durationMs: Date.now() - startTime, matchedTool: toolName ?? undefined })
    return c.json({ error: 'mcp_token_refresh_unavailable', message }, 503)
  }

  // Resolve credentials through the source, preserving cached protocol replies
  // and one bounded recovery when refresh discovers that reconnect is needed.
  const prepareAuthorization = async (): Promise<Extract<McpAuthorization, { ok: true }> | Response> => {
    const authorization = await mcp.authorization()
    if (authorization.ok) return authorization
    const protocolResponse = await authRequiredProtocolResponse()
    if (protocolResponse) return protocolResponse
    if ('reason' in authorization) return refreshUnavailableResponse()
    const recovered = await mcp.recoverAuthorization(c.req.raw.signal, callerSessionId)
    if (!recovered.ok) return reauthFailureResponse(recovered)
    const refreshed = await mcp.authorization()
    return refreshed.ok ? refreshed : reauthFailureResponse({ ok: false, reason: 'inactive' })
  }

  const targetPath = target.encodedPath ? `/${target.encodedPath}` : ''
  // eslint-disable-next-line local-rules/no-unhandled-throwing-builtins -- c.req.url is always a valid URL
  const queryString = new URL(c.req.url).search

  // 5. Forward request
  const forwardHeaders = new Headers()
  const skipHeaders = new Set([
    'host',
    'authorization',
    'connection',
    'content-length',
    'transfer-encoding',
    'accept-encoding',
    CALLER_SESSION_HEADER,
  ])

  c.req.raw.headers.forEach((value, key) => {
    if (!skipHeaders.has(key.toLowerCase())) {
      forwardHeaders.set(key, value)
    }
  })

  // A session the proxy opened while the server needed re-authentication. What
  // it is bound to upstream is read where it is used (`upstreamSessionFor`).
  const syntheticSession = clientMcpSessionId ? await actor.mcpSessions.get(mcpId, clientMcpSessionId) : null
  // The upstream session this request's last forward went out on.
  let forwardedOn: string | null = null
  // Whether an earlier request opened that session, so it may be gone by now.
  let reusedSession = false
  // The token the last forwarded request carried, so a 401 says which one the upstream rejected.
  let sentToken: string | null = null
  // The last forward's 401 came from re-initializing the session, before the request itself was sent.
  let handshakeRejected = false

  // Only failures while talking to the upstream affect its health. Parent
  // authorization, local lifecycle changes and cancelled callers do not.
  const requestUpstream = async <T>(request: () => Promise<T>): Promise<T> => {
    try { return await request() }
    catch (error) {
      const cancelled = c.req.raw.signal.aborted || (error instanceof Error && error.name === 'AbortError')
      const rejected = error instanceof McpSessionInitializationError && error.status !== undefined && error.status < 500
      if (!cancelled && !rejected) await mcp.reportHealth(false).catch(() => {})
      throw error
    }
  }

  const forwardRequest = async (authorization: Extract<McpAuthorization, { ok: true }>) => {
    let accessToken = authorization.accessToken
    const targetUrl = `${mcp.descriptor.url.replace(/\/$/, '')}${targetPath}${queryString}`

    const headers = new Headers(forwardHeaders)
    if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`)
    sentToken = accessToken
    handshakeRejected = false
    if (syntheticSession && clientMcpSessionId) {
      let session: Awaited<ReturnType<typeof upstreamSessionFor>>
      try {
        session = await requestUpstream(() => upstreamSessionFor({
          actor,
          mcpId,
          sessionId: clientMcpSessionId,
          protocolVersion: syntheticSession.protocolVersion,
          targetUrl,
          accessToken,
          headers,
          signal: c.req.raw.signal,
        }))
      } catch (error) {
        if (!(error instanceof McpSessionInitializationError) || error.status !== 401) throw error
        // Recovered like a 401 to the request itself: nothing was bound, and the queued call was not sent.
        handshakeRejected = true
        forwardedOn = null
        return new Response(null, { status: 401 })
      }
      const { upstreamSessionId, handshake } = session
      forwardedOn = upstreamSessionId
      reusedSession = upstreamSessionId !== null && !handshake
      headers.delete('Mcp-Session-Id')
      if (upstreamSessionId) headers.set('Mcp-Session-Id', upstreamSessionId)
      // A real handshake yielded to the network: revalidate before sending the
      // queued tool call. Established/stateless requests authorize only once.
      if (handshake) {
        const refreshed = await mcp.authorization()
        if (!refreshed.ok) throw new Error('MCP authorization unavailable after handshake')
        accessToken = refreshed.accessToken
        headers.delete('Authorization')
        if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`)
      }
    }
    sentToken = accessToken
    const init: RequestInit = { method, headers, signal: c.req.raw.signal }
    if (bodyBuffer) init.body = bodyBuffer
    c.req.raw.signal.throwIfAborted()
    return requestUpstream(() => mcpSafeFetch(targetUrl, init))
  }

  /** Holds the call while the user reconnects, then sends it once more: the retried response, or the answer to give instead. */
  const reconnectAndForward = async (reason: string): Promise<{ answer: Response } | { retried: Response }> => {
    await mcp.markAuthRequired(reason)
    // Only the binding this request used: another request may have bound a newer one since.
    if (syntheticSession && clientMcpSessionId) await actor.mcpSessions.unbind(clientMcpSessionId, forwardedOn)
    const protocolResponse = await authRequiredProtocolResponse()
    if (protocolResponse) return { answer: protocolResponse }
    const reauthResult = await mcp.recoverAuthorization(c.req.raw.signal, callerSessionId)
    if (!reauthResult.ok) return { answer: await reauthFailureResponse(reauthResult) }
    const refreshed = await mcp.authorization()
    if (!refreshed.ok) return { answer: await reauthFailureResponse({ ok: false, reason: 'inactive' }) }
    return { retried: await forwardRequest(refreshed) }
  }

  try {
    const authorization = await prepareAuthorization()
    if (authorization instanceof Response) return authorization
    let response = await forwardRequest(authorization)

    // The upstream no longer knows a session the proxy holds (it restarted, or
    // the session expired): 404 by the spec, 400 from servers that follow the
    // SDK's example. It refused the request before running anything, so open a
    // new session and send it once more.
    if (reusedSession && clientMcpSessionId && (response.status === 404 || response.status === 400)) {
      await response.body?.cancel().catch(() => undefined)
      await actor.mcpSessions.unbind(clientMcpSessionId, forwardedOn)
      response = await forwardRequest(authorization)
    }

    // An access token can stop working before its stored expiry, or have none
    // stored. When a refresh token can replace it, refresh and retry once
    // before asking the user to reconnect.
    if (response.status === 401) {
      const refreshed = await mcp.refreshAfterUnauthorized(sentToken)
      if (refreshed.ok || refreshed.reason !== 'reconnect') {
        await response.body?.cancel().catch(() => undefined)
        // The upstream session was opened with the rejected token.
        if (syntheticSession && clientMcpSessionId) await actor.mcpSessions.unbind(clientMcpSessionId, forwardedOn)
      }
      if (refreshed.ok) response = await forwardRequest(refreshed)
      else if (refreshed.reason === 'refresh_unavailable') return refreshUnavailableResponse()
      else if (refreshed.reason === 'superseded') {
        // Deleted, or its credentials replaced, while refreshing: the next call reads the current connection.
        const message = 'The MCP server was removed or its credentials changed while this call was being retried. Try the call again.'
        await logMcpAuditEntry({ agentSlug, remoteMcpId: mcpId, remoteMcpName: mcp.descriptor.name,
          method, requestPath: mcpMethodInfo, statusCode: 409, errorMessage: message,
          durationMs: Date.now() - startTime, matchedTool: toolName ?? undefined })
        return c.json({ error: 'mcp_credentials_changed', message }, 409)
      }
    }

    // A live server can discover token revocation only when it handles the
    // request. Hold the original call, reconnect, then retry it exactly once.
    if (response.status === 401) {
      try {
        await response.body?.cancel()
      } catch (err) {
        console.warn('[mcp-proxy] Failed to cancel unauthorized response body:', err)
      }
      const reconnected = await reconnectAndForward('Remote server returned 401')
      if ('answer' in reconnected) return reconnected.answer
      response = reconnected.retried
    }

    // Step-up (MCP authorization, 403 insufficient_scope): the token is valid
    // but lacks a scope this call needs. Reconnect asking for the union of what
    // was requested before and what the server challenged, then retry once. A
    // challenge that adds no new scope is passed through, so this cannot loop.
    if (response.status === 403) {
      const challenge = extractWWWAuthenticateParams(response)
      if (challenge.error === 'insufficient_scope' && challenge.scope && await mcp.requireScope(challenge.scope)) {
        await response.body?.cancel().catch(() => undefined)
        const reconnected = await reconnectAndForward(`Remote server requires additional permissions (${challenge.scope})`)
        if ('answer' in reconnected) return reconnected.answer
        response = reconnected.retried
      }
    }
    if (handshakeRejected) throw new McpSessionInitializationError('MCP session re-initialization failed with status 401', 401)

    if (method === 'POST' && !c.req.raw.signal.aborted) await mcp.reportHealth(response.status < 500).catch(() => {})
    const durationMs = Date.now() - startTime

    if (shouldRewriteNonSseGet(method, response)) {
      const upstreamType = response.headers.get('content-type') ?? 'missing'
      try {
        await response.body?.cancel()
      } catch (err) {
        console.warn('[mcp-proxy] Failed to cancel non-SSE GET body:', err)
      }
      await logMcpAuditEntry({
        agentSlug,
        remoteMcpId: mcp.descriptor.id,
        remoteMcpName: mcp.descriptor.name,
        method,
        requestPath: mcpMethodInfo,
        statusCode: 405,
        errorMessage: `rewrote non-SSE GET 200 (${upstreamType}) to 405`,
        durationMs,
        policyDecision: resolvedPolicyDecision,
        ...ruleAudit,
        matchedTool: toolName ?? undefined,
      })
      return new Response(null, {
        status: 405,
        headers: { Allow: 'POST' },
      })
    }

    // Audit before returning the upstream response.
    await logMcpAuditEntry({
      agentSlug,
      remoteMcpId: mcp.descriptor.id,
      remoteMcpName: mcp.descriptor.name,
      method,
      requestPath: mcpMethodInfo,
      statusCode: response.status,
      durationMs,
      policyDecision: resolvedPolicyDecision,
      ...ruleAudit,
      matchedTool: toolName ?? undefined,
    })

    // A failed retry stays marked, but is returned rather than opening an
    // unbounded second reconnect loop for the same proxy request.
    if (response.status === 401) {
      background(mcp.markAuthRequired('Remote server returned 401').catch(() => {}), { name: 'mcp-proxy-route.mark-auth-required' })
    }

    if (method === 'DELETE' && clientMcpSessionId && syntheticSession) {
      await actor.mcpSessions.close(clientMcpSessionId)
    }

    // Pass response through (including SSE streams)
    const responseHeaders = new Headers()
    const skipResponseHeaders = new Set([
      'transfer-encoding',
      'content-encoding',
      'content-length',
    ])
    response.headers.forEach((value, key) => {
      if (!skipResponseHeaders.has(key.toLowerCase())) {
        responseHeaders.set(key, value)
      }
    })

    return new Response(response.body, {
      status: response.status,
      headers: responseHeaders,
    })
  } catch (error) {
    const durationMs = Date.now() - startTime
    const sessionInitializationFailed = error instanceof McpSessionInitializationError
    if (sessionInitializationFailed && error.status === 401) {
      await mcp.markAuthRequired('MCP session re-initialization returned 401')
    }
    await logMcpAuditEntry({
      agentSlug,
      remoteMcpId: mcp.descriptor.id,
      remoteMcpName: mcp.descriptor.name,
      method,
      requestPath: mcpMethodInfo,
      errorMessage: `Proxy request failed: ${error}`,
      durationMs,
      policyDecision: resolvedPolicyDecision,
      ...ruleAudit,
      matchedTool: toolName ?? undefined,
    })
    if (sessionInitializationFailed) {
      return c.json({
        error: 'mcp_session_reinitialize_failed',
        message: 'The MCP was reconnected, but its session could not be re-initialized. Retry this tool call.',
        details: error.message,
      }, 502)
    }
    return c.json(
      { error: 'MCP proxy request failed', details: String(error) },
      502
    )
  }
})

export default mcpProxy
