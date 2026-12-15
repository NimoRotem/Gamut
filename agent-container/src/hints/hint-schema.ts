import { z } from 'zod'

export const HINT_EVENTS = ['UserPromptSubmit', 'PreToolUse', 'PostToolUse'] as const
export type HintEvent = (typeof HINT_EVENTS)[number]

/** As a trigger's `tool`: any tool of a connected MCP server, not of the ones built into the container. */
export const CONNECTED_MCP_TOOL = '@connected-mcp'

/** tool_input field name → glob. `*` matches anything; see hint-matchers.ts. */
const fieldGlobsSchema = z.record(z.string().min(1), z.string().min(1, 'Glob must not be empty'))

// Strict so a misspelled key (e.g. `inputs`) fails loudly instead of matching every call.
const toolTriggerSchema = z
  .object({
    event: z.enum(['PreToolUse', 'PostToolUse']),
    tool: z
      .string()
      .min(1, 'Tool name is required')
      .refine((tool) => !tool.startsWith('@') || tool === CONNECTED_MCP_TOOL, `The only group of tools is ${CONNECTED_MCP_TOOL}`),
    /** Every field must match its glob. */
    input: fieldGlobsSchema.optional(),
    /** A Bash part (or whole value) that also matches its glob here doesn't count. Fields must appear in `input`. */
    input_not: fieldGlobsSchema.optional(),
  })
  .strict()
  .refine((t) => Object.keys(t.input_not ?? {}).every((field) => field in (t.input ?? {})), {
    message: 'Every input_not field must also be in input',
    path: ['input_not'],
  })

const promptTriggerSchema = z
  .object({
    event: z.literal('UserPromptSubmit'),
    /** Case-insensitive regular expression on the prompt text. */
    prompt: z.string().min(1, 'Prompt pattern is required'),
  })
  .strict()

export const hintTriggerSchema = z.discriminatedUnion('event', [toolTriggerSchema, promptTriggerSchema])

export const hintFrontmatterSchema = z
  .object({
    // Kebab-case so the name is always a safe attribute value in <hint name="…"> (hint-hook.ts).
    name: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'Hint name must be kebab-case (e.g. uv-run-env-file)'),
    description: z.string().min(1, 'Hint description is required'),
    triggers: z.array(hintTriggerSchema).min(1, 'Hint needs at least one trigger'),
    /** `turn`: first match per user message. `once`: first match per session. `always`: every match. */
    repeat: z.enum(['turn', 'once', 'always']).default('turn'),
    /** Fire only from this match on, counted from each user message, and separately in each subagent. Unset: the first. */
    after: z.number().int().min(2).optional(),
    /** When the hint fires (per `repeat`), refuse the call with the body as the reason instead of adding it as context. */
    deny: z.boolean().optional(),
    /** Load the hint only where this is available. `platform`: platform services are on (PLATFORM_AUTH_ACTIVE). */
    requires: z.enum(['platform']).optional(),
  })
  .refine((hint) => !hint.deny || hint.triggers.every((t) => t.event === 'PreToolUse'), {
    message: 'A deny hint can only have PreToolUse triggers',
    path: ['deny'],
  })
  .refine((hint) => !hint.after || hint.triggers.every((t) => t.event !== 'UserPromptSubmit'), {
    message: 'A hint with after can only have tool triggers: a user message is one prompt',
    path: ['after'],
  })

export type HintTrigger = z.infer<typeof hintTriggerSchema>
export type HintToolTrigger = z.infer<typeof toolTriggerSchema>
export type Hint = z.output<typeof hintFrontmatterSchema> & { content: string }
