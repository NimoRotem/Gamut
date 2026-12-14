import { and, eq, exists, isNull, type SQL } from 'drizzle-orm'
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core'
import { computeScopeUnion, isStrictScopeSuperset } from '@modelcontextprotocol/client'
import { db } from '../db'
import { changesOf } from '../db/batch'
import { defineLease, type LeaseHolding } from '../app-state'
import { agentRemoteMcps, remoteMcpServers, type RemoteMcpServer } from '../db/schema'
import { agents } from '../agent-actor'
import { resumeMcpReauthWaits } from '../services/connection-sync-service'
import { resolveMcpPolicy } from '../proxy/policy-resolver'
import { awaitReauth } from '../proxy/reauth-request'
import { mcpSafeFetch } from './mcp-safe-fetch'
import { applyTokenClientAuth } from './oauth-client-auth'
import { revokeMcpTokens } from './oauth-revocation'
import { background } from '../background'
import { mcpRefreshResponseSchema, parseCachedMcpTools } from './connection-schema'
import type { McpToolInfo } from './types'
import type { McpAccessResult, McpAuthorization, McpConnection, McpInvocation, McpRecoveryResult, McpUnauthorizedRefresh } from './connection-types'
import { auditRuleOutcomes, decidingRuleVersionId, evaluateRulesForRequest, reportedRules, reviewRuleOutcomes } from '../proxy/rules/gate'
import { buildMcpRuleInput } from '../proxy/rules/input'
import { awaitReview, type ReviewResult } from '@shared/lib/proxy/review-request'

function sameValue(column: SQLiteColumn, value: string | null): SQL {
  return value === null ? isNull(column) : eq(column, value)
}

async function loadAssignedMcp(agentSlug: string, mcpId: string): Promise<RemoteMcpServer | null> {
  const [mapping] = await db.select({ mcp: remoteMcpServers }).from(agentRemoteMcps)
    .innerJoin(remoteMcpServers, eq(agentRemoteMcps.remoteMcpId, remoteMcpServers.id))
    .where(and(eq(agentRemoteMcps.agentSlug, agentSlug), eq(agentRemoteMcps.remoteMcpId, mcpId)))
    .limit(1)
  return mapping?.mcp ?? null
}

export async function resolveAccountMcpConnection(agentSlug: string, mcpId: string): Promise<McpConnection | null> {
  const row = await loadAssignedMcp(agentSlug, mcpId)
  return row ? new AccountMcpConnection(agentSlug, row) : null
}

class AccountMcpConnection implements McpConnection {
  private credential: McpAuthorization | undefined
  private tools: McpToolInfo[]

  constructor(private readonly agentSlug: string, private row: RemoteMcpServer) {
    this.tools = parseCachedMcpTools(row.toolsJson)
  }

  get descriptor() {
    return { id: this.row.id, name: this.row.name, url: this.row.url, status: this.row.status,
      tools: this.tools }
  }

