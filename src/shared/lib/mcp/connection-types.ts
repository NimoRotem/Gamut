import type { McpToolInfo } from './types'
import type { ReportedRule } from '../proxy/rules/gate'

export interface McpConnectionDescriptor {
  id: string
  name: string
  url: string
  status: 'active' | 'auth_required' | 'error'
  tools: McpToolInfo[]
}

export interface McpInvocation {
  method: string
  requestPath: string
  toolName: string | null
  /** tools/call `arguments`, for proxy rules. */
  args?: unknown
  isProtocolMethod: boolean
  signal: AbortSignal
  /** The session the call came from, when the request named one. */
  callerSessionId?: string
}

/** Audit fields for proxy rules that ran on the invocation, and for who decided its review. */
export interface McpRuleAudit {
  ruleVersionId?: string
  ruleOutcomes?: string
  /** The user who approved or denied the call on its review card (auth mode). */
  decidedByUserId?: string
}

export type McpAccessResult =
  | ({ ok: true; policyDecision: string } & McpRuleAudit)
  | ({ ok: false; reason: 'blocked' | 'denied' | 'review_timeout' | 'rules_unavailable' | 'missing'; rules?: ReportedRule[]; denyReason?: string } & McpRuleAudit)

export type McpAuthorization =
  | { ok: true; accessToken: string | null }
  // Credentials could not be refreshed; the connection now requires recovery.
  | { ok: false }
  // The token endpoint did not answer; the connection stays active and the next request refreshes again.
  | { ok: false; reason: 'refresh_unavailable' }

/**
 * After a 401: a credential to retry with once, or why there is none. `reconnect`: no
 * refresh path, or the grant was refused. `refresh_unavailable`: the token endpoint did
 * not answer and the grant may still work. `superseded`: the connection was deleted or
 * its credentials replaced while refreshing, so nothing from the old grant may be sent.
 */
export type McpUnauthorizedRefresh =
  | { ok: true; accessToken: string | null }
  | { ok: false; reason: 'reconnect' | 'refresh_unavailable' | 'superseded' }

export type McpRecoveryResult =
  | { ok: true }
  | { ok: false; reason: 'replaced'; replacementMcpId: string }
  | { ok: false; reason: 'timeout' | 'dismissed' | 'missing' | 'inactive'; dismissReason?: string }
  | { ok: false; reason: 'reconnect_required'; error: string; message: string; context: Record<string, string> }

/** One request's connection. Ownership, policy and credentials stay with its
 * source; the proxy owns protocol handling, retries, transport and auditing. */
export interface McpConnection {
  readonly descriptor: McpConnectionDescriptor
  authorizeInvocation(invocation: McpInvocation): Promise<McpAccessResult>
  /** Revalidates lifecycle before forwarding. Called again only after a real
   * handshake or recovery; ordinary requests obtain credentials once. */
  authorization(): Promise<McpAuthorization>
  markAuthRequired(message: string): Promise<void>
  /** After the upstream rejected `rejectedToken`: a refreshed credential to retry with once, or why there is none. */
  refreshAfterUnauthorized(rejectedToken: string | null): Promise<McpUnauthorizedRefresh>
  /** Records a scope the upstream challenged for (step-up). True when it adds scope a reconnect should request. */
  requireScope(scope: string): Promise<boolean>
  recoverAuthorization(signal: AbortSignal, callerSessionId?: string): Promise<McpRecoveryResult>
  /** Only upstream outcomes reach this hook, never local rejection/cancellation. */
  reportHealth(available: boolean): Promise<void>
}
