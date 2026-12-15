import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { zValidator } from '@hono/zod-validator'
import { AgentAdmin, AgentRead, getAgentId } from '../middleware/auth'
import { getCurrentUserId } from '@shared/lib/auth/config'
import {
  agentCapabilityOverridePatchSchema,
  DEFAULT_AGENT_CAPABILITIES,
  resolveAgentCapabilities,
} from '@shared/lib/config/capability-policy-schema'
import { getSettings, updateAgentCapabilityOverride } from '@shared/lib/config/settings'
import { logAuditEvent } from '@shared/lib/services/audit-log-service'

// Mounted at /api/agents/:id/capabilities, where the agent router's
// Authenticated() and ResolveAgent() middleware already apply.
const agentCapabilities = new Hono()

agentCapabilities.get('/', AgentRead(), async (c) => {
  const slug = getAgentId(c)
  const settings = await getSettings()
  return c.json({
    global: settings.agentCapabilities ?? DEFAULT_AGENT_CAPABILITIES,
    override: settings.agentCapabilityOverrides?.[slug] ?? {},
    effective: resolveAgentCapabilities(settings, slug),
  })
})

// Owners and admins only: a member who may chat with the agent must not be
// able to lift a review or block someone else put on it.
agentCapabilities.put('/',
  AgentAdmin(),
  bodyLimit({ maxSize: 4 * 1024 }),
  zValidator('json', agentCapabilityOverridePatchSchema),
  async (c) => {
    const slug = getAgentId(c)
    const patch = c.req.valid('json')
    const override = await updateAgentCapabilityOverride(slug, patch)
    await logAuditEvent({
      userId: getCurrentUserId(c),
      object: 'policy',
      objectId: slug,
      action: 'updated',
      details: { type: 'capability', ...patch },
    })
    const settings = await getSettings()
    return c.json({
      global: settings.agentCapabilities ?? DEFAULT_AGENT_CAPABILITIES,
      override,
      effective: resolveAgentCapabilities(settings, slug),
    })
  },
)

export default agentCapabilities