  async authorizeInvocation(call: McpInvocation): Promise<McpAccessResult> {
    if (call.isProtocolMethod) return { ok: true, policyDecision: 'allow' }
    const resolvePolicy = async () => {
      try {
        return await resolveMcpPolicy(this.row.id, call.toolName, this.row.userId ?? 'local')
      } catch (error) {
        console.error('[mcp-proxy] Policy enforcement failed, defaulting to review:', error)
        return { decision: 'review' as const, matchedScopes: [] as string[], scopeDescriptions: {} as Record<string, string> }
      }
    }
    const policy = await resolvePolicy()
    if (policy.decision === 'block') return { ok: false, reason: 'blocked' }
    // "Allow for this session": a grant of the calling session stands in for
    // the review the policy asks for. Read as the policy's own answer, so a
    // rule that requires review still holds the call; a check that fails
    // leaves the call to its card.
    const allowedForSession = async (current: { decision: string; matchedScopes: string[] }): Promise<boolean> => {
      if (current.decision !== 'review' || !call.callerSessionId) return false
      try {
        return await (await agents.require(this.agentSlug)).inputs.reviews.sessionAllows({
          callerSessionId: call.callerSessionId, kind: 'mcp', targetId: this.row.id, scopes: current.matchedScopes,
        })
      } catch (error) {
        console.warn('[mcp-proxy] Session grant check failed, leaving the call to review:', error)
        return false
      }
    }
    const sessionGranted = await allowedForSession(policy)
    const policyOutcome = policy.decision === 'review' && !sessionGranted ? 'review' : 'allow'
    const allowedAs = sessionGranted ? 'allowed_for_session' : policy.decision

    // Proxy rules: a require rule can send an allowed call to review; an
    // allow rule can move a reviewed call to allow.
    const toolName = call.toolName
    const runRules = (outcome: 'allow' | 'review') => toolName
      ? evaluateRulesForRequest({ kind: 'mcp', targetId: this.row.id }, this.agentSlug, outcome,
        { kind: 'mcp', tool: toolName }, () => buildMcpRuleInput({ tool: toolName, args: call.args }))
      : Promise.resolve(null)
    const gate = await runRules(policyOutcome)
    const ruleOutcomes = gate ? auditRuleOutcomes(gate.evaluations) : undefined
    const ruleVersionId = decidingRuleVersionId(gate)
    // No one can tell whether a require rule would hold this call: answer now
    // so the agent can retry, rather than parking an allowed call for minutes.
    if (gate?.unavailable && policyOutcome === 'allow') return { ok: false, reason: 'rules_unavailable' }
    if (gate?.allowedBy) return { ok: true, policyDecision: 'allowed_by_rule', ruleVersionId, ruleOutcomes }
    if ((gate?.decision ?? policyOutcome) === 'allow') return { ok: true, policyDecision: allowedAs, ruleOutcomes }
    const reviewOutcomes = gate ? reviewRuleOutcomes(gate.evaluations) : []
    const rules = gate ? reportedRules(gate) : []
    let review: ReviewResult
    try {
      const reviews = (await agents.require(this.agentSlug)).inputs.reviews
      review = await awaitReview(reviews, (raise) => reviews.request({
        accountId: this.row.id, reviewType: 'mcp', toolkit: this.row.name, method: call.method,
        targetPath: call.requestPath, matchedScopes: policy.matchedScopes,
        scopeDescriptions: policy.scopeDescriptions,
        ...(reviewOutcomes.length > 0 ? { ruleOutcomes: reviewOutcomes } : {}),
        callerSessionId: call.callerSessionId,
      }, raise), {
        signal: call.signal,
        // When an "always" decision on another card changes the policy, this
        // call is decided again rather than released.
        reevaluate: async () => {
          const current = await resolvePolicy()
          if (current.decision === 'block') return 'deny'
          const outcome = current.decision === 'review' && !(await allowedForSession(current)) ? 'review' : 'allow'
          const again = await runRules(outcome)
          if (!again) return outcome
          return again.unavailable ? 'review' : again.decision
        },
      })
    } catch { return { ok: false, reason: 'review_timeout', rules, ruleVersionId, ruleOutcomes } }
    const decidedByUserId = review.decidedBy
    if (review.decision === 'deny') {
      return { ok: false, reason: 'denied', denyReason: review.reason, rules, ruleVersionId, ruleOutcomes, decidedByUserId }
    }
    // While the card waited, the server may have left the agent or its owner saved a Block.
    const current = await loadAssignedMcp(this.agentSlug, this.row.id)
    if (!current) return { ok: false, reason: 'missing' }
    this.row = current
    this.tools = parseCachedMcpTools(current.toolsJson)
    if ((await resolvePolicy()).decision === 'block') return { ok: false, reason: 'blocked' }
    return { ok: true, policyDecision: 'approved_by_user', ruleVersionId, ruleOutcomes, decidedByUserId }
  }

