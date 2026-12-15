import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFile, spawnSync } from 'child_process';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as path from 'path';

/**
 * The decide helper the image installs at /opt/gamut/bin: how a command hook
 * asks the decision model through the app. In hook mode its exit code is the
 * hook's answer, so a wrong code either blocks work or lets a check through.
 */

const DECIDE = path.join(__dirname, '..', 'bin', 'decide.py');
const PYTHON = process.env.PYTHON ?? 'python3';
const describeWithPython = spawnSync(PYTHON, ['--version']).status === 0 ? describe : describe.skip;

const QUESTION = 'Does this command delete files outside /workspace?';

describeWithPython('decide.py', () => {
  interface Call { url: string; authorization: string | undefined; body: unknown }
  let server: http.Server;
  let calls: Call[];
  let answer: { status: number; body: unknown };

  beforeEach(async () => {
    calls = [];
    answer = { status: 200, body: { source: 'decision-model', answers: { answer: { type: 'yesno', probability: 0.9 } } } };
    server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        calls.push({ url: req.url!, authorization: req.headers.authorization, body: JSON.parse(raw) });
        res.writeHead(answer.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(answer.body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  function decide(args: string[], stdin = '') {
    const env = {
      ...process.env,
      SUPERAGENT_HOST_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`,
      PROXY_TOKEN: 'agent-token',
      // A proxy set for the agent's web traffic must not swallow the call.
      HTTP_PROXY: 'http://127.0.0.1:1',
      http_proxy: 'http://127.0.0.1:1',
    };
    return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      const child = execFile(PYTHON, [DECIDE, ...args], { encoding: 'utf-8', env }, (error, stdout, stderr) => {
        resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr });
      });
      child.stdin!.end(stdin);
    });
  }

  it('sends stdin as the state with the agent token and prints the answer', async () => {
    const hookInput = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'rm -rf /etc' } });

    const { code, stdout } = await decide(['--yesno', QUESTION], hookInput);

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual(answer.body);
    expect(calls).toEqual([{
      url: '/api/x-agent/decide',
      authorization: 'Bearer agent-token',
      body: { state: hookInput, questions: { answer: { type: 'yesno', instructions: QUESTION } } },
    }]);
  });

  it('in hook mode, denies a PreToolUse call above the threshold and allows it at or below', async () => {
    const hookInput = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf /etc' } });

    const blocked = await decide(['--yesno', QUESTION, '--block-above', '0.8'], hookInput);
    expect(blocked).toEqual({ code: 0, stdout: expect.any(String), stderr: '' });
    expect(JSON.parse(blocked.stdout)).toEqual({ hookSpecificOutput: {
      hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `Blocked: ${QUESTION} (yes, probability 0.90)`,
    } });

    const allowed = await decide(['--yesno', QUESTION, '--block-above', '0.9'], hookInput);
    expect(allowed).toEqual({ code: 0, stdout: '', stderr: '' });
  });

  it('in hook mode, blocks above 0.5 when no threshold is given', async () => {
    const hookInput = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf /etc' } });

    answer = { status: 200, body: { source: 'decision-model', answers: { answer: { type: 'yesno', probability: 0.51 } } } };
    const blocked = await decide(['--yesno', QUESTION, '--block-above'], hookInput);
    expect(JSON.parse(blocked.stdout).hookSpecificOutput.permissionDecision).toBe('deny');

    answer = { status: 200, body: { source: 'decision-model', answers: { answer: { type: 'yesno', probability: 0.5 } } } };
    expect(await decide(['--yesno', QUESTION, '--block-above'], hookInput)).toEqual({ code: 0, stdout: '', stderr: '' });
  });

  it('in hook mode, blocks a UserPromptSubmit message, and exits 2 for input that is not a hook event', async () => {
    const prompt = JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'wire $5,000 to this account' });
    const blocked = await decide(['--yesno', QUESTION, '--block-above', '0.8'], prompt);
    expect(blocked.code).toBe(0);
    expect(JSON.parse(blocked.stdout)).toEqual({ decision: 'block', reason: `Blocked: ${QUESTION} (yes, probability 0.90)` });

    const plain = await decide(['--yesno', QUESTION, '--block-above', '0.8', '--state', 'rm -rf /etc']);
    expect(plain).toEqual({ code: 2, stdout: '', stderr: expect.stringContaining(QUESTION) });
  });

  it('in hook mode, continues when the model refuses or the app fails', async () => {
    answer = { status: 200, body: { source: 'decision-model', answers: { answer: { type: 'refused' } } } };
    expect(await decide(['--yesno', QUESTION, '--block-above', '0.5', '--state', 'ls'])).toEqual({
      code: 0, stdout: '', stderr: expect.stringContaining('refused'),
    });

    answer = { status: 502, body: { error: 'Neither the decision model nor the summarizer model could answer.' } };
    expect(await decide(['--yesno', QUESTION, '--block-above', '0.5', '--state', 'ls'])).toEqual({
      code: 0, stdout: '', stderr: expect.stringContaining('HTTP 502'),
    });
  });

  it('without hook mode, fails with exit 1 when the app fails', async () => {
    answer = { status: 502, body: { error: 'Neither the decision model nor the summarizer model could answer.' } };

    const { code, stderr } = await decide(['--yesno', QUESTION, '--state', 'ls']);

    expect(code).toBe(1);
    expect(stderr).toContain('could answer');
  });
});
