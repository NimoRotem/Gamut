/**
 * Agents search team skillsets first, then the configured Gamut Community catalog.
 *
 * Auth: the calling agent's proxy token (Bearer). Both routes act on the caller only.
 */
import { Hono } from 'hono'
import { z } from 'zod'
import { zValidator } from '@hono/zod-validator'
import { requireAgentCaller, type AgentCallerVariables } from '../middleware/agent-caller'
import { getSettings } from '@shared/lib/config/settings'
import { captureException } from '@shared/lib/error-reporting'
import { logAuditEvent } from '@shared/lib/services/audit-log-service'
import { matchSkills } from '@shared/lib/services/skill-search'
import {
  BACKGROUND_SKILLSET_REFRESH_MAX_AGE_MS,
  getDiscoverableSkills,
  installDiscoverableSkill,
  pullSkillsets,
} from '@shared/lib/services/skillset-service'
import { getSkillsetProvider } from '@shared/lib/skillset-provider'
import { DEFAULT_PUBLIC_SKILLSET } from '@shared/lib/skillset-provider/default-public-skillset'
import { RepoRelativePathSchema } from '@shared/lib/types/skillset-schema'

const MAX_RESULTS = 25

const searchBodySchema = z.object({
  query: z.string().max(200).optional(),
  source: z.enum(['team', 'community']).default('team'),
})

async function getAgentSkillsets(source: 'team' | 'community') {
  const skillsets = (await getSettings()).skillsets ?? []
  if (source === 'team') return skillsets.filter((ss) => getSkillsetProvider(ss.provider).holdsTeamSkills)

  // A public provider or the built-in ID alone can also point at a different repository.
  return skillsets.filter((ss) =>
    ss.provider === DEFAULT_PUBLIC_SKILLSET.provider &&
    ss.id === DEFAULT_PUBLIC_SKILLSET.id &&
    ss.url === DEFAULT_PUBLIC_SKILLSET.url
  )
}

const router = new Hono<{ Variables: AgentCallerVariables }>()
router.use('*', requireAgentCaller)

router.post('/search', zValidator('json', searchBodySchema), async (c) => {
  try {
    const callerSlug = c.get('callerSlug')
    const { query, source } = c.req.valid('json')
    const skillsets = await getAgentSkillsets(source)
    if (!skillsets.length) return c.json({ skills: [], total: 0 })
    // Pulls each skillset that was not refreshed lately, so the search sees what was published
    // since. Only the caches: the agent's installed skills are not reconciled on its own request.
    await pullSkillsets(skillsets, { maxAgeMs: BACKGROUND_SKILLSET_REFRESH_MAX_AGE_MS })
    const matches = matchSkills(await getDiscoverableSkills(callerSlug, skillsets), query)
    return c.json({ skills: matches.slice(0, MAX_RESULTS), total: matches.length })
  } catch (error) {
    captureException(error, { tags: { component: 'agent-skills', operation: 'search' } })
    return c.json({ error: 'Failed to search skills' }, 500)
  }
})

const installBodySchema = z.object({ skillsetId: z.string().min(1), skillPath: RepoRelativePathSchema.min(1) })

router.post('/install', zValidator('json', installBodySchema), async (c) => {
  try {
    const callerSlug = c.get('callerSlug')
    const { skillsetId, skillPath } = c.req.valid('json')
    // Resolve from current settings. Search results can outlive a removed catalog.
    const source = skillsetId === DEFAULT_PUBLIC_SKILLSET.id ? 'community' : 'team'
    const skillsets = await getAgentSkillsets(source)
    const installed = skillsets.some((ss) => ss.id === skillsetId)
      ? await installDiscoverableSkill(callerSlug, skillsets, skillsetId, skillPath)
      : null
    if (!installed) {
      return c.json({ error: 'No such skill to install: the skill is unavailable, or this agent already has it' }, 404)
    }
    await logAuditEvent({
      object: 'skill',
      objectId: `${callerSlug}/${skillPath}`,
      action: 'created',
      details: { skillsetId, skillName: installed.name, by: 'agent', agentSlug: callerSlug },
    })
    return c.json(installed)
  } catch (error) {
    captureException(error, { tags: { component: 'agent-skills', operation: 'install' } })
    return c.json({ error: error instanceof Error ? error.message : 'Failed to install skill' }, 500)
  }
})

export default router
