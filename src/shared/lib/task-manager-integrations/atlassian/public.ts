import type { PublicAgentIntegration } from '../../agent-integrations/public'

export type PublicAtlassianIntegration = PublicAgentIntegration<{
  site: string; accountId: string; displayName: string; requireApproval: boolean
  webhook?: { url: string; secretSaved: boolean; status: 'verified' | 'rejected' | 'waiting' }
}>
export function isPublicAtlassianIntegration(integration: PublicAgentIntegration): integration is PublicAtlassianIntegration { return integration.provider === 'atlassian' }
