import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { describe, it, expect } from 'vitest'
import { loadHints, parseHint } from './hint-loader'

const file = (frontmatter: string, body = 'Body text') => `---\n${frontmatter}\n---\n${body}\n`
const valid = 'name: no-sleep\ndescription: Avoid sleeps\ntriggers:\n  - event: PreToolUse\n    tool: Bash\n    input:\n      command: sleep *'

describe('parseHint', () => {
  it('reads frontmatter and trims the body', () => {
    expect(parseHint('no-sleep.md', file(valid, '\nUse schedule_resume instead.\n'))).toEqual({
      name: 'no-sleep',
      description: 'Avoid sleeps',
      content: 'Use schedule_resume instead.',
      triggers: [{ event: 'PreToolUse', tool: 'Bash', input: { command: 'sleep *' } }],
      repeat: 'turn',
    })
  })

  it('requires the file name to equal the hint name', () => {
    expect(() => parseHint('other.md', file(valid))).toThrow('must be named "no-sleep.md"')
  })

  it('rejects an unknown event, a misspelled key, a prompt on a tool event and an empty body', () => {
    expect(() => parseHint('no-sleep.md', file(valid.replace('PreToolUse', 'Stop')))).toThrow()
    expect(() => parseHint('no-sleep.md', file(valid.replace('    input:', '    inputs:')))).toThrow()
    expect(() => parseHint('no-sleep.md', file(valid.replace('    tool: Bash', '    prompt: deploy')))).toThrow()
    expect(() => parseHint('no-sleep.md', file(valid, '   '))).toThrow('empty body')
  })

  // The name goes into <hint name="…"> unescaped (hint-hook.ts), so only kebab-case is allowed.
  it('requires a kebab-case name', () => {
    for (const name of ['No-Sleep', 'no_sleep', 'no--sleep', '-no-sleep', 'no-sleep-', 'no sleep', 'no"sleep']) {
      expect(() => parseHint(`${name}.md`, file(valid.replace('name: no-sleep', `name: '${name}'`)))).toThrow('kebab-case')
    }
    expect(parseHint('no-sleep-2.md', file(valid.replace('name: no-sleep', 'name: no-sleep-2'))).name).toBe('no-sleep-2')
  })

  // A closing tag in the body would end the <hint> block early for anything parsing transcripts.
  it('rejects a body containing </hint>', () => {
    expect(() => parseHint('no-sleep.md', file(valid, 'Before </hint> after'))).toThrow('must not contain "</hint>"')
    expect(parseHint('no-sleep.md', file(valid, 'Mentions <hint> without closing it')).content).toBe('Mentions <hint> without closing it')
  })

  it('reads requires and rejects an unknown value', () => {
    expect(parseHint('no-sleep.md', file(`${valid}\nrequires: platform`)).requires).toBe('platform')
    expect(() => parseHint('no-sleep.md', file(`${valid}\nrequires: desktop`))).toThrow()
  })

  it('reads after and allows it only on tool triggers', () => {
    expect(parseHint('no-sleep.md', file(`${valid}\nafter: 5`)).after).toBe(5)
    expect(() => parseHint('no-sleep.md', file(`${valid}\nafter: 1`))).toThrow()
    expect(() => parseHint('no-sleep.md', file('name: no-sleep\ndescription: d\ntriggers:\n  - event: UserPromptSubmit\n    prompt: hi\nafter: 5'))).toThrow('only have tool triggers')
  })

  it('reads the connected MCP tools as a tool and rejects any other group', () => {
    const on = (tool: string) => file(`name: no-sleep\ndescription: d\ntriggers:\n  - event: PostToolUse\n    tool: '${tool}'`)
    expect(parseHint('no-sleep.md', on('@connected-mcp')).triggers).toEqual([{ event: 'PostToolUse', tool: '@connected-mcp' }])
    expect(() => parseHint('no-sleep.md', on('@connected-mcps'))).toThrow('The only group of tools')
  })

  it('reads deny and allows it only on PreToolUse triggers', () => {
    expect(parseHint('no-sleep.md', file(`${valid}\ndeny: true`)).deny).toBe(true)
    expect(() => parseHint('no-sleep.md', file(`${valid}\ndeny: once`))).toThrow()
    expect(() => parseHint('no-sleep.md', file(`${valid.replace('PreToolUse', 'PostToolUse')}\ndeny: true`))).toThrow('only have PreToolUse triggers')
  })

  it('reads input_not and rejects a field missing from input, a misspelling or an empty glob', () => {
    const withNot = (lines: string) => file(`${valid}\n${lines}`)
    expect(parseHint('no-sleep.md', withNot("    input_not:\n      command: '*--help*'")).triggers[0]).toEqual({
      event: 'PreToolUse', tool: 'Bash', input: { command: 'sleep *' }, input_not: { command: '*--help*' },
    })
    expect(() => parseHint('no-sleep.md', withNot("    input_not:\n      description: '*x*'"))).toThrow('must also be in input')
    expect(() => parseHint('no-sleep.md', withNot("    inputs_not:\n      command: '*x*'"))).toThrow()
    expect(() => parseHint('no-sleep.md', withNot("    input_not:\n      command: ''"))).toThrow()
  })
})

describe('loadHints', () => {
  it('rejects the same hint name in two topic folders', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hints-'))
    for (const topic of ['one', 'two']) {
      fs.mkdirSync(path.join(dir, topic))
      fs.writeFileSync(path.join(dir, topic, 'dup.md'), file(valid.replace('no-sleep', 'dup')))
    }
    expect(() => loadHints(dir)).toThrow('Duplicate hint name "dup"')
  })
})
