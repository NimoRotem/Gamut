#!/usr/bin/env node
// Starts many subagents at once in an agent image and reports how many the CLI
// ran, its memory, and any out-of-memory kill. Runs inside the container, with
// the CLI on a scripted API (stub-api.mjs), so it needs no API key and no
// network. From the repo root:
//
//   docker run --rm --network none --memory 4g --memory-swap 4g --cpus 2 \
//     -v "$PWD/.claude/skills/update-claude-deps:/t:ro" --entrypoint node <image> \
//     /t/load-subagents.mjs [--agents 40] [--mb 0]
//
//   --agents  how many subagents the lead asks for in one message
//   --mb      memory each subagent's command holds for 6 s, on top of node's own ~40 MB
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { startStubApi } from './stub-api.mjs';

const flag = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? fallback : Number(process.argv[i + 1]);
};
const agents = flag('agents', 40);
const mb = flag('mb', 0);
const command = `node -e 'const b = Buffer.alloc(${mb} * 1048576, 1); setTimeout(() => console.log(b.length), 6000)'`;

let live = 0;
let maxConcurrent = 0;
let calls = 0;
let leadAsked = false;
const stub = await startStubApi(async (body) => {
  const first = JSON.stringify(body.messages[0]);
  if (first.includes('LEAD')) {
    if (leadAsked) return null;
    leadAsked = true;
    return Array.from({ length: agents }, (_, i) => ({
      type: 'tool_use',
      id: `toolu_agent_${i}`,
      name: 'Agent',
      input: { description: `child ${i}`, prompt: `CHILD ${i}`, subagent_type: 'general-purpose', run_in_background: true },
    }));
  }
  if (!first.includes('CHILD')) return null;
  // Hold the answer so that every subagent the CLI admits is in flight at once.
  calls++;
  maxConcurrent = Math.max(maxConcurrent, ++live);
  await new Promise((resolve) => setTimeout(resolve, 2000));
  live--;
  if (body.messages.some((m) => m.role === 'assistant')) return null;
  return [{ type: 'tool_use', id: `toolu_bash_${calls}`, name: 'Bash', input: { command, description: 'hold memory' } }];
});

const configDir = fs.mkdtempSync('/tmp/load-subagents-');
const cli = spawn(
  'claude',
  ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'bypassPermissions'],
  {
    cwd: '/tmp',
    env: { ...process.env, CLAUDE_CONFIG_DIR: configDir, ANTHROPIC_API_KEY: 'stub', ANTHROPIC_BASE_URL: stub.url, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
    stdio: ['pipe', 'pipe', 'inherit'],
  },
);
let exit = null;
cli.on('exit', (code, signal) => (exit = signal ?? code));
let version = null;
let refusal = null;
let buffer = '';
cli.stdout.on('data', (data) => {
  buffer += data;
  const lines = buffer.split('\n');
  buffer = lines.pop();
  for (const line of lines) {
    const frame = JSON.parse(line);
    if (frame.subtype === 'init') version = frame.claude_code_version;
    refusal ??= /Concurrent subagent limit[^"\\]*/.exec(line)?.[0] ?? null;
  }
});
cli.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: 'LEAD' } })}\n`);

// Done once no subagent has called the API for longer than a command holds.
const start = Date.now();
let quietSince = start;
let seen = 0;
let peakRssKb = 0;
while (exit === null && Date.now() - quietSince < 15_000 && Date.now() - start < 300_000) {
  await new Promise((resolve) => setTimeout(resolve, 250));
  if (live || calls !== seen) quietSince = Date.now();
  seen = calls;
  try {
    peakRssKb = Math.max(peakRssKb, Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${cli.pid}/status`, 'utf8'))?.[1] ?? 0));
  } catch { /* the CLI is gone; `exit` says so */ }
}
const cgroup = (file) => fs.readFileSync(`/sys/fs/cgroup/${file}`, 'utf8').trim();
console.log(JSON.stringify({
  version,
  asked: agents,
  maxConcurrent,
  refusal,
  cliExitedEarly: exit,
  cliPeakMb: Math.round(peakRssKb / 1024),
  containerPeakMb: Math.round(Number(cgroup('memory.peak')) / 1048576),
  oomKills: Number(/^oom_kill (\d+)/m.exec(cgroup('memory.events'))?.[1] ?? 0),
}, null, 2));
cli.kill('SIGKILL');
process.exit(0);
