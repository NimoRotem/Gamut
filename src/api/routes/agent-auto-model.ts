import { Hono } from 'hono'
import { getCurrentUserId } from '@shared/lib/auth/config'
import { isAuthMode } from '@shared/lib/auth/mode'
import { suggestModelTier } from '@shared/lib/auto-model/suggest-tier'
import { suggestModelTierSchema } from '@shared/lib/auto-model/suggest-tier-schema'
import { getSettings } from '@shared/lib/config/settings'
import { connectionAutoGuidance } from '@shared/lib/llm-provider/connections'
import { isExperimentEnabled } from '@shared/lib/services/user-settings-service'
import { listAgentSkillNames } from '@shared/lib/skills'
import { AgentUser, getResolvedAgent } from '../middleware/auth'

export const agentAutoModelRoutes = new Hono()

// POST /api/agents/:id/suggest-model-tier - The tier of model the message being
// written to this agent needs. The composer maps it to a model of its connection,
// whose guidance is followed when the request names it and the person can use it.
agentAutoModelRoutes.post('/:id/suggest-model-tier', AgentUser(), async (c) => {
  if (!(await isExperimentEnabled(getCurrentUserId(c), 'auto-model'))) return c.json({ error: 'Not found' }, 404)
  const parsed = suggestModelTierSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'Invalid message' }, 400)
  const agent = getResolvedAgent(c)
  const { llmProviderId } = parsed.data
  const viewer = { userId: isAuthMode() ? getCurrentUserId(c) : null, admin: false }
  const [skills, guidance] = await Promise.all([
    listAgentSkillNames(agent),
    llmProviderId ? getSettings().then((settings) => connectionAutoGuidance(llmProviderId, viewer, settings)) : null,
  ])
  return c.json({ tier: await suggestModelTier(parsed.data, { name: agent.name, description: agent.description, skills }, guidance) })
})