  async authorization(): Promise<McpAuthorization> {
    if (this.credential) return this.credential
    let accessToken = this.row.accessToken
    if (this.row.authType !== 'none') {
      if (this.row.authType === 'oauth' && this.row.refreshToken && tokenNeedsRefresh(this.row)) {
        const refreshed = await this.refreshedToken()
        if (!('failure' in refreshed)) accessToken = refreshed.accessToken
        else if (refreshed.failure === 'refused') return { ok: false }
        // Deleted, or its credentials replaced, while refreshing: nothing this request may send.
        else if (refreshed.failure === 'superseded') return { ok: false }
        // Refreshed early and got no answer: the current token still works until it expires.
        else if (!accessToken || tokenExpired(this.row)) return { ok: false, reason: 'refresh_unavailable' }
      }
      if (!accessToken) {
        await this.markAuthRequired('MCP server has no access token configured')
        return { ok: false }
      }
    }
    return this.credential = { ok: true, accessToken }
  }

  async markAuthRequired(message: string): Promise<void> {
    this.credential = undefined
    await db.update(remoteMcpServers).set({ status: 'auth_required', errorMessage: message, updatedAt: new Date() })
      .where(eq(remoteMcpServers.id, this.row.id))
    this.row = { ...this.row, status: 'auth_required' }
  }

  async refreshAfterUnauthorized(rejectedToken: string | null): Promise<McpUnauthorizedRefresh> {
    if (this.row.authType !== 'oauth' || !this.row.refreshToken) return { ok: false, reason: 'reconnect' }
    this.credential = undefined
    const refreshed = await this.refreshedToken(rejectedToken)
    if (!('failure' in refreshed)) return this.credential = { ok: true, accessToken: refreshed.accessToken }
    if (refreshed.failure === 'unavailable') return { ok: false, reason: 'refresh_unavailable' }
    if (refreshed.failure === 'superseded') return { ok: false, reason: 'superseded' }
    return { ok: false, reason: 'reconnect' }
  }

  /**
   * Records a step-up challenge. True when the completed grant lacks a challenged
   * scope, so a reconnect could add it; a challenge only pending still asks.
   * Concurrent challenges can extend the pending scope. A late 403 belongs
   * only to the grant and assignment that sent the request.
   */
  async requireScope(scope: string): Promise<boolean> {
    if (this.row.authType !== 'oauth') return false
    const { id, url, oauthIssuer, oauthClientId, oauthResource, oauthTokenEndpoint } = this.row
    // Both tokens can rotate under the same grant while the request is in flight.
    const challengedGrant = and(
      eq(remoteMcpServers.id, id),
      eq(remoteMcpServers.authType, 'oauth'),
      eq(remoteMcpServers.url, url),
      sameValue(remoteMcpServers.oauthIssuer, oauthIssuer),
      sameValue(remoteMcpServers.oauthClientId, oauthClientId),
      sameValue(remoteMcpServers.oauthResource, oauthResource),
      sameValue(remoteMcpServers.oauthTokenEndpoint, oauthTokenEndpoint),
      exists(db.select({ id: agentRemoteMcps.id }).from(agentRemoteMcps).where(and(
        eq(agentRemoteMcps.agentSlug, this.agentSlug), eq(agentRemoteMcps.remoteMcpId, id),
      ))),
    )
    for (let attempt = 0; attempt < 16; attempt++) {
      const [current] = await db.select().from(remoteMcpServers).where(challengedGrant).limit(1)
      if (!current) return false
      this.row = current
      if (!isStrictScopeSuperset(scope, current.oauthGrantedScope ?? undefined)) return false
      const pending = computeScopeUnion(current.oauthStepUpScope ?? undefined, scope) ?? null
      if (pending === current.oauthStepUpScope) return true
      const written = await db.update(remoteMcpServers).set({ oauthStepUpScope: pending, updatedAt: new Date() })
        .where(and(
          challengedGrant,
          sameValue(remoteMcpServers.oauthStepUpScope, current.oauthStepUpScope),
          sameValue(remoteMcpServers.oauthGrantedScope, current.oauthGrantedScope),
        ))
      if (changesOf(written)) {
        this.row = { ...current, oauthStepUpScope: pending }
        return true
      }
    }
    // Pass through the 403 if the scope keeps changing under this request.
    return false
  }

