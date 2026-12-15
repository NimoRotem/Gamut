import { Hono, type Context } from 'hono'
import { agents } from '@shared/lib/agent-actor'
import { getCurrentUserId } from '@shared/lib/auth/config'
import { suggestAgent, suggestMessageAgentSchema, type AgentCandidate, type AgentTask } from '@shared/lib/auto-agent/suggest-agent'
import { isExperimentEnabled } from '@shared/lib/services/user-settings-service'
import { Authenticated, canUseAgent } from '../middleware/auth'

/**
 * The agent that clearly fits a task, as a response gives it: `null` when none
 * does. The pick is applied unasked, so it is never an agent the person may
 * read but not start.
 */
export async function agentSuggestion(c: Context, task: AgentTask): Promise<{ agentSlug: string } | null> {
  const all = await agents.list()
  const usable = await Promise.all(all.map((agent) => canUseAgent(c, agent.slug)))
  const candidates = await Promise.all(all.filter((_, i) => usable[i]).map(async (agent): Promise<AgentCandidate> => ({
    slug: agent.slug,
    name: agent.name,
    description: agent.description,
    lastActivityAt: (await agent.sessions.summary()).lastActivityAt,
  })))
  const agentSlug = await suggestAgent(task, candidates)
  return agentSlug ? { agentSlug } : null
}

const agentSuggestionRouter = new Hono()

agentSuggestionRouter.use('*', Authenticated())

// POST /api/agent-suggestion — the agent for the message being written in quick dispatch.
agentSuggestionRouter.post('/', async (c) => {
  if (!(await isExperimentEnabled(getCurrentUserId(c), 'dispatch-auto-agent'))) return c.json({ error: 'Not found' }, 404)
  const parsed = suggestMessageAgentSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'Invalid message' }, 400)
  return c.json({ suggestion: await agentSuggestion(c, parsed.data) })
})

export default agentSuggestionRouter
