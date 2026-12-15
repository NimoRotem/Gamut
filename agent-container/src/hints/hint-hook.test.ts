import { describe, it, expect } from 'vitest'
import type { HookInput } from '@anthropic-ai/claude-agent-sdk'
import { createHintHookMatchers, createHintsHook, wrapHintContentInNameTag } from './hint-hook'
import type { Hint } from './hint-schema'

const options = { signal: new AbortController().signal }

function bash(event: 'PreToolUse' | 'PostToolUse', command: unknown): HookInput {
  return { hook_event_name: event, tool_name: 'Bash', tool_input: { command } } as HookInput
}

function shown(additionalContext: string) {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext } }
}

/** The exact text the agent sees for one hint. Written out here, not imported, so these tests pin the format transcript analysis parses. */
function tagged(name: string, body: string): string {
  return `<hint name="${name}">\n${body}\n</hint>`
}

function hint(name: string, content: string, triggers: Hint['triggers'], repeat: Hint['repeat'] = 'always'): Hint {
  return { name, description: `${name} hint`, content, triggers, repeat }
}

describe('createHintsHook', () => {
  const hook = createHintsHook([
    hint('a', 'First', [{ event: 'PreToolUse', tool: 'Bash', input: { command: 'sleep *' } }, { event: 'PreToolUse', tool: 'Bash' }]),
    hint('b', 'Second', [{ event: 'PreToolUse', tool: 'Bash' }]),
    hint('c', 'Third', [{ event: 'PostToolUse', tool: 'Bash' }]),
  ], () => 1)

  it('adds every matched hint once, even when several triggers match', async () => {
    await expect(hook(bash('PreToolUse', 'sleep 300'), 'tool-1', options)).resolves.toEqual({
      hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: `${tagged('a', 'First')}\n\n${tagged('b', 'Second')}` },
    })
    await expect(hook(bash('PostToolUse', 'ls'), 'tool-1', options)).resolves.toEqual({
      hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: tagged('c', 'Third') },
    })
  })

  it('shows a once hint only the first time it matches, per hook', async () => {
    const hints = [hint('sleep', 'No sleep', [{ event: 'PreToolUse', tool: 'Bash', input: { command: 'sleep *' } }], 'once')]
    let turn = 1
    const sessionA = createHintsHook(hints, () => turn)
    const sessionB = createHintsHook(hints, () => turn)
    await expect(sessionA(bash('PreToolUse', 'sleep 30'), 'tool-1', options)).resolves.toEqual(shown(tagged('sleep', 'No sleep')))
    await expect(sessionA(bash('PreToolUse', 'sleep 30'), 'tool-2', options)).resolves.toEqual({})
    turn = 2
    await expect(sessionA(bash('PreToolUse', 'sleep 30'), 'tool-3', options)).resolves.toEqual({})
    await expect(sessionB(bash('PreToolUse', 'sleep 30'), 'tool-1', options)).resolves.toEqual(shown(tagged('sleep', 'No sleep')))
  })

  it('shows a turn hint once per user message', async () => {
    let turn = 1
    const hook = createHintsHook([hint('sleep', 'No sleep', [{ event: 'PreToolUse', tool: 'Bash', input: { command: 'sleep *' } }], 'turn')], () => turn)
    await expect(hook(bash('PreToolUse', 'sleep 30'), 'tool-1', options)).resolves.toEqual(shown(tagged('sleep', 'No sleep')))
    await expect(hook(bash('PreToolUse', 'sleep 30'), 'tool-2', options)).resolves.toEqual({})
    turn = 2
    await expect(hook(bash('PreToolUse', 'sleep 30'), 'tool-3', options)).resolves.toEqual(shown(tagged('sleep', 'No sleep')))
    await expect(hook(bash('PreToolUse', 'sleep 30'), 'tool-4', options)).resolves.toEqual({})
  })

  describe('after', () => {
    const shownAfter = { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: tagged('script-it', 'Write a script.') } }
    const scriptIt = (repeat: Hint['repeat']): Hint => ({
      ...hint('script-it', 'Write a script.', [{ event: 'PostToolUse', tool: '@connected-mcp' }], repeat), after: 3,
    })
    const mcp = (tool_name: string, source = 'dynamic', agent_id?: string) =>
      ({ hook_event_name: 'PostToolUse', tool_name, tool_input: {}, mcp_server: { name: 'x', source }, agent_id }) as HookInput
    const runner = (hook: ReturnType<typeof createHintsHook>) => async (count: number, input: HookInput) => {
      const results = []
      for (let i = 0; i < count; i++) results.push(await hook(input, `tool-${i}`, options))
      return results
    }

    it('fires on the Nth match, whichever connected tools they were, and then per repeat', async () => {
      const hook = createHintsHook([scriptIt('once')], () => 1)
      const run = runner(hook)
      expect(await run(1, mcp('mcp__linear__list_issues'))).toEqual([{}])
      expect(await run(4, mcp('mcp__linear__get_issue'))).toEqual([{}, shownAfter, {}, {}])
    })

    it('starts again at each user message', async () => {
      let turn = 1
      const run = runner(createHintsHook([scriptIt('turn')], () => turn))
      expect(await run(2, mcp('mcp__linear__get_issue'))).toEqual([{}, {}])
      turn = 2
      expect(await run(4, mcp('mcp__linear__get_issue'))).toEqual([{}, {}, shownAfter, {}])
    })

    it('counts each subagent on its own', async () => {
      const run = runner(createHintsHook([scriptIt('once')], () => 1))
      expect(await run(2, mcp('mcp__linear__get_issue'))).toEqual([{}, {}])
      expect(await run(2, mcp('mcp__linear__get_issue', 'dynamic', 'sub-1'))).toEqual([{}, {}])
      expect(await run(1, mcp('mcp__linear__get_issue', 'dynamic', 'sub-1'))).toEqual([shownAfter])
    })

    it('does not count tools of built-in servers, or other tools', async () => {
      const run = runner(createHintsHook([scriptIt('once')], () => 1))
      expect(await run(5, mcp('mcp__browser__browser_click', 'sdk'))).toEqual([{}, {}, {}, {}, {}])
      expect(await run(5, bash('PostToolUse', 'ls'))).toEqual([{}, {}, {}, {}, {}])
    })

    it('asks the CLI for every MCP tool, next to the tools other hints name', () => {
      const { PostToolUse } = createHintHookMatchers([scriptIt('once'), hint('b', 'B', [{ event: 'PostToolUse', tool: 'Bash' }])], () => 1)
      const matcher = new RegExp(PostToolUse[0].matcher!)
      expect(['mcp__linear__get_issue', 'Bash'].every((name) => matcher.test(name))).toBe(true)
      expect(['Read', 'BashOutput', 'mcp__'].some((name) => matcher.test(name))).toBe(false)
    })
  })

  describe('deny', () => {
    const rmRoot = { event: 'PreToolUse', tool: 'Bash', input: { command: 'rm -rf /' } } as const
    const denied = (reason: string) => ({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
    })

    it('refuses every matching call with repeat always', async () => {
      const hook = createHintsHook([{ ...hint('no-rm-root', 'Never delete the root folder.', [rmRoot], 'always'), deny: true }], () => 1)
      await expect(hook(bash('PreToolUse', 'rm -rf /'), 'tool-1', options)).resolves.toEqual(denied(tagged('no-rm-root', 'Never delete the root folder.')))
      await expect(hook(bash('PreToolUse', 'rm -rf /'), 'tool-2', options)).resolves.toEqual(denied(tagged('no-rm-root', 'Never delete the root folder.')))
      await expect(hook(bash('PreToolUse', 'ls'), 'tool-3', options)).resolves.toEqual({})
    })

    it('refuses the first matching call per user message with repeat turn, and lets the retry run', async () => {
      let turn = 1
      const hook = createHintsHook([{ ...hint('check-first', 'Check the target first.', [rmRoot], 'turn'), deny: true }], () => turn)
      await expect(hook(bash('PreToolUse', 'rm -rf /'), 'tool-1', options)).resolves.toEqual(denied(tagged('check-first', 'Check the target first.')))
      await expect(hook(bash('PreToolUse', 'rm -rf /'), 'tool-2', options)).resolves.toEqual({})
      turn = 2
      await expect(hook(bash('PreToolUse', 'rm -rf /'), 'tool-3', options)).resolves.toEqual(denied(tagged('check-first', 'Check the target first.')))
    })

    it('refuses only the first matching call per session with repeat once', async () => {
      let turn = 1
      const hints = [{ ...hint('check-first', 'Check the target first.', [rmRoot], 'once'), deny: true }]
      const sessionA = createHintsHook(hints, () => turn)
      const sessionB = createHintsHook(hints, () => turn)
      await expect(sessionA(bash('PreToolUse', 'rm -rf /'), 'tool-1', options)).resolves.toEqual(denied(tagged('check-first', 'Check the target first.')))
      turn = 2
      await expect(sessionA(bash('PreToolUse', 'rm -rf /'), 'tool-2', options)).resolves.toEqual({})
      await expect(sessionB(bash('PreToolUse', 'rm -rf /'), 'tool-1', options)).resolves.toEqual(denied(tagged('check-first', 'Check the target first.')))
    })

    it('puts every hint that fires in the reason', async () => {
      const hook = createHintsHook([
        { ...hint('no-rm-root', 'Never delete the root folder.', [rmRoot]), deny: true },
        hint('any-bash', 'Plain hint.', [{ event: 'PreToolUse', tool: 'Bash' }]),
      ], () => 1)
      await expect(hook(bash('PreToolUse', 'rm -rf /'), 'tool-1', options)).resolves.toEqual(denied(`${tagged('no-rm-root', 'Never delete the root folder.')}\n\n${tagged('any-bash', 'Plain hint.')}`))
      await expect(hook(bash('PreToolUse', 'ls'), 'tool-2', options)).resolves.toEqual(shown(tagged('any-bash', 'Plain hint.')))
    })
  })

  it('returns nothing when no hint matches', async () => {
    const read = { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} } as HookInput
    await expect(hook(read, 'tool-1', options)).resolves.toEqual({})
  })
})

