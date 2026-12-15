import type { PublicAgentIntegration } from '../../agent-integrations/public'

export type PublicGitHubIntegration = PublicAgentIntegration<{
  organization?: string
  account?: string
  botLogin?: string
  appName?: string
  appUrl?: string
  installRequested?: boolean
}>
export function isPublicGitHubIntegration(integration: PublicAgentIntegration): integration is PublicGitHubIntegration { return integration.provider === 'github' }
