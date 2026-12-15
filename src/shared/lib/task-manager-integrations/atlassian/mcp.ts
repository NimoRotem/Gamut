import type { AgentIntegrationRecord } from '../../agent-integrations/types'
import type { IntegrationMcpConnection } from '../../agent-integrations/mcp-types'
import { checkIntegrationMcp } from '../../agent-integrations/mcp-health'
import { AtlassianClient, forgetAtlassianToken } from './client'
import { ATLASSIAN_MCP_URL, canReply, parseAtlassianConfig } from './config-schema'
import { readAtlassianIntegration, updateAtlassianConfig } from './store'


export function atlassianMcpConnection(record: AgentIntegrationRecord): IntegrationMcpConnection {
  const config = parseAtlassianConfig(record.config)
  const client = new AtlassianClient(record.id)
  const version = config.authorizationVersion
  const expected = { version, agentSlug: record.agentSlug }
  return {
    integrationId: record.id, agentSlug: record.agentSlug, url: ATLASSIAN_MCP_URL,
    identity: { provider: 'Atlassian', name: config.identity.displayName, workspace: config.site },
    status: !config.authorizationError && ['active', 'error'].includes(record.status) ? 'active' : 'auth_required',
    tools: config.mcp.tools,
    authorization: () => client.authorization(expected),
    async authRequired() {
      if ((await readAtlassianIntegration(record.id)).config.authorizationVersion !== version) return
      forgetAtlassianToken(record.id)
      await client.authorization(expected)
    },
    async reportHealth(reachable) {
      await updateAtlassianConfig(record.id, latest => {
        const available = reachable && canReply(latest.mcp.tools)
        return latest.authorizationVersion === version && latest.mcp.available !== available
          ? { ...latest, mcp: { ...latest.mcp, available, checkedAt: Date.now() } } : latest
      })
    },
  }
}

/** Inbound work needs the Jira reply tool, so its absence counts as unavailable. */
export async function checkAtlassianMcp(id: string): Promise<boolean> {
  const { row, config } = await readAtlassianIntegration(id)
  const version = config.authorizationVersion
  return await checkIntegrationMcp({
    version, connection: atlassianMcpConnection(row), mcp: config.mcp, component: 'atlassian-integration',
    save: tools => updateAtlassianConfig(id, latest => latest.authorizationVersion === version
      ? { ...latest, mcp: { available: canReply(tools), checkedAt: Date.now(), tools } } : latest),
    current: async () => {
      const latest = (await readAtlassianIntegration(id)).config
      return latest.authorizationVersion === version && canReply(latest.mcp.tools)
    },
  })
}
