import { z } from 'zod'
import type { IntegrationProvider } from '../../agent-integrations/registry'
import { taskManagerPolicy } from '../policy'
import { atlassianDefinition } from './definition'
import { atlassianSetup, updateAtlassianSettings } from './setup'
import { atlassianConfigSchema, parseAtlassianConfig } from './config-schema'
import { forgetAtlassianToken } from './client'
import type { PublicAtlassianIntegration } from './public'

export const atlassianProvider: IntegrationProvider = {
  definition: atlassianDefinition, policy: taskManagerPolicy, setup: atlassianSetup, updateSettings: updateAtlassianSettings,
  configuration: {
    identityLabel: 'Atlassian service account', identityPaths: ['$.identity.accountId'],
    uniqueKey(input) { const parsed = atlassianConfigSchema.safeParse(input); return parsed.success ? parsed.data.identity.accountId : null },
    merge(stored, patch) { z.object({}).strict().parse(patch); return parseAtlassianConfig(stored) },
  },
  serialize(record): PublicAtlassianIntegration {
    const { config: raw, ...fields } = record
    const config = parseAtlassianConfig(raw)
    return { ...fields, hasCredentials: !config.authorizationError, reconnectRequired: !!config.authorizationError,
      healthMessage: config.authorizationError ?? (!config.mcp.available ? 'Atlassian tools are temporarily unavailable. Incoming work will retry.'
        : config.relay && config.webhookSecretStatus === 'rejected' ? 'Jira deliveries don’t match the saved webhook secret.' : undefined),
      ...(config.relay && config.webhookSecret && config.webhookSecretStatus !== 'verified' ? { refreshIntervalMs: 5000 } : {}),
      settings: { site: config.site, ...config.identity, webhook: config.relay
        ? { url: config.relay.url, secretSaved: !!config.webhookSecret, status: config.webhookSecretStatus ?? 'waiting' } : undefined } }
  },
  async create(record) { const { AtlassianAgentIntegration } = await import('./atlassian-agent-integration'); return new AtlassianAgentIntegration(record) },
  async mcp(record) { const { atlassianMcpConnection } = await import('./mcp'); return atlassianMcpConnection(record) },
  async cleanup(record) { forgetAtlassianToken(record.id) },
  agentDiscovery(record) { return { address: parseAtlassianConfig(record.config).identity.displayName } },
}
