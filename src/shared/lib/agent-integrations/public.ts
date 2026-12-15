import type { AgentIntegrationSession } from '../db/schema'
import type { AgentIntegrationRecord } from './types'
import type { PublicProvisionedApp } from './provisioned-app'

/** Session fields returned to clients. Provider addresses and outstanding actions stay on the host. */
export type PublicIntegrationSession = Omit<AgentIntegrationSession, 'providerData'> & {
  isActive: boolean
  isAwaitingInput: boolean
}

export type IntegrationCapability = 'reset_conversation' | 'session_timeout' | 'tool_activity'

/** Inactivity before a new conversation starts, for a new integration that supports `session_timeout`. */
export const DEFAULT_SESSION_TIMEOUT_HOURS = 6

/** Credential-free fields shared by every integration family. */
export type PublicAgentIntegration<Settings extends object = object> = Pick<AgentIntegrationRecord,
  | 'id' | 'agentSlug' | 'provider' | 'name' | 'status' | 'errorMessage'
  | 'createdByUserId' | 'llmProviderId' | 'model' | 'effort' | 'speed' | 'createdAt' | 'updatedAt'
> & {
  /** Whether the provider's stored credentials validate. */
  hasCredentials: boolean
  /** Expiry of an in-progress external authorization; absent when settled. */
  authorizationPendingUntil?: number
  /** Opt-in refresh cadence for provider health on the detail page. */
  refreshIntervalMs?: number
  /** Each family explicitly selects its non-secret settings. */
  settings: Settings
  healthMessage?: string
  reconnectRequired?: boolean
  /** Has connected at least once, so missing credentials mean reconnect, not unfinished setup. */
  connectedBefore?: boolean
  capabilities?: readonly IntegrationCapability[]
  managementAccess?: 'user' | 'owner'
  /** The app a team directory created for this installation; absent for one set up by hand. */
  provisionedApp?: PublicProvisionedApp
}

/** Multi-step installations exist before the external app has been connected. */
export function channelSetupComplete(integration: PublicAgentIntegration): boolean {
  return integration.provisionedApp?.installed ?? integration.hasCredentials
}

/** A setup left halfway, which finishes in its setup steps. */
export function setupUnfinished(integration: PublicAgentIntegration): boolean {
  return !channelSetupComplete(integration) && !integration.connectedBefore
}

/** Missing capabilities only occurs with legacy chat API responses. */
export function integrationSupports(integration: PublicAgentIntegration, capability: IntegrationCapability): boolean {
  return integration.capabilities?.includes(capability) ?? true
}
