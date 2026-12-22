#!/usr/bin/env node
// Extract the pieces of the Claude Code CLI that we vendor into the Gamut
// plugin (agent-container/plugin/) and diff them against the vendored copies.
//
// Why: agent-container sets `disableBundledSkills: true`, which hides every
// skill and workflow bundled in the CLI, and vendors the ones we still want.
// Those copies stop tracking upstream, so every SDK bump must re-extract and
// diff them. See .claude/skills/update-claude-deps/SKILL.md (validation step 5).
//
// Usage (from the repo root, after `npm ci` in agent-container/; no API key):
//   node .claude/skills/update-claude-deps/extract-bundled.mjs                 # check all, exit 1 on drift
//   node .claude/skills/update-claude-deps/extract-bundled.mjs --write         # adopt upstream for all
//   node .claude/skills/update-claude-deps/extract-bundled.mjs --only <name>   # one entry
//   node .claude/skills/update-claude-deps/extract-bundled.mjs --list          # what the CLI ships
//   flag: --binary <path>  # another CLI, e.g. the previous release
//
// How: ask the CLI itself. Up to 2.1.336 its JS was embedded as text and this
// script parsed it; a later release (seen in 2.1.356) ships without it. So we
// run the installed CLI headless, bundled skills on, against a scripted API on
// localhost (stub-api.mjs) whose "model" loads the skill or starts the workflow:
//   - skill: its text arrives in the CLI's next request; its description is
//     the line of the skill listing in the first one.
//   - workflow: the CLI saves the script it runs under the session's
//     `workflows/scripts/<name>-<run id>.js`.
// The text is therefore exactly what a model or the workflow runtime gets.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startStubApi } from './stub-api.mjs';

// Everything we vendor. `patches` are deliberate local edits applied to the
// upstream text before it is compared or written — tiny and mechanical, and
// each must still match upstream or the extractor fails (exit 2) so a human
// looks. `from` is a string, or a RegExp without capture groups.
const VENDORED = [
  {
    kind: 'workflow',
    name: 'deep-research',
    file: 'workflows/deep-research.js',
    // A plugin workflow is addressed as `<plugin>:<name>`, so the usage hint
    // the script prints when called without a question must say
    // `gamut:deep-research`. (`meta.name` stays bare — the CLI adds the prefix.)
    patches: [{ from: "Workflow({name: 'deep-research'", to: "Workflow({name: 'gamut:deep-research'" }],
  },
  {
    kind: 'skill',
    name: 'workflow-authoring',
    file: 'skills/workflow-authoring/SKILL.md',
    // The CLI fills in the cap of the machine it runs on. State the rule our
    // containers use instead (CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS in
    // agent-container/src/claude-code.ts), which holds on every size.
    patches: [{ from: /capped at \d+ at a time per workflow/, to: 'capped at min(16, max(4, available CPUs - 2)) at a time per workflow' }],
  },
];

const MODEL = 'claude-opus-5-5';
const RUN_TIMEOUT_MS = 60_000;

const args = process.argv.slice(2);
const write = args.includes('--write');
const only = flagValue('--only');

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const sdkDir = path.join(repoRoot, 'agent-container', 'node_modules', '@anthropic-ai');
const pluginDir = path.join(repoRoot, 'agent-container', 'plugin');

const binary = flagValue('--binary') ?? findBinary();

if (args.includes('--list')) {
  const on = await runCli({ disableBundledSkills: false });
  const off = await runCli({ disableBundledSkills: true });
  console.log(`CLI ${on.init.claude_code_version}`);
  console.log(`bundled skills and workflows (hidden from our sessions): ${on.init.skills.filter((s) => !off.init.skills.includes(s)).join(', ')}`);
  console.log(`survive disableBundledSkills: ${off.init.skills.join(', ') || '(none)'}`);
  console.log(`  listed to the model: ${off.init.skills.filter((s) => skillDescription(off.requests, s) !== null).join(', ') || '(none)'}`);
  process.exit(0);
}

const entries = VENDORED.filter((e) => !only || e.name === only);
if (entries.length === 0) fail(`nothing vendored under the name "${only}"`);

