import { describe, it, expect } from 'vitest'
import type { HookInput } from '@anthropic-ai/claude-agent-sdk'
import { allBuiltinHints, builtinHintsEnabled, hintAvailable } from './builtin-hints'
import { createHintHookMatchers, createHintsHook } from './hint-hook'
import { compileTrigger, type HintEventInput } from './hint-matchers'

const compiled = allBuiltinHints.map((hint) => ({ name: hint.name, triggers: hint.triggers.map(compileTrigger) }))
const matching = (input: HintEventInput) => compiled.filter(({ triggers }) => triggers.some((m) => m(input))).map(({ name }) => name).sort()

const bash = (command: string): HintEventInput => ({ event: 'PreToolUse', toolName: 'Bash', toolInput: { command } })
const read = (file_path: string): HintEventInput => ({ event: 'PreToolUse', toolName: 'Read', toolInput: { file_path } })
const wrote = (file_path: string): HintEventInput => ({ event: 'PostToolUse', toolName: 'Write', toolInput: { file_path } })
const edited = (file_path: string): HintEventInput => ({ event: 'PostToolUse', toolName: 'Edit', toolInput: { file_path } })
const before = (toolName: string, toolInput: Record<string, unknown> = {}): HintEventInput => ({ event: 'PreToolUse', toolName, toolInput })
const after = (toolName: string, toolInput: Record<string, unknown> = {}): HintEventInput => ({ event: 'PostToolUse', toolName, toolInput })
const afterConnected = (toolName: string): HintEventInput => ({ event: 'PostToolUse', toolName, toolInput: {}, connectedMcp: true })
const submitted = (prompt: string): HintEventInput => ({ event: 'UserPromptSubmit', prompt })

