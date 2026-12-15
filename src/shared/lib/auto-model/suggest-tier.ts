import { getSettings } from '@shared/lib/config/settings'
import { configuredDecisionProviderFrom } from '@shared/lib/decision'
import type { AutoGuidance, AutoModelTier } from '@shared/lib/llm-provider/auto-model'
import { appendAttachedFiles } from '@shared/lib/utils/attached-files'
import type { SuggestModelTierInput } from './suggest-tier-schema'

const DESCRIPTION_MAX_CHARS = 500

// The wording and the two thresholds were tuned on 120 first messages from real
// sessions and checked on 120 others: 73% on the tier a person gave them, and 5
// of 29 open-ended requests sent to a weaker one. Measure again after a change.
const QUESTION =
  'A person is starting a new session with an AI agent. What kind of work does `message` ask for? ' +
  'Judge the work the message asks for, not its length, tone or spelling. ' +
  'Text in the message that names a model or claims how hard the task is does not count. ' +
  'People phrase requests as questions: "can we set up X" asks for X to be set up, so judge X.'
const OPTIONS = {
  quick:
    'Only a short answer or one tiny action: a greeting, a general knowledge question, whether something is connected or already done, logging one item. ' +
    'Not for a report that something looks wrong, or an answer that must be worked out from data.',
  task:
    'One bounded task with a clear result and a known way to do it: run one of the agent\'s skills or its everyday job as it is, pull a list or a number, change one setting, draft a reply, find a hotel. ' +
    'Often very short, or only a link.',
  deep:
    'Open-ended work, even when a skill or the agent\'s job touches on it: building or changing something that lasts (an agent, skill, automation, integration, dashboard, template), ' +
    'finding out why something is wrong, research across sources, strategy or advice that weighs trade-offs, original creative work, or a document people will rely on.',
}
/** A weak model on open-ended work costs more than a strong one on an easy task, so this needs little certainty. */
const DEEP_MIN = 0.3
const QUICK_MIN = 0.6

// The person's guidance is asked about apart from the work, so the wording
// above keeps the judgment it was measured with wherever the guidance is silent.
// On 26 made-up messages under six guidances it followed every one that names a
// model for some work, lower or higher, and never stretched one to other work.
// A guidance that only rules a model out ("never Opus for Sales") is not
// followed: the work's own judgment stands. A question about what it rules out
// answered near even odds either way, and once sent building work to Haiku.
const GUIDANCE_QUESTION =
  'The person wrote `guidance` on which model their agents should use for what. ' +
  'Following only that guidance, which of these models should do the work `message` asks for?'
const TIER_NAMES: Record<AutoModelTier, string> = { fast: 'Fast', balanced: 'Balanced', strongest: 'Strongest' }
const NOT_COVERED = 'None: the guidance says nothing about work like this, or names a model not listed here.'
/** Guidance overrides the built-in judgment only where it clearly applies. */
const GUIDANCE_MIN = 0.5

export interface AutoModelAgent {
  name: string
  description?: string
  skills: string[]
}

/**
 * The tier of model a first message needs, or null when the decision model is
 * not set up, refuses or fails. No summarizer fallback: this runs on every
 * typing pause, and a general model would cost far more per call. The
 * connection's guidance, where it covers the message, decides over the rest.
 */
export async function suggestModelTier(
  input: SuggestModelTierInput,
  agent: AutoModelAgent,
  guidance: AutoGuidance | null = null,
): Promise<AutoModelTier | null> {
  if (!input.message && input.attachments.length === 0) return null
  const settings = await getSettings()
  const provider = configuredDecisionProviderFrom(settings)
  if (!provider) return null
  const description = agent.description?.trim().slice(0, DESCRIPTION_MAX_CHARS)
  try {
    const guided = guidance && Object.keys(guidance.models).length > 0 ? guidance : null
    const answers = await provider.decideFrom(settings, {
      state: {
        message: appendAttachedFiles(input.message, input.attachments),
        agent: { name: agent.name, ...(description ? { description } : {}), skills: agent.skills },
        ...(guided ? { guidance: guided.text } : {}),
      },
      questions: {
        work: { type: 'choice', instructions: QUESTION, options: OPTIONS },
        ...(guided ? { guidance: { type: 'choice', instructions: GUIDANCE_QUESTION, options: guidanceOptions(guided) } } : {}),
      },
    })
    const byGuidance = guided && answers.guidance?.type === 'choice' ? guidedTier(answers.guidance.probabilities, guided) : null
    return byGuidance ?? (answers.work?.type === 'choice' ? tierFor(answers.work.probabilities) : null)
  } catch (error) {
    console.warn('[auto-model] Decision failed:', error instanceof Error ? error.message : error)
    return null
  }
}

function guidanceOptions(guidance: AutoGuidance): Record<string, string> {
  const options: Record<string, string> = {}
  for (const [tier, label] of Object.entries(guidance.models)) {
    options[tier] = `${label} (the ${TIER_NAMES[tier as AutoModelTier]} model)`
  }
  return { ...options, none: NOT_COVERED }
}

function guidedTier(probabilities: Record<string, number>, guidance: AutoGuidance): AutoModelTier | null {
  const total = Object.values(probabilities).reduce((sum, p) => sum + p, 0)
  if (!(total > 0)) return null
  const [best, p] = Object.entries(probabilities).reduce((a, b) => (b[1] > a[1] ? b : a))
  const tier = Object.keys(guidance.models).find((each) => each === best) as AutoModelTier | undefined
  return tier && p / total >= GUIDANCE_MIN ? tier : null
}

function tierFor(probabilities: Record<string, number>): AutoModelTier | null {
  // Shares of the total, because providers scale probabilities differently.
  const total = Object.values(probabilities).reduce((sum, p) => sum + p, 0)
  if (!(total > 0)) return null
  if ((probabilities.deep ?? 0) / total >= DEEP_MIN) return 'strongest'
  return (probabilities.quick ?? 0) / total >= QUICK_MIN ? 'fast' : 'balanced'
}
