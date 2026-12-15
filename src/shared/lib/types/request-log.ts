import { z } from 'zod'
import type { McpAuditLogEntry, ProxyAuditLogEntry } from '@shared/lib/db/schema'

export interface RequestLogEntry {
  id: string
  source: 'proxy' | 'mcp'
  agentSlug: string
  label: string
  targetUrl: string
  method: string
  statusCode: number | null
  errorMessage: string | null
  durationMs: number | null
  policyDecision: string | null
  matchedScopes: string | null
  /** Proxy rule version that decided the request (allowed or held it); absent when no rule did. */
  ruleVersionId?: string | null
  /** JSON outcomes of every rule that ran (with names added by the logs API); absent when none ran. */
  ruleOutcomes?: string | null
  /**
   * The user who approved or denied it on its review card (auth mode only);
   * the logs API adds their name and email while the user still exists.
   */
  decidedBy?: RequestLogDecider
  /** What made an MCP call; absent for API calls and where it was not recorded. */
  calledFrom?: NonNullable<McpAuditLogEntry['calledFrom']>
  /** Date on the server; ISO string after JSON transport. */
  createdAt: Date | string
}

export interface RequestLogDecider {
  id: string
  name?: string
  email?: string
}

export interface RequestLogPage {
  entries: RequestLogEntry[]
  total: number
}

export const requestLogEntrySchema = z.object({
  id: z.string(),
  source: z.enum(['proxy', 'mcp']),
  agentSlug: z.string(),
  label: z.string(),
  targetUrl: z.string(),
  method: z.string(),
  statusCode: z.number().nullable(),
  errorMessage: z.string().nullable(),
  durationMs: z.number().nullable(),
  policyDecision: z.string().nullable(),
  matchedScopes: z.string().nullable(),
  ruleVersionId: z.string().nullable().optional(),
  ruleOutcomes: z.string().nullable().optional(),
  decidedBy: z.object({ id: z.string(), name: z.string().optional(), email: z.string().optional() }).optional(),
  calledFrom: z.enum(['tool', 'script', 'artifact']).optional(),
  createdAt: z.string(),
}) satisfies z.ZodType<RequestLogEntry>

export const requestLogPageSchema = z.object({
  entries: z.array(requestLogEntrySchema),
  total: z.number().int().nonnegative(),
}) satisfies z.ZodType<RequestLogPage>

export function normalizeProxyRequestLog(entry: ProxyAuditLogEntry): RequestLogEntry {
  return {
    id: entry.id,
    source: 'proxy',
    agentSlug: entry.agentSlug,
    label: entry.toolkit,
    targetUrl: `${entry.targetHost}/${entry.targetPath}`,
    method: entry.method,
    statusCode: entry.statusCode ?? null,
    errorMessage: entry.errorMessage ?? null,
    durationMs: entry.durationMs ?? null,
    policyDecision: entry.policyDecision ?? null,
    matchedScopes: entry.matchedScopes ?? null,
    ...(entry.ruleVersionId ? { ruleVersionId: entry.ruleVersionId } : {}),
    ...(entry.ruleOutcomes ? { ruleOutcomes: entry.ruleOutcomes } : {}),
    ...(entry.decidedByUserId ? { decidedBy: { id: entry.decidedByUserId } } : {}),
    createdAt: entry.createdAt,
  }
}

export function normalizeMcpRequestLog(entry: McpAuditLogEntry): RequestLogEntry {
  return {
    id: entry.id,
    source: 'mcp',
    agentSlug: entry.agentSlug,
    label: entry.remoteMcpName,
    targetUrl: entry.requestPath,
    method: entry.method,
    statusCode: entry.statusCode ?? null,
    errorMessage: entry.errorMessage ?? null,
    durationMs: entry.durationMs ?? null,
    policyDecision: entry.policyDecision ?? null,
    matchedScopes: entry.matchedTool ? JSON.stringify([entry.matchedTool]) : null,
    ...(entry.ruleVersionId ? { ruleVersionId: entry.ruleVersionId } : {}),
    ...(entry.ruleOutcomes ? { ruleOutcomes: entry.ruleOutcomes } : {}),
    ...(entry.decidedByUserId ? { decidedBy: { id: entry.decidedByUserId } } : {}),
    ...(entry.calledFrom ? { calledFrom: entry.calledFrom } : {}),
    createdAt: entry.createdAt,
  }
}
