import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { AgentAdmin, AgentRead, getAgentId, getResolvedAgent } from '../middleware/auth'
import { getCurrentUserId } from '@shared/lib/auth/config'
import { agents, containerHost } from '@shared/lib/agent-actor'
import { getSettings, type AppSettings } from '@shared/lib/config/settings'
import { DEFAULT_RESOURCE_LEVEL_ID, resolveResourceLevel, type AgentResourceLevelResponse } from '@shared/lib/container/resource-levels'
import { logAuditEvent } from '@shared/lib/services/audit-log-service'

async function resourceLevelResponse(slug: string, settings: AppSettings): Promise<AgentResourceLevelResponse> {
  const { levels } = await containerHost.describeResourceLevels(settings)
  const levelId = levels.length ? resolveResourceLevel(levels, await agents.resourceLevel(slug)).id : DEFAULT_RESOURCE_LEVEL_ID
  return { levelId, levels }
}

// Mounted after Authenticated() and ResolveAgent() in the agent router.
const agentResourceLevel = new Hono()
  .get('/', AgentRead(), async (c) => c.json(await resourceLevelResponse(getAgentId(c), await getSettings())))
  .put('/', AgentAdmin(), zValidator('json', z.object({ levelId: z.string().min(1).max(64) })), async (c) => {
    const slug = getAgentId(c)
    const { levelId } = c.req.valid('json')
    const settings = await getSettings()
    const levels = containerHost.resourceLevels(settings)
    // Only a level the configured runtime lists can be picked.
    if (!levels.some((level) => level.id === levelId)) {
      return c.json({ error: 'Unknown resource level' }, 400)
    }
    const picked = levelId === DEFAULT_RESOURCE_LEVEL_ID ? null : levelId
    if (picked !== await agents.resourceLevel(slug)) await agents.setResourceLevel(slug, picked)
    // A running container keeps the limits it started with until it restarts. It is marked stale
    // after the save, so a start in between comes up stale too, and on every PUT, so a retry
    // finishes a change whose invalidate failed after the save.
    await getResolvedAgent(c).container.invalidate()
    await logAuditEvent({ userId: getCurrentUserId(c), object: 'agent', objectId: slug, action: 'updated', details: { fields: ['resourceLevel'] } })
    return c.json(await resourceLevelResponse(slug, settings))
  })

export default agentResourceLevel