  private async refreshedToken(rejectedToken?: string | null): Promise<RefreshOutcome> {
    const outcome = await refreshMcpAccessToken(this.row, rejectedToken, () => loadAssignedMcp(this.agentSlug, this.row.id))
    if ('failure' in outcome && outcome.failure === 'refused') {
      this.credential = undefined
      this.row = { ...this.row, status: 'auth_required' }
    }
    return outcome
  }

  async recoverAuthorization(signal: AbortSignal, callerSessionId?: string): Promise<McpRecoveryResult> {
    const wait = await awaitReauth((await agents.require(this.agentSlug)).inputs.mcpReauth, {
      mcpId: this.row.id, mcpName: this.row.name, authType: this.row.authType, callerSessionId,
    }, signal)
    if (wait.outcome === 'replaced') return { ok: false, reason: 'replaced', replacementMcpId: wait.replacementId }
    if (wait.outcome === 'dismissed') return { ok: false, reason: 'dismissed', dismissReason: wait.reason }
    if (wait.outcome !== 'resumed') return { ok: false, reason: 'timeout' }
    const refreshed = await loadAssignedMcp(this.agentSlug, this.row.id)
    if (!refreshed) return { ok: false, reason: 'missing' }
    if (refreshed.status !== 'active') return { ok: false, reason: 'inactive' }
    this.row = refreshed
    this.tools = parseCachedMcpTools(refreshed.toolsJson)
    this.credential = undefined
    return { ok: true }
  }

  async reportHealth(_available: boolean): Promise<void> { /* Account MCPs have no availability monitor. */ }
}

/**
 * One process refreshes a server's token at a time: `claim:mcp-token-refresh/{mcpId}`.
 * The server may rotate the refresh token and refuse a second refresh with the old
 * one, so everyone else waits for the claim and reads what its holder stored.
 */
const refreshClaims = defineLease({ name: 'claim:mcp-token-refresh', ttlMs: 30_000 })
const REFRESH_TIMEOUT_MS = 15_000
/** Long enough for a dead holder's claim to lapse and one more refresh to run. */
const REFRESH_WAIT_MS = refreshClaims.ttlMs + REFRESH_TIMEOUT_MS

/** Refreshed this long before the stored expiry, so a request never leaves with a token about to lapse. */
const REFRESH_MARGIN_MS = 60_000

function tokenExpired(row: RemoteMcpServer): boolean {
  return !!row.tokenExpiresAt && row.tokenExpiresAt.getTime() < Date.now()
}

/**
 * At most half the token's lifetime, so a short-lived token is not stale the moment it is stored.
 * The lifetime is read from `updatedAt`, which any later write only moves closer to the expiry.
 */
function refreshMarginMs(row: RemoteMcpServer): number {
  if (!row.tokenExpiresAt) return 0
  const lifetimeMs = row.tokenExpiresAt.getTime() - row.updatedAt.getTime()
  return Math.max(0, Math.min(REFRESH_MARGIN_MS, lifetimeMs / 2))
}

function tokenNeedsRefresh(row: RemoteMcpServer): boolean {
  return !!row.tokenExpiresAt && row.tokenExpiresAt.getTime() - refreshMarginMs(row) < Date.now()
}

async function loadMcpServer(mcpId: string): Promise<RemoteMcpServer | null> {
  const [row] = await db.select().from(remoteMcpServers).where(eq(remoteMcpServers.id, mcpId)).limit(1)
  return row ?? null
}

/**
 * What the stored row already settles, or undefined while its token needs a refresh.
 * A token the server just rejected counts as stale whatever its stored expiry says, and a
 * different unexpired one (another caller refreshed first) is taken even inside the margin.
 * A row that was deleted or is no longer OAuth is superseded: its old grant must not be used.
 */
