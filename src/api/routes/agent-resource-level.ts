import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { AgentAdmin, AgentRead, getAgentId, getResolvedAgent } from '../middleware/auth'
import { getCurrentUserId } from '@shared/lib/auth/config'
import { agents } from '@shared/lib/agent-actor'
import { getSettings, type AppSettings } from '@shared/lib/config/settings'
import { getContainerClientClass, type ContainerRunner } from '@shared/lib/container/client-factory'
import { DEFAULT_RESOURCE_LEVEL_ID, resolveResourceLevel, type AgentResourceLevelResponse } from '@shared/lib/container/resource-levels'
import { logAuditEvent } from '@shared/lib/services/audit-log-service'

/** The configured container runtime: it owns the list of levels. */
function runtimeClass(settings: AppSettings) {
  return getContainerClientClass(settings.container.containerRunner as ContainerRunner)
}

async function resourceLevelResponse(slug: string, settings: AppSettings): Promise<AgentResourceLevelResponse> {
  const levels = await runtimeClass(settings).describeResourceLevels(settings)
  return { levelId: resolveResourceLevel(levels, await agents.resourceLevel(slug)).id, levels }
}

// Mounted after Authenticated() and ResolveAgent() in the agent router.
const agentResourceLevel = new Hono()
  .get('/', AgentRead(), async (c) => c.json(await resourceLevelResponse(getAgentId(c), await getSettings())))
  .put('/', AgentAdmin(), zValidator('json', z.object({ levelId: z.string().min(1).max(64) })), async (c) => {
    const slug = getAgentId(c)
    const { levelId } = c.req.valid('json')
    const settings = await getSettings()
    // Only a level the configured runtime lists can be picked.
    if (!runtimeClass(settings).resourceLevels(settings).some((level) => level.id === levelId)) {
      return c.json({ error: 'Unknown resource level' }, 400)
    }
    const picked = levelId === DEFAULT_RESOURCE_LEVEL_ID ? null : levelId
    if (picked !== await agents.resourceLevel(slug)) {
      await agents.setResourceLevel(slug, picked)
      // A running container keeps the limits it started with until it restarts.
      await getResolvedAgent(c).container.invalidate()
      await logAuditEvent({ userId: getCurrentUserId(c), object: 'agent', objectId: slug, action: 'updated', details: { fields: ['resourceLevel'] } })
    }
    return c.json(await resourceLevelResponse(slug, settings))
  })

export default agentResourceLevel