let drifted = 0;
for (const entry of entries) {
  console.log(`\n== ${entry.kind} ${entry.name}`);
  const { version, content: upstream } = entry.kind === 'workflow' ? await extractWorkflow(entry) : await extractSkill(entry);
  const content = applyPatches(upstream, entry);
  const vendored = path.join(pluginDir, entry.file);
  const rel = path.relative(repoRoot, vendored);

  if (write) {
    fs.mkdirSync(path.dirname(vendored), { recursive: true });
    fs.writeFileSync(vendored, content);
    console.log(`wrote ${rel} (${content.length} chars)`);
    continue;
  }
  if (!fs.existsSync(vendored)) fail(`no vendored copy at ${rel}; run with --write to create it`);
  if (fs.readFileSync(vendored, 'utf8') === content) {
    console.log(`no drift: ${rel} matches CLI ${version}${entry.patches.length ? ' (plus local patches)' : ''}`);
    continue;
  }
  drifted++;
  console.log(`DRIFT: ${rel} differs from CLI ${version}\n`);
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bundled-drift-')), path.basename(entry.file));
  fs.writeFileSync(tmp, content);
  const diff = spawnSync('diff', ['-u', vendored, tmp], { encoding: 'utf8' });
  process.stdout.write(diff.stdout || diff.stderr || '(diff unavailable)\n');
  console.log(`\nupstream copy left at ${tmp}. Review, then re-run with --write to adopt it.`);
}
process.exit(drifted ? 1 : 0);

// ---------------------------------------------------------------------------

function flagValue(name) {
  const at = args.indexOf(name);
  if (at < 0) return undefined;
  if (!args[at + 1]) fail(`${name} needs a value`);
  return args[at + 1];
}

function findBinary() {
  if (!fs.existsSync(sdkDir)) fail(`${sdkDir} missing — run npm ci in agent-container/ first`);
  const candidates = fs
    .readdirSync(sdkDir)
    .filter((d) => d.startsWith('claude-agent-sdk-'))
    .map((d) => path.join(sdkDir, d, 'claude'))
    .filter((p) => fs.existsSync(p));
  if (candidates.length === 0) fail(`no claude-agent-sdk-<platform>/claude binary under ${sdkDir}`);
  return candidates[0];
}

/**
 * One headless CLI run whose lead turn makes `toolUse` (if given) and ends.
 * The CLI gets a private config dir and none of the caller's environment, so
 * nothing of the user's own setup reaches the captured text. `collect` runs
 * before that directory is removed.
 */
