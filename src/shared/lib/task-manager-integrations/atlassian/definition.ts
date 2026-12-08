import type { AgentIntegrationDefinition } from '../../agent-integrations/types'

export const atlassianDefinition: AgentIntegrationDefinition = {
  provider: 'atlassian', name: 'Atlassian (Jira + Confluence)', family: 'task-manager', managementAccess: 'owner',
  capabilities: ['issue_sessions', 'mentions', 'mcp'], settings: [],
  setup: { kind: 'credentials', credentialFields: ['site', 'clientId', 'clientSecret'] },
  // 'direct' means tools only: Jira has no live inbound channel, so events arrive only through the relay.
  transports: ['direct', 'relay'],
}
