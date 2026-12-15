import type { AgentIntegrationRecord } from '../../agent-integrations/types'
import type { IntegrationMcpConnection } from '../../agent-integrations/mcp-types'
import { getIntegration } from '../../agent-integrations/store'
import { checkIntegrationMcp } from '../../agent-integrations/mcp-health'
import { getLinearConfig, linearConfigOf, updateLinearConfig, revokeLinearAuthorization } from './store'
import { LinearClient } from './client'
import { linearConfigSchema } from './config'
import { parseTaskJson } from '../schemas'

export const LINEAR_MCP_URL = 'https://mcp.linear.app/mcp'

async function health(id: string, version: string | undefined, available: boolean): Promise<void> {
  const config = await getLinearConfig(id)
  if (config.authorizationVersion !== version || config.mcp?.available === available) return
  await updateLinearConfig(id, latest => latest.authorizationVersion === version
    ? { ...latest, mcp: { ...latest.mcp, available, checkedAt: Date.now() } } : latest)
}

export async function linearMcpConnection(record: AgentIntegrationRecord): Promise<IntegrationMcpConnection | null> {
  const config = parseTaskJson(linearConfigSchema, record.config)
  if (!config.identity) return null
  const version = config.authorizationVersion
  let usedToken: string | undefined
  return {
    integrationId: record.id, agentSlug: record.agentSlug, url: LINEAR_MCP_URL,
    identity: { provider: 'Linear', name: config.identity.appName, workspace: config.identity.workspaceName },
    status: config.tokens && !config.authorizationPending && !config.authorizationError ? 'active' : 'auth_required',
    tools: config.mcp?.tools ?? [],
    async authorization() {
      const current = await getIntegration(record.id)
      if (!current || current.agentSlug !== record.agentSlug || !['active', 'error'].includes(current.status)) throw new Error('This agent integration is not active')
      const latest = await getLinearConfig(record.id)
      if (latest.authorizationVersion !== version) throw new Error('Integration authorization changed. Retry through the reconnected integration.')
      usedToken = (await new LinearClient(record.id).authorization()).accessToken
      const after = await getIntegration(record.id)
      if (!after || !['active', 'error'].includes(after.status) || (await getLinearConfig(record.id)).authorizationVersion !== version) throw new Error('This agent integration is not active')
      return usedToken
    },
    async authRequired() {
      if (usedToken) await revokeLinearAuthorization(record.id, { accessToken: usedToken, authorizationVersion: version })
    },
    reportHealth: available => health(record.id, version, available),
  }
}

/** Discover on connection or when accepted work needs tools. Cache healthy results
 * for five minutes; no periodic discovery or event polling runs while idle. */
export async function checkLinearMcp(id: string): Promise<boolean> {
  const record = await getIntegration(id)
  if (!record || !['active', 'error'].includes(record.status)) return false
  const connection = await linearMcpConnection(record)
  if (!connection) return false
  const config = linearConfigOf(record)
  const version = config.authorizationVersion
  return checkIntegrationMcp({
    version, connection, mcp: config.mcp, component: 'linear-integration',
    save: tools => updateLinearConfig(id, latest => latest.authorizationVersion === version
      ? { ...latest, mcp: { available: true, checkedAt: Date.now(), tools } } : latest),
    current: async () => (await getLinearConfig(id)).authorizationVersion === version,
  })
}