async function runCli({ disableBundledSkills, toolUse, collect }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'extract-bundled-'));
  let called = false;
  const api = await startStubApi((body) => {
    // Only the lead turn has the Workflow tool; side requests and workflow agents get "done".
    if (!toolUse || called || !body.tools?.some((t) => t.name === 'Workflow')) return null;
    called = true;
    return [{ type: 'tool_use', id: 'toolu_extract', ...toolUse }];
  });
  try {
    const child = spawn(
      binary,
      [
        '-p', 'hi', '--model', MODEL, '--permission-mode', 'bypassPermissions', '--output-format', 'stream-json', '--verbose',
        '--settings', JSON.stringify({ enableWorkflows: true, disableBundledSkills }),
      ],
      {
        cwd: home,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          PATH: process.env.PATH, TMPDIR: os.tmpdir(), HOME: home, CLAUDE_CONFIG_DIR: home,
          ANTHROPIC_API_KEY: 'stub', ANTHROPIC_BASE_URL: api.url, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        },
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => child.kill('SIGKILL'), RUN_TIMEOUT_MS);
    const [code, signal] = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (...exit) => resolve(exit));
    });
    clearTimeout(timer);
    const frames = stdout.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
    const init = frames.find((f) => f.type === 'system' && f.subtype === 'init');
    const detail = `exit ${signal ?? code}\n${stderr.slice(-2000)}`;
    if (!init) fail(`the CLI sent no init message (${detail})`);
    if (toolUse && !called) fail(`the CLI made no request that offers the Workflow tool (${detail})`);
    return { init, requests: api.requests, frames, collected: collect?.(home) };
  } finally {
    api.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/** Every text block the CLI sent, across all requests. */
function* sentTexts(requests) {
  for (const { messages, system } of requests) {
    for (const content of [system, ...messages.map((m) => m.content)]) {
      if (typeof content === 'string') yield content;
      else for (const block of content ?? []) if (typeof block.text === 'string') yield block.text;
    }
  }
}

/** The skill's line in the listing the model reads, or null if it is not listed. */
function skillDescription(requests, name) {
  const line = new RegExp(`^- ${escapeRe(name)}: (.+)$`, 'm');
  for (const text of sentTexts(requests)) {
    const hit = text.match(line);
    if (hit) return hit[1];
  }
  return null;
}

/** The tool call's error text, or null when it succeeded. */
function toolError(frames) {
  for (const f of frames) {
    if (f.type !== 'user' || !Array.isArray(f.message?.content)) continue;
    const hit = f.message.content.find((b) => b.type === 'tool_result' && b.tool_use_id === 'toolu_extract');
    if (hit) return hit.is_error ? JSON.stringify(hit.content) : null;
  }
  return 'no tool result';
}

async function extractWorkflow(entry) {
  const { init, frames, collected } = await runCli({
    disableBundledSkills: false,
    toolUse: { name: 'Workflow', input: { name: entry.name, args: 'probe' } },
    collect: (home) =>
      fs
        .readdirSync(home, { recursive: true })
        .filter((f) => path.basename(path.dirname(f)) === 'scripts' && path.basename(f).startsWith(`${entry.name}-`) && f.endsWith('.js'))
        .map((f) => fs.readFileSync(path.join(home, f), 'utf8')),
  });
  const error = toolError(frames);
  if (error) fail(`workflow "${entry.name}" did not start: ${error}`);
  if (collected.length !== 1) fail(`expected one saved script for workflow "${entry.name}", found ${collected.length} — the CLI saves them elsewhere now`);
  if (!collected[0].startsWith('export const meta')) fail(`the saved script of "${entry.name}" does not start with \`export const meta\``);
  return { version: init.claude_code_version, content: collected[0] };
}

async function extractSkill(entry) {
  const { init, requests, frames } = await runCli({
    disableBundledSkills: false,
    toolUse: { name: 'Skill', input: { skill: entry.name } },
  });
  const error = toolError(frames);
  if (error) fail(`skill "${entry.name}" did not load: ${error}`);
  const description = skillDescription(requests, entry.name);
  if (!description) fail(`skill "${entry.name}" is not in the skill listing — the listing format changed`);
  // The text blocks that follow the tool result, minus the CLI's own reminders.
  const after = requests
    .map(({ messages }) => {
      const blocks = messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content }]));
      const at = blocks.findIndex((b) => b.type === 'tool_result' && b.tool_use_id === 'toolu_extract');
      return at < 0 ? [] : blocks.slice(at + 1).filter((b) => b.type === 'text' && !b.text.startsWith('<system-reminder>'));
    })
    .find((blocks) => blocks.length > 0);
  if (after?.length !== 1 || after[0].text.length < 500) {
    fail(`expected one text block with the body of skill "${entry.name}", found ${after?.length ?? 0} — how the CLI sends a skill changed`);
  }
  return {
    version: init.claude_code_version,
    content: `---\nname: ${entry.name}\ndescription: ${JSON.stringify(description)}\n---\n\n${after[0].text.trim()}\n`,
  };
}

function applyPatches(content, entry) {
  let out = content;
  for (const { from, to } of entry.patches ?? []) {
    const n = out.split(from).length - 1;
    if (n === 0) fail(`local patch no longer applies to upstream ${entry.name}: ${showFrom(from)} — review VENDORED patches`);
    out = out.split(from).join(to);
    console.log(`local patch: ${showFrom(from)} -> ${JSON.stringify(to)} (${n}x)`);
  }
  return out;
}

function showFrom(from) {
  return from instanceof RegExp ? String(from) : JSON.stringify(from);
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function fail(msg) {
  console.error(`extract-bundled: ${msg}`);
  process.exit(2);
}