function storedOutcome(row: RemoteMcpServer | null, rejectedToken?: string | null): RefreshOutcome | undefined {
  if (!row || row.authType !== 'oauth') return SUPERSEDED
  if (row.status === 'auth_required') return REFUSED
  const replaced = rejectedToken !== undefined && row.accessToken !== rejectedToken
  if (replaced && row.accessToken && !tokenExpired(row)) return { accessToken: row.accessToken }
  if (tokenNeedsRefresh(row) || (!replaced && rejectedToken !== undefined)) return undefined
  return row.accessToken ? { accessToken: row.accessToken } : undefined
}

/**
 * Refreshes the server's token as the claim's holder, or takes the one another holder stored.
 * A refused refresh marks the server for reconnect.
 */
export async function refreshMcpAccessToken(
  target: RemoteMcpServer,
  rejectedToken?: string | null,
  reload: () => Promise<RemoteMcpServer | null> = () => loadMcpServer(target.id),
): Promise<RefreshOutcome> {
  // The caller will retry against the original URL, even if it waited for another refresh.
  const load = async () => {
    const current = await reload()
    return current?.url === target.url ? current : null
  }
  const turn = await refreshClaims.acquireWhenFree(refreshClaims.key(target.id), {
    timeoutMs: REFRESH_WAIT_MS,
    whileWaiting: async () => storedOutcome(await load(), rejectedToken),
  })
  if (turn.acquired) return refreshClaims.hold(turn.lease, holding => refreshUnderClaim(holding, load, rejectedToken))
  // Waited out the claim without an answer: the grant may still work, so only this request fails.
  return turn.result ?? UNAVAILABLE
}

async function refreshUnderClaim(
  holding: LeaseHolding,
  load: () => Promise<RemoteMcpServer | null>,
  rejectedToken?: string | null,
): Promise<RefreshOutcome> {
  const row = await load()
  // Another process refreshed, or the server was marked, replaced or deleted, while this one waited for the claim.
  const stored = storedOutcome(row, rejectedToken)
  if (stored || !row) return stored ?? SUPERSEDED
  // Held for the request's whole timeout, with nothing awaited before the send.
  await holding.confirm({ minRemainingMs: REFRESH_TIMEOUT_MS })
  const outcome = await tryRefreshToken(row)
  // Marked before the claim is released, so a waiter reads the outcome instead of refreshing again.
  // An unavailable endpoint leaves the row expired and active: a waiter takes the claim and tries once more.
  if ('failure' in outcome && outcome.failure === 'refused') {
    const written = await db.update(remoteMcpServers)
      .set({ status: 'auth_required', errorMessage: 'Token refresh failed', updatedAt: new Date() })
      .where(sameGrant(row)).run()
    if (!changesOf(written)) return SUPERSEDED
  }
  return outcome
}

/** The grant `row` was refreshed with, unless a reconnect, credential change or deletion has replaced it since. */
function sameGrant(row: RemoteMcpServer) {
  return and(eq(remoteMcpServers.id, row.id), eq(remoteMcpServers.url, row.url), eq(remoteMcpServers.authType, 'oauth'),
    row.refreshToken === null ? isNull(remoteMcpServers.refreshToken) : eq(remoteMcpServers.refreshToken, row.refreshToken))
}

/**
 * Runs `call` with the server's current token, refreshing it first when it is about to expire,
 * and once more when `call` fails as unauthorized and a refresh token can replace it.
 */
export async function withMcpAccessToken<T>(
  row: RemoteMcpServer,
  call: (accessToken: string | null) => Promise<T>,
  unauthorized: (error: unknown) => boolean,
): Promise<T> {
  let accessToken = row.accessToken
  const refreshable = row.authType === 'oauth' && !!row.refreshToken
  if (refreshable && tokenNeedsRefresh(row)) {
    const refreshed = await refreshMcpAccessToken(row)
    if (!('failure' in refreshed)) accessToken = refreshed.accessToken
    else if (refreshed.failure === 'superseded') throw new McpTokenRefreshError('superseded')
  }
  try {
    return await call(accessToken)
  } catch (error) {
    if (!refreshable || !unauthorized(error)) throw error
    const refreshed = await refreshMcpAccessToken(row, accessToken)
    if (!('failure' in refreshed)) return call(refreshed.accessToken)
    if (refreshed.failure === 'refused') throw error
    throw new McpTokenRefreshError(refreshed.failure)
  }
}

