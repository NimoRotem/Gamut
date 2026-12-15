import { randomUUID } from 'node:crypto'
import { IntegrationSetupError, type IntegrationProviderSetup } from '../../agent-integrations/setup-types'
import type { AgentIntegrationRecord } from '../../agent-integrations/types'
import { updateAgentIntegrationStatus } from '../../services/agent-integration-service'
import { discoverTools, McpDiscoveryError } from '../../mcp/discover-tools'
import { ATLASSIAN_MCP_URL, ATLASSIAN_REQUIRED_TOOLS, ATLASSIAN_SCOPES, atlassianConfigSchema, atlassianSetupInputSchema, atlassianSettingsInputSchema } from './config-schema'
import { integrationMcpToolsSchema } from '../../mcp/connection-schema'
import { atlassianTenantSchema, jiraAccountSchema } from './api-schema'
import { AtlassianApiError, atlassianRequest, mintAtlassianToken } from './client'
import { readAtlassianIntegration, updateAtlassianConfig } from './store'
import { atlassianDefinition } from './definition'

async function verify(input: unknown) {
  const credentials = atlassianSetupInputSchema.parse(input)
  let step = 'mint a token. Check the OAuth client ID and secret'
  try {
    const token = await mintAtlassianToken(credentials)
    const granted = new Set(token.scope?.split(' '))
    const missing = ATLASSIAN_SCOPES.filter(scope => !granted.has(scope))
    if (missing.length) throw new IntegrationSetupError(`Create a credential that also has these scopes: ${missing.join(', ')}.`)
    step = 'resolve the site. Check the site hostname'
    const { cloudId } = await atlassianRequest(`https://${credentials.site}/_edge/tenant_info`, atlassianTenantSchema)
    step = 'read the Jira identity. Check the Jira User access'
    const identity = await atlassianRequest(`https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3/myself`, jiraAccountSchema, token.access_token)
    if (identity.accountType !== 'app') throw new IntegrationSetupError('Use a service account, not a personal Atlassian account.')
    step = 'list Atlassian MCP tools. Check the Rovo MCP scopes and organization access policy'
    const tools = integrationMcpToolsSchema.parse(await discoverTools(ATLASSIAN_MCP_URL, token.access_token, AbortSignal.timeout(20_000)))
    const missingTools = ATLASSIAN_REQUIRED_TOOLS.filter(name => !tools.some(tool => tool.name === name))
    if (missingTools.length) throw new IntegrationSetupError(`Atlassian MCP doesn’t offer ${missingTools.join(', ')}. Check the Rovo MCP scopes and organization access policy.`)
    return atlassianConfigSchema.parse({ ...credentials, cloudId,
      identity: { accountId: identity.accountId, displayName: identity.displayName ?? identity.accountId },
      authorizationVersion: randomUUID(), mcp: { available: true, checkedAt: Date.now(), tools } })
  } catch (error) {
    if (error instanceof IntegrationSetupError) throw error
    const unreachable = error instanceof AtlassianApiError || error instanceof McpDiscoveryError ? error.status >= 500 || [408, 429].includes(error.status)
      : error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError')
    throw new IntegrationSetupError(unreachable ? 'Couldn’t reach Atlassian. Try again.' : `Could not ${step}.`)
  }
}
export const atlassianSetup: IntegrationProviderSetup = {
  agentGuide: [
    'Default: the owner sets it up. Call request_integration_setup with provider atlassian and prefill {site} when known. Setup asks an Atlassian admin to create a service account with Jira User and Confluence User access and an OAuth 2.0 credential with the scopes it lists.',
    'Only when the user asks you to set it up yourself and gives you the credential: call add_agent_integration with config {site, clientId, clientSecret}.',
    'Jira assignments and mentions need webhooks: the last setup step shows the webhook URL, or later the owner selects Set up webhooks in the integration settings. The owner creates a webhook with that URL in Jira System → Webhooks, then pastes the secret Jira generates back into Gamut.',
  ].join('\n'),
  async prepare(input) { return { config: await verify(input), status: 'active' } },
}
export async function updateAtlassianSettings(record: AgentIntegrationRecord, input: unknown) {
  const { settings } = atlassianSettingsInputSchema.parse(input)
  if (!settings) return
  let reconnect = false
  if (settings.credentials) {
    const verified = await verify(settings.credentials)
    const saved = await updateAtlassianConfig(record.id, latest => {
      if (latest.identity.accountId !== verified.identity.accountId) throw new IntegrationSetupError('This is a different service account. Add a new integration instead.')
      if (latest.site !== verified.site && latest.relay) throw new IntegrationSetupError('Remove webhooks before changing the Jira site.')
      return { ...latest, ...verified, authorizationError: undefined }
    })
    await updateAgentIntegrationStatus(record.id, 'active', null, { config: JSON.stringify(saved), unlessPaused: true })
    reconnect = true
  }
  const { row, config } = await readAtlassianIntegration(record.id)
  // Provider registration must not initialize the relay and its runtime dependencies.
  const { setUpIntegrationWebhooks, removeIntegrationWebhooks } = await import('../../agent-integrations/relay-transport')
  if (settings.webhooks === true && !config.relay) {
    await setUpIntegrationWebhooks(row, atlassianDefinition, async relay => {
      await updateAtlassianConfig(row.id, latest => {
        if (latest.relay) throw new IntegrationSetupError('Webhooks are already set up')
        if (latest.site !== config.site) throw new IntegrationSetupError('Settings changed. Try again.')
        return { ...latest, relay, webhookSecret: undefined, webhookSecretStatus: undefined }
      })
    })
    reconnect = true
  } else if (settings.webhooks === false && config.relay) {
    await removeIntegrationWebhooks(row, async () => {
      await updateAtlassianConfig(row.id, latest => {
        if (latest.relay?.endpointId !== config.relay?.endpointId) throw new IntegrationSetupError('Settings changed. Try again.')
        return { ...latest, relay: undefined, webhookSecret: undefined, webhookSecretStatus: undefined }
      })
    })
    reconnect = true
  }
  const secret = settings.webhookSecret
  if (secret && settings.webhooks !== false) {
    const { config: current } = await readAtlassianIntegration(record.id)
    if (!current.relay) throw new IntegrationSetupError('Set up webhooks first.')
    await updateAtlassianConfig(row.id, latest => {
      if (latest.relay?.endpointId !== current.relay?.endpointId) throw new IntegrationSetupError('Settings changed. Try again.')
      return { ...latest, webhookSecret: secret, webhookSecretStatus: undefined }
    })
    reconnect = true
  }
  return { reconnect }
}
