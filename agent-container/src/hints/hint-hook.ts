import type { HookCallback, HookCallbackMatcher, HookInput, HookJSONOutput } from '@anthropic-ai/claude-agent-sdk'
import { compileTrigger, escapeRegExp, type HintEventInput } from './hint-matchers'
import { CONNECTED_MCP_TOOL, type Hint, type HintEvent } from './hint-schema'

function toHintEventInput(input: HookInput): HintEventInput | undefined {
  switch (input.hook_event_name) {
    case 'UserPromptSubmit':
      return { event: input.hook_event_name, prompt: input.prompt }
    case 'PreToolUse':
    case 'PostToolUse':
      return {
        event: input.hook_event_name,
        toolName: input.tool_name,
        toolInput: input.tool_input,
        // Built-in servers run in this process (`sdk`). The connected ones are
        // the only servers given to the CLI by address.
        connectedMcp: input.mcp_server?.source === 'dynamic',
      }
    default:
      return undefined
  }
}

/**
 * What the agent sees for one fired hint, and so what the transcript records. The name lets
 * transcript analysis tell hints apart from other injected context and from each other; the
 * version is derived there by hashing the recorded body. Safe without escaping: names are
 * kebab-case (hint-schema.ts) and bodies can't contain `</hint>` (hint-loader.ts).
 */
export function wrapHintContentInNameTag(hint: Hint): string {
  return `<hint name="${hint.name}">\n${hint.content}\n</hint>`
}

/** Counts a hint's matches for its `after`: whether this one is far enough into the user message to fire. */
export function createMatchCounter(): (hint: Hint, turn: number, agentId?: string) => boolean {
  const counts = new Map<string, { turn: number; matches: number }>()
  return (hint, turn, agentId = '') => {
    if (!hint.after) return true
    const key = `${hint.name} ${agentId}`
    const last = counts.get(key)
    const matches = last?.turn === turn ? last.matches + 1 : 1
    counts.set(key, { turn, matches })
    return matches >= hint.after
  }
}

/**
 * One hook for UserPromptSubmit, PreToolUse and PostToolUse. Adds every hint that
 * fires (per `after` and `repeat`), tagged with its name, as additional context. If one of them
 * has `deny`, the tool call is refused instead, with the tagged hints as the reason.
 * Each hook keeps its own record of fired hints, so create one per session. `currentTurn`
 * returns the session's user-message count.
 */
export function createHintsHook(hints: Hint[], currentTurn: () => number): HookCallback {
  const compiled = hints.map((hint) => ({ hint, triggers: hint.triggers.map(compileTrigger) }))
  const lastShownTurn = new Map<string, number>()
  const countedEnough = createMatchCounter()
  const canShow = (hint: Hint, turn: number): boolean => {
    if (hint.repeat === 'always' || !lastShownTurn.has(hint.name)) return true
    return hint.repeat === 'turn' && lastShownTurn.get(hint.name) !== turn
  }
  return async (input): Promise<HookJSONOutput> => {
    const event = toHintEventInput(input)
    if (!event) return {}
    const turn = currentTurn()
    const matched = compiled
      .filter(({ hint }) => canShow(hint, turn))
      .filter(({ triggers }) => triggers.some((matches) => matches(event)))
      .filter(({ hint }) => countedEnough(hint, turn, input.agent_id))
      .map(({ hint }) => hint)
    if (matched.length === 0) return {}
    for (const hint of matched) lastShownTurn.set(hint.name, turn)
    const content = matched.map(wrapHintContentInNameTag).join('\n\n')
    // The schema allows deny only on PreToolUse triggers.
    if (matched.some((hint) => hint.deny)) {
      return { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: content } }
    }
    return {
      hookSpecificOutput: { hookEventName: event.event, additionalContext: content },
    }
  }
}

/**
 * SDK hook entries per event. A tool event only gets an entry whose matcher
 * lists the tools some hint names, so other tool calls skip the callback.
 */
export function createHintHookMatchers(hints: Hint[], currentTurn: () => number): Record<HintEvent, HookCallbackMatcher[]> {
  const hook = createHintsHook(hints, currentTurn)
  const triggers = hints.flatMap((hint) => hint.triggers)
  const forTools = (event: 'PreToolUse' | 'PostToolUse'): HookCallbackMatcher[] => {
    const toolNames = [...new Set(triggers.flatMap((t) => (t.event === event ? [t.tool] : [])))]
    if (toolNames.length === 0) return []
    const patterns = toolNames.map((name) => (name === CONNECTED_MCP_TOOL ? 'mcp__.+' : escapeRegExp(name)))
    return [{ matcher: `^(${patterns.join('|')})$`, hooks: [hook] }]
  }
  return {
    UserPromptSubmit: triggers.some((t) => t.event === 'UserPromptSubmit') ? [{ hooks: [hook] }] : [],
    PreToolUse: forTools('PreToolUse'),
    PostToolUse: forTools('PostToolUse'),
  }
}