describe('wrapHintContentInNameTag', () => {
  it('wraps the body in a hint tag that carries the name', () => {
    expect(wrapHintContentInNameTag(hint('uv-run-env-file', 'Use --env-file.', [{ event: 'PreToolUse', tool: 'Bash' }]))).toBe(
      '<hint name="uv-run-env-file">\nUse --env-file.\n</hint>',
    )
  })
})

describe('createHintHookMatchers', () => {
  it('registers nothing when there are no hints', () => {
    expect(createHintHookMatchers([], () => 1)).toEqual({ UserPromptSubmit: [], PreToolUse: [], PostToolUse: [] })
  })

  it('limits each tool event to the exact tools its hints name', () => {
    const matchers = createHintHookMatchers([
      hint('a', 'First', [{ event: 'PreToolUse', tool: 'Bash', input: { command: 'sleep *' } }, { event: 'PreToolUse', tool: 'Bash' }]),
      hint('b', 'Second', [{ event: 'PreToolUse', tool: 'mcp__slack__send_message' }]),
    ], () => 1)
    expect(matchers.UserPromptSubmit).toEqual([])
    expect(matchers.PostToolUse).toEqual([])
    expect(matchers.PreToolUse).toHaveLength(1)
    const regex = new RegExp(matchers.PreToolUse[0].matcher!)
    expect(['Bash', 'mcp__slack__send_message'].every((name) => regex.test(name))).toBe(true)
    expect(['BashOutput', 'Read', 'mcp__slack__send_messages'].some((name) => regex.test(name))).toBe(false)
  })

  it('registers UserPromptSubmit without a matcher when a hint uses it', () => {
    const matchers = createHintHookMatchers([hint('a', 'First', [{ event: 'UserPromptSubmit', prompt: 'deploy' }])], () => 1)
    expect(matchers.UserPromptSubmit).toHaveLength(1)
    expect(matchers.UserPromptSubmit[0].matcher).toBeUndefined()
  })
})
