import { Hono } from 'hono'
import { z } from 'zod'
import { zValidator } from '@hono/zod-validator'
import { requireAgentCaller } from '../middleware/agent-caller'
import { decide } from '@shared/lib/decision/decide'

/**
 * The agent's own way to the decision model: hook scripts and other code in
 * its container call this route with the agent's proxy token (the
 * `decide.py` helper in `agent-container/bin`). The host answers with the
 * decision model chosen in settings, or the summarizer model when none is set
 * up, so the container never holds a provider key.
 */
type Variables = { callerSlug: string }
const xAgentDecide = new Hono<{ Variables: Variables }>()

xAgentDecide.use('*', requireAgentCaller)

export const MAX_STATE_CHARS = 20_000
export const MAX_QUESTIONS = 5

const instructions = z.string().trim().min(1).max(2_000)
const optionName = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/)

const questionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('yesno'), instructions }).strict(),
  z.object({
    type: z.literal('choice'),
    instructions,
    options: z.record(optionName, z.string().trim().min(1).max(500))
      .refine((options) => Object.keys(options).length >= 2 && Object.keys(options).length <= 20, 'Give 2 to 20 options.'),
  }).strict(),
  z.object({ type: z.literal('score'), instructions, levels: z.array(z.string().trim().min(1).max(200)).min(2).max(10) }).strict(),
])

const stateLength = (state: unknown) => (typeof state === 'string' ? state : JSON.stringify(state)).length

const decideSchema = z.object({
  state: z.union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown())])
    .refine((state) => stateLength(state) <= MAX_STATE_CHARS, `The state may be at most ${MAX_STATE_CHARS} characters.`),
  questions: z.record(optionName, questionSchema)
    .refine((questions) => Object.keys(questions).length >= 1 && Object.keys(questions).length <= MAX_QUESTIONS,
      `Ask 1 to ${MAX_QUESTIONS} questions.`),
}).strict()

// POST /api/x-agent/decide - answer the caller's questions about a state, with probabilities
xAgentDecide.post('/', zValidator('json', decideSchema), async (c) => {
  try {
    return c.json(await decide(c.req.valid('json')))
  } catch (error) {
    console.warn(`[x-agent-decide] no decision for ${c.get('callerSlug')}:`, error)
    return c.json({ error: 'Neither the decision model nor the summarizer model could answer.' }, 502)
  }
})

export default xAgentDecide
