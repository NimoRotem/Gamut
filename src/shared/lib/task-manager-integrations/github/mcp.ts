import type { AgentIntegrationRecord } from '../../agent-integrations/types'
import type { IntegrationMcpConnection } from '../../agent-integrations/mcp-types'
import { checkIntegrationMcp } from '../../agent-integrations/mcp-health'
import { GitHubClient, forgetGitHubToken } from './client'
import { parseGitHubConfig } from './config-schema'
import { readGitHubIntegration, updateGitHubConfig } from './store'

export const GITHUB_MCP_URL = 'https://api.githubcopilot.com/mcp/'

export function githubMcpConnection(record: AgentIntegrationRecord): IntegrationMcpConnection | null {
  const config = parseGitHubConfig(record.config)
  if (!config.app || !config.installation) return null
  const client = new GitHubClient(record.id)
  const version = config.authorizationVersion
  return {
    integrationId: record.id, agentSlug: record.agentSlug, url: GITHUB_MCP_URL,
    identity: { provider: 'GitHub', name: `${config.app.slug}[bot]`, workspace: config.installation.account },
    status: !config.pending && !config.authorizationError && ['active', 'error'].includes(record.status) ? 'active' : 'auth_required',
    tools: config.mcp?.tools ?? [],
    async authorization() {
      return client.authorization({ version, agentSlug: record.agentSlug })
    },
    async authRequired() {
      // A rejected hour-long token alone doesn't prove the app was revoked.
      // Mint again; only GitHub's app/installation API can require reconnect.
      if ((await readGitHubIntegration(record.id)).config.authorizationVersion !== version) return
      forgetGitHubToken(record.id)
      await client.authorization({ version, agentSlug: record.agentSlug })
    },
    async reportHealth(available) {
      const { config: latest } = await readGitHubIntegration(record.id)
      if (latest.authorizationVersion !== version || latest.mcp?.available === available) return
      await updateGitHubConfig(record.id, current => current.authorizationVersion === version
        ? { ...current, mcp: { ...current.mcp, available, checkedAt: Date.now() } } : current)
    },
  }
}

export async function checkGitHubMcp(id: string): Promise<boolean> {
  const { row, config } = await readGitHubIntegration(id)
  const connection = githubMcpConnection(row)
  if (!connection) return false
  const version = config.authorizationVersion
  return checkIntegrationMcp({
    version, connection, mcp: config.mcp, component: 'github-integration',
    save: tools => updateGitHubConfig(id, latest => latest.authorizationVersion === version
      ? { ...latest, mcp: { available: true, checkedAt: Date.now(), tools } } : latest),
    current: async () => (await readGitHubIntegration(id)).config.authorizationVersion === version,
  })
}
