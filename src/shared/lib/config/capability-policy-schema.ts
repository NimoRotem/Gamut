import { z } from 'zod'

/**
 * Three-tier launch policy for the agent's delegation capabilities:
 * - allow: launches run without asking
 * - review: each launch pauses on an approval card until the user decides
 * - block: the capability is removed from the session (tools + prompt)
 */
export const capabilityPolicySchema = z.enum(['allow', 'review', 'block'])
export type CapabilityPolicy = z.infer<typeof capabilityPolicySchema>

export const agentCapabilitySettingsSchema = z.object({
  subagents: capabilityPolicySchema,
  workflows: capabilityPolicySchema,
})
export type AgentCapabilitySettings = z.infer<typeof agentCapabilitySettingsSchema>

/** Partial patch shape accepted by PUT /settings. */
export const agentCapabilitySettingsPatchSchema = agentCapabilitySettingsSchema.partial()

/** Response of the container's GET /sessions/:id/capability-grants. */
export const sessionCapabilityGrantsResponseSchema = z.object({
  grants: z.array(z.enum(['subagents', 'workflows'])),
})

// Subagents default open (they are core to browsing/dashboards and cheap-tier
// delegation); workflows default to review (a single launch can fan out into
// dozens of agents).
export const DEFAULT_AGENT_CAPABILITIES: AgentCapabilitySettings = {
  subagents: 'allow',
  workflows: 'review',
}

/** One agent's overrides; a missing key follows the global policy. */
export const agentCapabilityOverrideSchema = agentCapabilitySettingsSchema.partial()
export type AgentCapabilityOverride = z.infer<typeof agentCapabilityOverrideSchema>

/** PUT /api/agents/:id/capabilities body: a policy sets the override, null clears it. */
export const agentCapabilityOverridePatchSchema = z.object({
  subagents: capabilityPolicySchema.nullable(),
  workflows: capabilityPolicySchema.nullable(),
}).partial().strict()
export type AgentCapabilityOverridePatch = z.infer<typeof agentCapabilityOverridePatchSchema>

interface CapabilitySettingsSource {
  agentCapabilities?: AgentCapabilitySettings
  agentCapabilityOverrides?: Record<string, AgentCapabilityOverride>
}

export function resolveAgentCapabilities(settings: CapabilitySettingsSource, agentSlug: string): AgentCapabilitySettings {
  const global = settings.agentCapabilities ?? DEFAULT_AGENT_CAPABILITIES
  const override = Object.hasOwn(settings.agentCapabilityOverrides ?? {}, agentSlug)
    ? settings.agentCapabilityOverrides![agentSlug]
    : undefined
  return {
    subagents: override?.subagents ?? global.subagents,
    workflows: override?.workflows ?? global.workflows,
  }
}