// Every row lists the exact hints an event triggers. A new hint that also fires on another hint's example
// fails here, so its author decides whether both should fire.
const CASES: Array<[string, HintEventInput, string[]]> = [
  ['agent-browser command', bash('agent-browser open https://example.com'), ['agent-browser-bash']],
  ['agent-browser lookup', bash('which agent-browser'), ['agent-browser-bash']],
  ['agent-browser after leading spaces', bash('  agent-browser snapshot'), ['agent-browser-bash']],
  ['agent-browser lookup then help', bash('\twhich   agent-browser; agent-browser --help'), ['agent-browser-bash']],
  ['echo agent-browser', bash('echo agent-browser'), []],
  ['grep env for browser', bash('env | grep -i browser'), ['no-secret-values']],
  ['similar tool name', bash('which agent-browser-helper'), []],
  ['similar command name', bash('agent-browser-helper open https://example.com'), []],
  ['empty command', bash(''), []],
  ['uv run without env file', bash('uv run --with requests fetch.py'), ['uv-run-env-file']],
  ['uv run after cd', bash('cd /workspace && uv run fetch.py'), ['uv-run-env-file']],
  ['uvx', bash('uvx ruff check'), []],
  ['uv run with env file does not fire', bash('uv run --env-file .env --with requests fetch.py'), []],
  ['uv run with env file after cd', bash('cd /workspace && uv run --env-file /workspace/.env fetch.py'), []],
  ['uv run with env file after a chain', bash('mkdir -p out; ls && uv run --env-file=.env python -I report.py | tail -3'), []],
  ['uv run with env file next to one without', bash('uv run --env-file .env a.py && uv run b.py'), ['uv-run-env-file']],
  ['write a skill script', wrote('/workspace/.claude/skills/fetch-weather/weather.py'), ['update-skill-md']],
  ['edit a skill script', edited('/workspace/.claude/skills/fetch-weather/weather.py'), ['update-skill-md']],
  ['write outside skills', wrote('/workspace/reports/weather.py'), []],
  ['edit SKILL.md itself', edited('/workspace/.claude/skills/fetch-weather/SKILL.md'), ['update-skill-md']],
  ['print the env file', bash('cat /workspace/.env'), ['no-secret-values']],
  ['grep the environment', bash('env | grep -i crm'), ['no-secret-values']],
  ['printenv', bash('printenv CRM_API_KEY'), ['no-secret-values']],
  ['read the env file', read('/workspace/.env'), ['no-secret-values']],
  ['read a normal file', read('/workspace/notes/plan.md'), []],
  ['category is not cat', bash('category=reports; ls $category'), []],
  ['agent-browser and uv run in one command', bash('agent-browser snapshot && uv run report.py'), ['agent-browser-bash', 'uv-run-env-file']],
  ['inspect webhook events', before('mcp__user-input__inspect_webhook_events', { trigger_id: 'wt_lunch1' }), ['inspect-webhook-events']],
  ['list triggers', before('mcp__user-input__list_triggers'), []],
  ['user supplies the inbox to clean', submitted('Please help me clean up my email inbox.\nme@example.com'), ['mailbox-provider-mx']],
  ['connect a work email address', submitted('Connect my work email: me+work@example.co.uk'), ['mailbox-provider-mx']],
  ['look for a sender in an inbox', submitted('Search my inbox for mail from sam@example.com'), []],
  ['send a link to a recipient', submitted('Send the link to sam@example.com'), []],
  ['connect another service using an email address', submitted('Connect Slack using sam@example.com'), []],
  ['mailbox connection search', after('mcp__user-input__search_connection_options', { search: 'email' }), ['mailbox-provider-mx']],
  ['email marketing connection search', after('mcp__user-input__search_connection_options', { search: 'email marketing' }), []],
  ['supabase SQL', before('mcp__supabase__execute_sql', { project_id: 'abc', query: 'select id from public.orders limit 5' }), ['supabase-check-columns']],
  ['a connected MCP tool (from the fifth on)', afterConnected('mcp__linear__list_issues'), ['mcp-from-code']],
  ['a built-in MCP tool', after('mcp__browser__browser_click'), []],
  ['supabase list tables', before('mcp__supabase__list_tables', { project_id: 'abc' }), []],
  ['after a sign-in step', after('mcp__user-input__request_login', { message: 'Sign in to MockMail.', fields: [] }), ['sign-in-verify-way']],
  ['before a sign-in step', before('mcp__user-input__request_login', { message: 'Sign in to MockMail.' }), []],
  ['browser hand-over', before('mcp__user-input__request_browser_input', { message: 'Solve the CAPTCHA.' }), []],
  ['run faster-whisper with uv', bash('cd /tmp/review && uv run --with faster-whisper python -I scripts/tr.py audio.wav transcript.txt'), ['builtin-transcription', 'uv-run-env-file']],
  ['write a faster_whisper script', bash("cat > tr.py <<'EOF'\nfrom faster_whisper import WhisperModel\nEOF"), ['builtin-transcription']],
  ['install openai-whisper', bash('pip install -U openai-whisper'), ['builtin-transcription']],
  ['whisper command line', bash('whisper meeting.mp3 --model small'), ['builtin-transcription']],
  ['list a whisper folder', bash('ls whisper-models'), []],
  ['grep for whisper', bash('grep -r whisper notes/'), []],
  ['python playwright install', bash('cd /tmp && timeout 300 uv run --with playwright python -m playwright install chromium 2>&1 | tail -3'), ['playwright-install']],
  ['python playwright install headless shell', bash('cd /tmp && uv run --with playwright python -m playwright install chromium-headless-shell > /tmp/pw.log 2>&1; echo done >> /tmp/pw.log'), ['playwright-install', 'uv-run-env-file']],
  ['npx playwright install', bash('npx playwright install chromium'), ['playwright-install']],
  ['pinned npx playwright install', bash('npx --yes playwright@1.64.1 install chromium --only-shell'), ['playwright-install']],
  ['playwright CLI by file path', bash('PLAYWRIGHT_BROWSERS_PATH=/workspace/playwright-tools/browsers node /workspace/playwright-tools/node_modules/playwright/cli.js install chromium'), ['playwright-install']],
  ['playwright-core CLI by file path', bash('node node_modules/playwright-core/cli.js install chromium-headless-shell'), ['playwright-install']],
  ['playwright CLI help by file path', bash('node node_modules/playwright/cli.js --help'), []],
  ['playwright CLI install-deps by file path', bash('node node_modules/playwright/cli.js install-deps'), []],
  ['playwright install-deps', bash('npx playwright install-deps'), []],
  ['pip install playwright', bash('pip install playwright'), []],
  ['npm install playwright into a folder', bash('npm install --prefix /workspace/playwright-tools playwright'), []],
  ['instagram story from a file upload', bash('B=$PROXY_BASE_URL/acct; curl -s -X POST "$B/graph.instagram.com/v21.0/me/media" -H "Authorization: Bearer $PROXY_TOKEN" -d "media_type=STORIES" -d "upload_type=resumable" | tee c.json'), ['instagram-public-media-url']],
  ['instagram post with media_type before the host', bash('curl -s -X POST -d "media_type=REELS" -d "video_url=https://cdn.example.com/clip.mp4" "$B/graph.instagram.com/me/media"'), ['instagram-public-media-url']],
  ['instagram read own posts', bash('curl -s "$B/graph.instagram.com/me/media?fields=id,media_type,media_url"'), ['instagram-public-media-url']],
  ['word instagram without the API host', bash('grep -rn instagram notes/'), []],
  ['facebook graph publish (has file upload)', bash('curl -s -X POST "$B/graph.facebook.com/v21.0/123/media" -d "media_type=STORIES" -d "upload_type=resumable"'), []],
  ['grep for the install phrase (refused once, retry runs)', bash('grep -rn "playwright install chromium" notes/'), ['playwright-install']],
  ['pkill -f', bash('pkill -f "node server.js"'), ['pkill-f-self-match']],
  ['pkill with a signal then -f, then more steps', bash('pkill -9 -f vite; sleep 1 && npm run dev'), ['pkill-f-self-match']],
  ['pkill -f with a bracket class (refused once, retry runs)', bash("pkill -f '[v]ite'"), ['pkill-f-self-match']],
  ['pkill by name without -f', bash('pkill node'), []],
  ['pkill with combined flags', bash('pkill -9f vite'), []],
  ['pgrep -f', bash('pgrep -af "node server.js"'), []],
  ['echo a pkill -f command', bash('echo "pkill -f vite"'), []],
  ['grep for a chained pkill -f (not quote-aware, fires)', bash('grep -n "stop; pkill -f vite" notes.md'), ['pkill-f-self-match']],
  ['detached sender followed by a status check', bash('mkdir -p logs && setsid nohup $D send >> logs/send_$(date +%F).log 2>&1 < /dev/null & sleep 2; pgrep -af worker'), ['detached-bash']],
  ['detached retry with an environment assignment', bash('cd /workspace; PYTHONUNBUFFERED=1 setsid nohup python3 worker.py >> log 2>&1 & sleep 100'), ['detached-bash']],
  ['background operator alone', bash('worker --batch &'), []],
  ['shell returns the PID', bash('worker >log 2>&1 & echo "$!"'), ['detached-bash']],
  ['a PID probe after launch leaves the worker running', bash('worker & kill -0 $!'), ['detached-bash']],
  ['disown the current job', bash('disown %1'), ['detached-bash']],
  ['disown after a background operator', bash('worker & disown'), ['detached-bash']],
  ['setsid explicitly forks without a background operator', bash('setsid --fork worker'), ['detached-bash']],
  ['a wait option belonging to the worker', bash('cd /workspace && MODE=batch /usr/bin/setsid -f worker --wait'), ['detached-bash']],
  ['inline nohup launch followed by another command', bash('nohup worker >log 2>&1 & sleep 1'), ['detached-bash']],
  ['inline setsid launch followed by another command', bash('setsid worker & sleep 1'), ['detached-bash']],
  ['Bash background mode still detaches its child', before('Bash', { command: 'nohup worker &', run_in_background: true }), ['detached-bash']],
  ['tracked foreground worker with redirection', before('Bash', { command: 'PYTHONUNBUFFERED=1 python3 worker.py >> log 2>&1', run_in_background: true }), []],
  ['foreground nohup', bash('nohup worker >log 2>&1'), []],
  ['fork option belonging to another program', bash('setsid worker --fork'), []],
  ['worker joined on the same line', bash('worker & wait'), []],
  ['parallel workers joined on a later line', bash('first &\nsecond &\nwait'), []],
  ['foreground operators and redirects', bash('command <&0 && next &>>log || fallback |& cat'), []],
  ['ampersand inside prose', bash('echo "salt & pepper"'), []],
  ['long sleep before a status check', bash('sleep 300; gh run view 123'), ['no-sleep-wait']],
  ['sleep in seconds with a unit', bash('sleep 30s && curl -s localhost:3000/health'), ['no-sleep-wait']],
  ['sleep in minutes', bash('sleep 2m'), ['no-sleep-wait']],
  ['sleep inside a poll loop', bash('until curl -sf localhost:3000; do sleep 10; done'), ['no-sleep-wait']],
  ['background sleep', before('Bash', { command: 'sleep 600; echo done', run_in_background: true }), ['no-sleep-wait']],
  ['short pause after starting a server', bash('npm run dev > dev.log 2>&1 & sleep 2; curl -s localhost:3000'), []],
  ['short pause in a loop', bash('for i in 1 2 3; do curl -sf localhost:3000 && break; sleep 5; done'), []],
  ['fractional pause', bash('sleep 0.5'), []],
  ['sleep line in a heredoc (false match)', bash("cat > retry.sh <<'EOF'\nsleep 30\nEOF"), ['no-sleep-wait']],
  ['sleep inside a quoted search pattern (false match)', bash('grep -rn "retry\\|sleep 10 && echo" logs/'), ['no-sleep-wait']],
  ['short sleep before a port ending in 0 (false match)', bash('sleep 2 & curl -s localhost:3000'), ['no-sleep-wait']],
  // Command globs match each segment independently, including text in a here-document.
  ['setsid fork with an explicit wait (warns once)', bash('setsid --fork --wait worker'), ['detached-bash']],
  ['documenting a detached launch (warns once)', bash("cat <<'EOF' > notes.md\nsetsid nohup worker &\nEOF"), ['detached-bash']],
]