/** A refresh that settled nothing a reconnect would fix: the token endpoint did not answer, or the connection changed meanwhile. */
export class McpTokenRefreshError extends Error {
  constructor(readonly failure: 'unavailable' | 'superseded') {
    super(failure === 'unavailable'
      ? 'The token endpoint did not answer. Try again shortly.'
      : 'The connection was deleted or its credentials changed while refreshing. Try again.')
    this.name = 'McpTokenRefreshError'
  }
}

/**
 * A refresh's result. `refused`: the server will not take this refresh token, so
 * a reconnect is needed. `unavailable`: no answer (network error, timeout, 5xx),
 * and the same refresh token may work on the next request. `superseded`: the
 * connection was deleted or its credentials replaced, so no token from the old
 * grant may be used.
 */
export type RefreshOutcome = { accessToken: string } | { failure: 'refused' | 'unavailable' | 'superseded' }
const REFUSED: RefreshOutcome = { failure: 'refused' }
const UNAVAILABLE: RefreshOutcome = { failure: 'unavailable' }
const SUPERSEDED: RefreshOutcome = { failure: 'superseded' }

/** RFC 6749 §5.2: a token endpoint refuses a grant with 400, or 401 when client authentication fails. */
function refusesGrant(status: number): boolean {
  return status === 400 || status === 401
}

/**
 * Attempt to refresh an expired OAuth token. The new pair is stored only while
 * the server still holds the refresh token that was spent: a server deleted,
 * reconnected or given a manual token meanwhile keeps what it has now, and the
 * pair nobody holds is revoked.
 */
async function tryRefreshToken(mcp: RemoteMcpServer): Promise<RefreshOutcome> {
  if (!mcp.refreshToken || !mcp.oauthTokenEndpoint || !mcp.oauthClientId) {
    return REFUSED
  }

  try {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: mcp.refreshToken,
    })
    if (mcp.oauthResource) {
      body.set('resource', mcp.oauthResource)
    }
    const headers = new Headers({ 'Content-Type': 'application/x-www-form-urlencoded' })
    applyTokenClientAuth(mcp.oauthTokenAuthMethod, { clientId: mcp.oauthClientId, clientSecret: mcp.oauthClientSecret }, headers, body)

    const res = await mcpSafeFetch(mcp.oauthTokenEndpoint, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    })

    if (!res.ok) return refusesGrant(res.status) ? REFUSED : UNAVAILABLE

    // The server answered with tokens this client cannot use; asking again will not change that.
    const parsed = mcpRefreshResponseSchema.safeParse(await res.json().catch(() => null))
    if (!parsed.success) return REFUSED
    const data = parsed.data

    const now = new Date()
    const expiresAt = data.expires_in
      ? new Date(now.getTime() + data.expires_in * 1000)
      : null

    const refreshToken = data.refresh_token || mcp.refreshToken
    const written = await db
      .update(remoteMcpServers)
      .set({
        accessToken: data.access_token,
        refreshToken,
        tokenExpiresAt: expiresAt,
        // RFC 6749 §5.1: a response without `scope` keeps the grant as it was.
        ...(data.scope ? { oauthGrantedScope: data.scope } : {}),
        status: 'active',
        errorMessage: null,
        updatedAt: now,
      })
      .where(sameGrant(mcp))
      .run()
    // Deleted or replaced while the provider answered: the new pair belongs to no connection.
    if (!changesOf(written)) {
      background(revokeMcpTokens({ ...mcp, accessToken: data.access_token, refreshToken }), { name: 'mcp-refresh.revoke-orphaned-grant' })
      return SUPERSEDED
    }

    await resumeMcpReauthWaits(mcp.id)

    return { accessToken: data.access_token }
  } catch {
    return UNAVAILABLE
  }
}
