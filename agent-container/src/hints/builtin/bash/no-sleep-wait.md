---
name: no-sleep-wait
description: Refuses the first long Bash sleep in each turn and points the agent to schedule_resume
# Long waits only: whole seconds ending in 0 (10, 30, 120), the same with an s, or minutes.
# Also matches heredoc lines, quoted text and `sleep 2 & curl localhost:3000` (`*` runs past a single &).
triggers:
  - event: PreToolUse
    tool: Bash
    input: { command: 'sleep *0 *' }
  - event: PreToolUse
    tool: Bash
    input: { command: 'sleep *0s *' }
  - event: PreToolUse
    tool: Bash
    input: { command: 'sleep *m *' }
  - event: PreToolUse
    tool: Bash
    input: { command: 'do sleep *0 *' }
  - event: PreToolUse
    tool: Bash
    input: { command: 'do sleep *0s *' }
  - event: PreToolUse
    tool: Bash
    input: { command: 'do sleep *m *' }
repeat: turn
deny: true
---
This command was not run.

If it doesn't wait for anything (the `sleep` is in a file you are writing or in quoted text), or it waits less than a minute for something on this machine (a server starting), run the same command again; it will run.

If it waits on something that can take minutes (CI, a deploy, a remote job), don't wait with `sleep`. Check its status once now and tell the user what you found. If it needs more time:
- in the main conversation, call `schedule_resume` with a wake time and end your turn. The session goes idle until the wake, while a `sleep`, even in the background, keeps it running.
- in a subagent, finish and report the status back.