describe('built-in hints: which hints each call triggers', () => {
  it.each(CASES)('%s', (_label, input, expected) => {
    expect(matching(input)).toEqual(expected)
  })

  it('all compile into hook entries', () => {
    expect(() => createHintHookMatchers(allBuiltinHints, () => 1)).not.toThrow()
  })

  it('refuses only the first detached launch in each turn', async () => {
    let turn = 1
    const hook = createHintsHook(allBuiltinHints, () => turn)
    const run = (id: string, command: string, run_in_background = false) => hook(
      { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command, run_in_background } } as HookInput,
      id,
      { signal: new AbortController().signal },
    )
    const detached = 'nohup worker >> log 2>&1 &'
    const denial = { hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('run_in_background: true') } }
    expect(await run('parallel-workers', 'first &\nsecond &\nwait')).toEqual({})
    expect(await run('tool-1', detached)).toMatchObject(denial)
    expect(await run('tool-2', detached)).toEqual({})

    turn++
    expect(await run('tool-3', 'worker >> log 2>&1', true)).toEqual({})
    expect(await run('tool-4', detached, true)).toMatchObject(denial)
  })

  it('every built-in hint has at least one example here', () => {
    const covered = new Set(CASES.flatMap(([, , names]) => names))
    expect(allBuiltinHints.map((h) => h.name).filter((name) => !covered.has(name))).toEqual([])
  })

  it('agent-browser-bash warns on every call, like the hook it replaced', async () => {
    const hook = createHintsHook(allBuiltinHints, () => 1)
    const call = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'agent-browser snapshot' } } as HookInput
    for (const id of ['tool-1', 'tool-2']) {
      expect(JSON.stringify(await hook(call, id, { signal: new AbortController().signal }))).toContain('STRONG WARNING')
    }
  })

  it('playwright-install refuses the first install call of each turn', async () => {
    let turn = 1
    const hook = createHintsHook(allBuiltinHints, () => turn)
    const call = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npx playwright install chromium' } } as HookInput
    const run = (id: string) => hook(call, id, { signal: new AbortController().signal })

    const first = await run('tool-1')
    expect(first).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
    expect(JSON.stringify(first)).toContain('/opt/playwright-browsers/chromium-current')
    expect(JSON.stringify(first)).toContain('run the same command again')
    expect(JSON.stringify(await run('tool-2'))).not.toContain('deny')

    turn = 2
    expect(await run('tool-3')).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
  })

  it('no-sleep-wait refuses the first long sleep of each turn', async () => {
    let turn = 1
    const hook = createHintsHook(allBuiltinHints, () => turn)
    const call = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'sleep 120; gh pr checks 42' } } as HookInput
    const run = (id: string) => hook(call, id, { signal: new AbortController().signal })

    const first = await run('tool-1')
    expect(first).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
    expect(JSON.stringify(first)).toContain('schedule_resume')
    expect(await run('tool-2')).toEqual({})

    turn = 2
    expect(await run('tool-3')).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
  })

  it('no-sleep-wait tells the agent to rerun a call that does not wait, and the rerun runs', async () => {
    const hook = createHintsHook(allBuiltinHints, () => 1)
    const call = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: "cat > retry.sh <<'EOF'\nsleep 30\nEOF" } } as HookInput
    const run = (id: string) => hook(call, id, { signal: new AbortController().signal })

    const first = await run('tool-1')
    expect(first).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
    expect(JSON.stringify(first)).toContain('run the same command again')
    expect(await run('tool-2')).toEqual({})
  })

  it('pkill-f-self-match refuses the first pkill -f call of each turn', async () => {
    let turn = 1
    const hook = createHintsHook(allBuiltinHints, () => turn)
    const call = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'pkill -f vite && npm run dev' } } as HookInput
    const run = (id: string) => hook(call, id, { signal: new AbortController().signal })

    const first = await run('tool-1')
    expect(first).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
    expect(JSON.stringify(first)).toContain('This command was not run')
    expect(JSON.stringify(first)).toContain('bracket class')
    expect(JSON.stringify(first)).toContain('as a call of its own')
    expect(JSON.stringify(first)).not.toContain('$(pgrep')
    expect(JSON.stringify(await run('tool-2'))).not.toContain('deny')

    turn = 2
    expect(await run('tool-3')).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
  })
})

describe('requires', () => {
  const hint = (requires?: 'platform') => ({ ...allBuiltinHints[0], requires })

  it('loads a platform hint only when platform services are on', () => {
    expect(hintAvailable(hint('platform'), { PLATFORM_AUTH_ACTIVE: 'true' })).toBe(true)
    expect(hintAvailable(hint('platform'), { PLATFORM_AUTH_ACTIVE: 'false' })).toBe(false)
    expect(hintAvailable(hint('platform'), {})).toBe(false)
  })

  it('always loads a hint without requires', () => {
    expect(hintAvailable(hint(), {})).toBe(true)
  })
})

describe('BUILTIN_HINTS', () => {
  it.each([
    [undefined, true],
    ['', true],
    ['1', true],
    ['0', false],
    [' FALSE ', false],
  ])('BUILTIN_HINTS=%s → enabled %s', (value, expected) => {
    expect(builtinHintsEnabled(value)).toBe(expected)
  })
})
