import { z } from 'zod'
import { judgedText, SUGGEST_TIER_MAX_CHARS } from '@shared/lib/auto-model/suggest-tier-schema'
import { getSettings } from '@shared/lib/config/settings'
import { configuredDecisionProviderFrom } from '@shared/lib/decision'

/** Only the most recently used agents are offered, to keep the request inside every provider's limits. */
export const SUGGEST_AGENT_MAX_OPTIONS = 20
/**
 * The top agent must be this many times as likely as the next one. A ratio,
 * because providers scale probabilities differently: the scale cancels out.
 */
export const SUGGEST_AGENT_MIN_LEAD = 2
const DESCRIPTION_MAX_CHARS = 200

/** POST /api/agent-suggestion: a message being written that has no agent yet. The client sends the part that is judged. */
export const suggestMessageAgentSchema = z.object({ message: z.string().trim().min(1).max(SUGGEST_TIER_MAX_CHARS) }).strict()

/** What needs an agent: a todo on the board, or a message in quick dispatch. */
export type AgentTask = { todo: { title: string; description: string } } | { message: string }

export interface AgentCandidate {
  slug: string
  name: string
  description?: string
  lastActivityAt: Date | null
}

/**
 * The agent the decision model clearly prefers for this task, or null when no
 * agent leads the next one by SUGGEST_AGENT_MIN_LEAD, or the call is refused or fails.
 * No summarizer fallback: this runs on every typing pause, and a general model
 * would cost far more per call.
 */
export async function suggestAgent(task: AgentTask, agents: AgentCandidate[]): Promise<string | null> {
  const shortlist = [...agents]
    .sort((a, b) => (b.lastActivityAt?.getTime() ?? 0) - (a.lastActivityAt?.getTime() ?? 0))
    .slice(0, SUGGEST_AGENT_MAX_OPTIONS)
  if (shortlist.length === 0) return null
  const settings = await getSettings()
  const provider = configuredDecisionProviderFrom(settings)
  if (!provider) return null
  const options = Object.fromEntries(shortlist.map((agent) => [agent.slug, describe(agent)]))
  const { state, instructions } = 'todo' in task
    ? { state: { todo: { title: task.todo.title, description: task.todo.description } }, instructions: 'Which agent is best suited to do this todo?' }
    : { state: { message: judgedText(task.message) }, instructions: 'A person wrote `message` to hand to one of their agents. Which agent is best suited to do what it asks?' }
  try {
    const answers = await provider.decideFrom(settings, { state, questions: { agent: { type: 'choice', instructions, options } } })
    const answer = answers.agent
    if (answer?.type !== 'choice' || !Object.hasOwn(options, answer.choice)) return null
    const [top = 0, next = 0] = Object.values(answer.probabilities).sort((a, b) => b - a)
    return top > 0 && top >= next * SUGGEST_AGENT_MIN_LEAD ? answer.choice : null
  } catch (error) {
    console.warn('[auto-agent] Agent suggestion failed:', error instanceof Error ? error.message : error)
    return null
  }
}

function describe(agent: AgentCandidate): string {
  const description = agent.description?.trim().slice(0, DESCRIPTION_MAX_CHARS)
  return description ? `${agent.name}: ${description}` : agent.name
}
