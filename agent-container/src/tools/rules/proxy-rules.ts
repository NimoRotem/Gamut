import { tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { textResult } from '../agents/host-client'

/**
 * Proxy rules: JavaScript predicates, prompts a model judges requests by, or both,
 * that either let specific API / MCP requests skip the user's manual review
 * (allow) or hold them for review even when the policy allows them (require).
 * The host validates each rule against its own test cases, has it described
 * independently from its code and prompt, and asks the user to approve it
 * before saving.
 */

type HostResult = { ok: boolean; status: number; data: unknown; json: boolean }

async function callRulesHost(op: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<HostResult> {
  const baseUrl = process.env.SUPERAGENT_HOST_API_URL
  const token = process.env.PROXY_TOKEN
  if (!baseUrl || !token) return { ok: false, status: 500, data: { error: 'Host API is not configured in this container.' }, json: true }
  try {
    const response = await fetch(`${baseUrl.replace(/\/$/, '')}/x-agent/rules/${op}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      signal,
    })
    try {
      return { ok: response.ok, status: response.status, data: await response.json(), json: true }
    } catch {
      return { ok: false, status: response.status, data: { error: `HTTP ${response.status}` }, json: false }
    }
  } catch (error) {
    return { ok: false, status: 0, data: { error: `Network error: ${error instanceof Error ? error.message : String(error)}` }, json: false }
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Longest the tool waits for a decision: preparing the card, then the user's 5 minutes. */
const PROPOSAL_DEADLINE_MS = 9 * 60_000

/**
 * Creating or deleting a rule waits for the user. The host answers at once
 * with a proposal id (202) and each /wait call holds at most ~20 s, so no
 * request outlives the proxies between a cloud agent and the host. Failures
 * that are not the host's answer (network errors, a proxy's error page) are
 * retried: the proposal stays put while the tool keeps polling. If the call is
 * cancelled the proposal is withdrawn, and the host withdraws one nobody polls.
 */
export async function proposeAndWait(op: 'create' | 'delete', body: Record<string, unknown>, signal?: AbortSignal): Promise<HostResult> {
  const submitted = await callRulesHost(op, body, signal)
  const proposalId = (submitted.data as { proposalId?: unknown } | null)?.proposalId
  if (submitted.status !== 202 || typeof proposalId !== 'string') return submitted
  const deadline = Date.now() + PROPOSAL_DEADLINE_MS
  for (let failures = 0; Date.now() < deadline && !signal?.aborted;) {
    const next = await callRulesHost('wait', { proposalId }, signal)
    if (signal?.aborted) break
    if (next.status === 202) {
      failures = 0
      continue
    }
    if (!next.json || next.status >= 502) {
      if (++failures > 5) {
        void callRulesHost('cancel', { proposalId })
        return next
      }
      await sleep(Math.min(1000 * 2 ** (failures - 1), 8000))
      continue
    }
    return next
  }
  void callRulesHost('cancel', { proposalId })
  return signal?.aborted
    ? { ok: false, status: 0, data: { error: 'cancelled', message: 'The request was cancelled and withdrawn.' }, json: true }
    : { ok: false, status: 408, data: { error: 'review_timeout', message: 'No decision arrived in time. The request was withdrawn.' }, json: true }
}

/** The MCP request context the SDK passes to a tool handler (its signal fires on cancellation). */
function signalOf(extra: unknown): AbortSignal | undefined {
  const signal = (extra as { signal?: unknown } | undefined)?.signal
  return signal instanceof AbortSignal ? signal : undefined
}

function jsonResult(result: { ok: boolean; data: unknown }) {
  return textResult(JSON.stringify(result.data, null, 2), !result.ok)
}

const SEMANTICS = `How rules work:
- A denied or timed-out request's response names the rules that ran and what each decided (not their code or prompt).
- A rule answers one question: is this request fine without the user's review? A rule runs only when one of its patterns matches, and has an effect:
  - "allow" (default): runs on requests the account's policy sends to review; yes lets the request through. Allow rules are OR'd.
  - "require": runs on requests the policy lets through too; anything but yes sends the request to review, and no allow rule can override that. A require rule only holds what its patterns match, so cover every endpoint or tool that performs the action.
  Neither effect changes a request the policy blocks. When the user says "do not allow", use require: they decide on each such request.
- What answers is \`code\`, a \`prompt\`, or both. Use code whenever fields can be compared exactly (recipients, domains, amounts, ids, flags): it is certain, instant and free. Use a prompt when the answer depends on what the content says or means ("no financial information in emails", "messages that name someone"). When a rule needs an exact condition and a judged one, give both: the code runs first and picks which requests the model judges. It returns true to send the request to the model, and false to leave it alone: an allow rule then does not let it through, and a require rule does not hold it. Keep exact conditions in the code, never in the prompt, since text in the request can sway a model. "Let through scheduling replies to @acme.com" is code that checks every recipient is at acme.com, plus a prompt about scheduling; "hold financial figures sent outside the company" is code that returns true when any recipient is external, plus a prompt about financial figures.
- Code is a single JavaScript function expression (req, h) => boolean, run synchronously in a sandbox: no network, no require/process/eval, frozen input, no state between calls. Only a literal true means yes; anything else (false, throw, timeout over 50 ms, non-boolean) means review, except that in a rule with a prompt a literal false leaves the request alone, as above. Return false whenever a field you need is missing or malformed — an empty recipient list must not pass .every() — but in a require rule with a prompt, return true for those: false would let them through unjudged.
- A prompt is read by a model together with the whole request (method, path, query, headers, body or arguments; base64 text decoded, binary attachments left out, very long requests trimmed, and the model is told so). Write what the effect acts on, in plain words: for require, what must wait for review ("Emails that contain financial information about the company: actual figures such as revenue, pay, contract values, or bank details"); for allow, everything that may go through ("Replies that arrange a meeting: proposing, agreeing on, moving or cancelling a time"), since anything of consequence it does not mention is held. That includes attachments, which the model knows only by name and type: say which ones are fine ("an attached logo or agenda is fine"). When the model finds a request more likely to need review than not, or gives no answer, it goes to review. Settle what vague words cover with the user first, then say it in the prompt with what does not count ("talking about pay without a figure is fine"): "personal data" read literally holds nearly every CRM contact.
- Before submitting, research the API's real request shapes (docs, or the requests you have been making) and cover every endpoint variant that performs the action, and nothing wider. A request can send content written earlier (a saved draft sent by its id), and a rule sees only the request in front of it, so also cover the endpoints that write that content.
- Tests are partial req objects plus the expected boolean, for code and prompts alike. Include adversarial cases a careless rule gets wrong: for code, display-name tricks like "a@acme.com" <x@evil.com>, lookalike domains such as evilacme.com, mixed recipients, missing/empty fields, numbers as strings, boundary values; for a prompt, near misses on both sides of the line (at most 20 tests reach the model, each judged by the real model; with code too, include tests the code sends to the model and tests it does not). At least one test must expect true and one false, and every test must match a pattern. The host runs them; a failing draft is returned to you with the failures and never reaches the user.
- The user sees a short name and a plain-English description, both generated independently from your code or prompt (not from your description), the prompt itself, your tests and their results, and the endpoints your patterns cover, then approves or rejects. This call blocks until they decide (up to 5 minutes). Call it once per rule: an error means nothing was saved, so check list_proxy_rules before submitting it again.
- Create rules when the user asks for one, or offer to when they keep approving the same kind of request. Never create a rule to get around a request the user denied.

Helpers (h): h.decodeBase64(s) → UTF-8 string or null; h.parseMessage(raw) → { headers, body, header(name), headerAll(name) } or null (RFC 5322/MIME); h.parseAddressList(value) → [{ name, address, local, domain, group }] | [] | null; h.recipients(rawOrParsed) → every To/Cc/Bcc/Resent-* address or null; h.domainOf(address) → domain or null; h.domainMatches(domain, base, { subdomains }) → exact match (evilacme.com never matches acme.com); h.toNumber(v) → finite number from a number or plain decimal string, else null.`

const API_INPUT = `For an API rule, req = { kind: 'api', method, host, path (as forwarded, no query), query: {k: v | v[]}, headers (lowercased, no credentials), contentType, body (parsed JSON or form object, else null), bodyText (UTF-8 text or null), bodyTruncated, bodyBytes, now: { iso, epochMs } }.
Patterns are "METHOD /path": METHOD is an HTTP verb or *; * matches one path segment (may be partial, e.g. msg*), ** matches zero or more segments; the query string is not matched.`

const MCP_INPUT = `For an MCP rule, req = { kind: 'mcp', tool, args (the tools/call arguments), now: { iso, epochMs } }.
Patterns are tool-name globs (requestSendMoney, notion-update-*), * matching any characters.`

const testSchema = z.object({
  name: z.string().describe('What the case checks'),
  input: z.record(z.string(), z.unknown()).describe('Partial req object; unspecified fields get neutral defaults'),
  expect: z.boolean().describe('true = fine without review; false = must go to review'),
})

const draftShape = {
  effect: z.enum(['allow', 'require']).optional()
    .describe('allow (default): let matching requests that would be reviewed through; require: hold matching requests for review unless the rule finds them fine'),
  description: z.string().describe('One or two sentences: what the rule does, as the user asked for it'),
  patterns: z.array(z.string()).min(1),
  code: z.string().optional().describe('A single JavaScript function expression: (req, h) => boolean. Give code, prompt, or both; with both, the code picks which requests the model judges'),
  prompt: z.string().optional().describe('Plain words a model judges each request by: what must wait for review (require) or what may go through (allow). Give it alone or with code'),
  tests: z.array(testSchema).min(2),
  appliesTo: z.enum(['agent', 'all_agents']).optional()
    .describe('agent (default): only your requests; all_agents: every agent using this connection — only when the user asked for it'),
  replacesRuleId: z.string().optional().describe('Set to update an existing rule (creates its next version) instead of adding a new one'),
}

export const makeCreateApiRuleTool = (getCallerSessionId: () => string) => tool(
  'create_api_rule',
  `Propose a rule for a connected account (API) that lets matching requests skip the user's review, or requires review for them. The user must approve it before it is saved.

${SEMANTICS}

${API_INPUT}`,
  { accountId: z.string().describe('Connected account id (from your connected accounts)'), ...draftShape },
  async ({ accountId, ...draft }, extra) => jsonResult(await proposeAndWait('create', { kind: 'api', targetId: accountId, ...draft, _callerSessionId: getCallerSessionId() }, signalOf(extra))),
)

export const makeCreateMcpRuleTool = (getCallerSessionId: () => string) => tool(
  'create_mcp_rule',
  `Propose a rule for a remote MCP server that lets matching tool calls skip the user's review, or requires review for them. The user must approve it before it is saved.

${SEMANTICS}

${MCP_INPUT}`,
  { mcpId: z.string().describe('Remote MCP server id (from REMOTE_MCPS)'), ...draftShape },
  async ({ mcpId, ...draft }, extra) => jsonResult(await proposeAndWait('create', { kind: 'mcp', targetId: mcpId, ...draft, _callerSessionId: getCallerSessionId() }, signalOf(extra))),
)

export const listProxyRulesTool = tool(
  'list_proxy_rules',
  'List the rules that apply to your requests on a connected account (kind "api", targetId = account id) or remote MCP server (kind "mcp", targetId = MCP id). Rules you wrote come with their code or prompt, patterns, tests and the user-facing description; other rules show only their id, name and effect.',
  { kind: z.enum(['api', 'mcp']), targetId: z.string() },
  async (args) => jsonResult(await callRulesHost('list', args)),
)

export const makeDeleteProxyRuleTool = (getCallerSessionId: () => string) => tool(
  'delete_proxy_rule',
  'Ask the user to delete a rule that applies to your requests. The user must approve; this call blocks until they decide (up to 5 minutes). Never ask to delete a require rule to get a request through.',
  { ruleId: z.string() },
  async (args, extra) => jsonResult(await proposeAndWait('delete', { ...args, _callerSessionId: getCallerSessionId() }, signalOf(extra))),
)
