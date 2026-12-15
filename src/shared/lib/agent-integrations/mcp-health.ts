import type { IntegrationMcpConnection } from './mcp-types'
import type { McpToolInfo } from '../mcp/types'
import { integrationMcpToolsSchema } from '../mcp/connection-schema'
import { discoverTools, McpDiscoveryError } from '../mcp/discover-tools'
import { syncRemoteMcpAgents } from '../services/connection-sync-service'
import { captureException } from '../error-reporting'

const checking = new Map<string, Promise<boolean>>()

/** Discover on connect and on incoming work; the relay owns retries, not a timer here.
 * `save` is version-guarded, and `current` confirms the authorization did not change during the check. */
export function checkIntegrationMcp(check: {
  version: string | undefined; connection: IntegrationMcpConnection; mcp?: { available: boolean; checkedAt: number }; component: string
  save(tools: McpToolInfo[]): Promise<unknown>; current(): Promise<boolean>
}): Promise<boolean> {
  const { connection, mcp, component } = check
  const key = `${connection.integrationId}:${check.version}`
  const existing = checking.get(key)
  if (existing) return existing
  const run = (async () => {
    if (connection.status !== 'active') return false
    if (mcp?.available && Date.now() - mcp.checkedAt < 300000) return true
    try {
      const tools = integrationMcpToolsSchema.parse(await discoverTools(connection.url, await connection.authorization(), AbortSignal.timeout(20000)))
      if (!tools.length) throw new Error(`${connection.identity.provider} MCP did not return tools`)
      await check.save(tools)
      try { await syncRemoteMcpAgents([connection.agentSlug]) }
      catch (error) { captureException(error, { tags: { component, operation: 'mcp-sync' } }) }
      return await check.current()
    } catch (error) {
      if (error instanceof McpDiscoveryError && error.status === 401) await connection.authRequired()
      await connection.reportHealth(false)
      captureException(error, { tags: { component, operation: 'mcp-discovery' } })
      return false
    }
  })().finally(() => { checking.delete(key) })
  checking.set(key, run)
  return run
}
