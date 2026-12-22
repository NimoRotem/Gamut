// @libsql-must-pass
import { agents } from '@shared/lib/agent-actor'
/**
 * The x-agent service seen from its callers, including a user caller's
 * authorization through its own agent_acl role.
 * The agent-facing wire contract is pinned by src/api/routes/x-agent.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { backgroundSettled } from '@shared/lib/background'
import { randomUUID } from 'crypto'
import * as schema from '../../db/schema'
import type { AppDatabase } from '../../db/drivers/types'
import { createTestDatabase, type TestDatabase } from '../../db/testing/create-test-database'
import type { AgentRole } from '@shared/lib/types/agent'

let testDb: AppDatabase
let handle: TestDatabase

vi.mock('@shared/lib/db', () => ({
  get db() { return testDb },
}))

let authModeEnabled = false
vi.mock('@shared/lib/auth/mode', () => ({
  isAuthMode: () => authModeEnabled,
}))

vi.mock('@shared/lib/error-reporting', () => ({
  captureException: vi.fn(),
}))

const { mockEvaluatePolicy, mockRequestXAgent, mockWithdrawReview } = vi.hoisted(() => ({
  mockEvaluatePolicy: vi.fn(async (..._args: unknown[]): Promise<'allow' | 'block' | 'review'> => 'allow'),
  mockRequestXAgent: vi.fn(),
  mockWithdrawReview: vi.fn(),
}))
vi.mock('@shared/lib/services/x-agent-policy-service', () => ({
  evaluate: (...args: unknown[]) => mockEvaluatePolicy(...args),
  // As a row naming the target: these tests are not about the owners' role on it.
  evaluateWithScope: async (...args: unknown[]) => ({ decision: await mockEvaluatePolicy(...args), scope: 'agent' }),
}))

vi.mock('@shared/lib/services/agent-service', () => ({
  listAgents: async () => [
    { slug: TARGET, name: 'Target', description: 'the target' },
    { slug: OTHER, name: 'Other', description: 'another agent' },
  ],
  getAgentRecord: async (slug: string) => ({ slug, name: slug }),
}))

// A new session's start: settings, secrets and the model resolve, all neutral.
vi.mock('@shared/lib/config/settings', () => ({ getSettings: async () => ({ app: {} }) }))
vi.mock('@shared/lib/services/secrets-service', () => ({ getSecretEnvVars: async () => [] }))
vi.mock('@shared/lib/llm-provider/connection-runtime', () => ({ bindAgentModelChoice: async () => ({}) }))
vi.mock('@shared/lib/services/session-defaults', () => ({
  resolveSessionDefaults: async () => ({
    agentPrefs: {},
    agentLimits: {},
    customEnvVars: undefined,
    maxBrowserTabs: undefined,
    models: {},
    resolve: async () => ({ model: 'sonnet' }),
  }),
}))
vi.mock('@shared/lib/notifications/global-feed', () => ({ globalFeed: { publish: vi.fn() } }))

const sendersLookup = vi.hoisted(() => ({ fails: false }))
vi.mock('@shared/lib/services/message-author-annotation-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/lib/services/message-author-annotation-service')>()
  return {
    ...actual,
    transcriptSenders: async (...args: Parameters<typeof actual.transcriptSenders>) => {
      if (sendersLookup.fails) throw new Error('db down')
      return actual.transcriptSenders(...args)
    },
  }
})

const TARGET = 'target-agent'
const OTHER = 'other-agent'
const CALLER_AGENT = 'caller-agent'
const USER_ID = 'user-1'
const SESSION_ID = 'session-1'
const NEW_SESSION_ID = 'session-new'

// The target agent, as the operations reach it.
const mockDeliver = vi.fn(async (..._args: unknown[]) => {})
const mockStart = vi.fn(async (..._args: unknown[]) => ({ id: NEW_SESSION_ID }))
const fakeActor = {
  container: { start: vi.fn(async () => {}) },
  files: {
    readSized: vi.fn(async () => ({ size: 4, stream: new Blob(['data']).stream() })),
  },
  live: async () => ({ activeSessionIds: [] as string[] }),
  listing: async () => ({
    live: { activeSessionIds: [], awaitingSessionIds: [], pendingReviews: [] },
    sessions: { sessionIds: [], sessionCount: 0, lastActivityAt: null, metadata: {} },
    artifacts: { dashboards: [], widgets: [] },
  }),
  inputs: {
    reviews: {
      requestXAgent: (...args: unknown[]) => mockRequestXAgent(...args),
      withdraw: (...args: unknown[]) => mockWithdrawReview(...args),
      takeDecisionDetail: async () => ({}),
    },
  },
  sessions: {
    isKnown: vi.fn(async () => true),
    // The invoked session, as the look after its wait opens reads it: just active, so no notice.
    get: vi.fn(async () => ({ id: SESSION_ID, lastActivityAt: new Date() })),
    attach: vi.fn(async () => {}),
    metadata: vi.fn(async () => null),
    recordInvocation: vi.fn(async (..._args: unknown[]) => {}),
    broadcastUpdate: vi.fn(async () => {}),
    list: vi.fn(async (): Promise<Array<Record<string, unknown>>> => [{ id: SESSION_ID, name: 'A session', createdAt: new Date(0), lastActivityAt: new Date(0) }]),
    readMetadata: vi.fn(async (): Promise<Record<string, Record<string, unknown>>> => ({})),
    live: vi.fn(async () => ({ isActive: false, isAwaitingInput: false, openRequests: [] })),
    start: (...args: unknown[]) => mockStart(...args),
  },
  messages: {
    broadcastEvent: vi.fn(async () => {}),
    findLastEntry: vi.fn(async () => undefined),
    deliver: (...args: unknown[]) => mockDeliver(...args),
    transcriptView: vi.fn(async (): Promise<{ messages: Array<Record<string, unknown>>; total: number; deliveredFiles: [] }> => ({ messages: [], total: 0, deliveredFiles: [] })),
    findDeliveredFile: vi.fn(async () => ({ id: 'd1', filename: 'out.txt', sizeBytes: 4, filePath: '/workspace/out.txt' })),
  },
}

vi.mock('@shared/lib/agent-actor', () => ({
  agents: {
    resolveRecord: async (slug: string) => ([TARGET, OTHER, CALLER_AGENT].includes(slug) ? { ...fakeActor, slug, name: slug } : null),
    resolveMany: async (ids: string[]) => new Map(ids.map((slug) => [slug, [TARGET, OTHER, CALLER_AGENT].includes(slug) ? { ...fakeActor, slug, name: slug } : null])),
    require: () => fakeActor,
    get: async () => fakeActor,
    getMany: async (slugs: string[]) => slugs.filter((slug) => [TARGET, OTHER, CALLER_AGENT].includes(slug)).map((slug) => ({ ...fakeActor, slug, name: slug })),
  },
}))

import { userXAgentCaller, agentXAgentCaller, type XAgentCaller } from './caller'
import { getTargetSessions, getTargetTranscript, listVisibleAgents, openDeliveredFile, toListedAgent } from './operations'
import { invokeAgent } from './invoke'
import { readLastAssistantReply } from './last-assistant-reply'
import { currentAgentSlug, runWithAgent } from '@shared/lib/platform-attribution/request-context'

async function seedRole(userId: string, agentSlug: string, role: AgentRole) {
  await testDb.insert(schema.agentAcl).values({ id: randomUUID(), userId, agentSlug, role, createdAt: new Date() })
}

/** What the operation handed the target's sessions.start. */
function lastStart(): { name: string; metadata: Record<string, unknown> } {
  return mockStart.mock.calls.at(-1)?.[0] as { name: string; metadata: Record<string, unknown> }
}

beforeEach(async () => {
  handle = await createTestDatabase()
  testDb = handle.db
  await testDb.insert(schema.user).values([
    { id: USER_ID, name: 'User', email: 'user@test', emailVerified: false },
  ])
  await testDb.insert(schema.agents).values(
    [TARGET, OTHER, CALLER_AGENT].map((slug) => ({ slug, name: slug, createdAt: new Date(), runtime: 'local' })),
  )
  authModeEnabled = false
  vi.clearAllMocks()
  mockEvaluatePolicy.mockResolvedValue('allow')
  mockStart.mockResolvedValue({ id: NEW_SESSION_ID })
})

afterEach(async () => {
  await backgroundSettled()
  await handle.close()
})

describe('caller session invocation references', () => {
  const caller = agentXAgentCaller(CALLER_AGENT, 'calling-session')

  it.each([
    [undefined, NEW_SESSION_ID],
    [SESSION_ID, SESSION_ID],
  ])('records an accepted call to %s', async (sessionId, expectedId) => {
    const result = await invokeAgent(caller, { slug: TARGET, prompt: 'Research the topic', sessionId, callerToolUseId: 'tool-123' })
    expect(result.ok).toBe(true)
    expect(fakeActor.sessions.recordInvocation).toHaveBeenCalledWith('calling-session', {
      agentSlug: TARGET, sessionId: expectedId, toolUseId: 'tool-123', prompt: 'Research the topic', calledAt: expect.any(String),
    })
    expect(fakeActor.messages.broadcastEvent).toHaveBeenCalledWith('calling-session', { type: 'agent_invoked' })
  })

  it('keeps self-invocations in history without asking the tray to open', async () => {
    const result = await invokeAgent(caller, { slug: CALLER_AGENT, prompt: 'Start a worker' })
    expect(result.ok).toBe(true)
    expect(fakeActor.sessions.recordInvocation).toHaveBeenCalledOnce()
    expect(fakeActor.messages.broadcastEvent).not.toHaveBeenCalled()
  })

  it('creates no reference when the continuation cannot be delivered', async () => {
    mockDeliver.mockRejectedValueOnce(new Error('Container unavailable'))
    const result = await invokeAgent(caller, { slug: TARGET, prompt: 'Continue', sessionId: SESSION_ID })
    expect(result.ok).toBe(false)
    expect(fakeActor.sessions.recordInvocation).not.toHaveBeenCalled()
    expect(fakeActor.messages.broadcastEvent).not.toHaveBeenCalled()
  })
})

describe('an agent caller that gives up on its invoke', () => {
  it('takes its approval card down, and nothing is delivered', async () => {
    mockEvaluatePolicy.mockResolvedValue('review')
    let withdrawn = () => {}
    mockRequestXAgent.mockImplementation(() => new Promise((resolve) => { withdrawn = () => resolve('withdrawn') }))
    mockWithdrawReview.mockImplementation(() => withdrawn())
    const request = new AbortController()

    const result = invokeAgent(agentXAgentCaller(CALLER_AGENT, 'calling-session'), { slug: TARGET, prompt: 'hi', signal: request.signal })
    await vi.waitFor(() => expect(mockRequestXAgent).toHaveBeenCalledOnce())
    request.abort()

    expect(await result).toEqual({ ok: false, status: 403, error: 'Request aborted' })
    expect(mockWithdrawReview).toHaveBeenCalledOnce()
    expect(mockStart).not.toHaveBeenCalled()
  })
})

describe('a user caller is authorized by its own role on the target', () => {
  beforeEach(() => {
    authModeEnabled = true
  })

  const user = (isAdmin = false): XAgentCaller => userXAgentCaller({ userId: USER_ID, isAdmin })
  const read = (caller: XAgentCaller) => getTargetSessions(caller, { slug: TARGET, limit: 50, offset: 0 })
  const transcript = (caller: XAgentCaller) => getTargetTranscript(caller, { slug: TARGET, sessionId: SESSION_ID })
  const invoke = (caller: XAgentCaller) => invokeAgent(caller, { slug: TARGET, prompt: 'hi', sessionId: SESSION_ID })

  it('a viewer can read sessions and transcripts but not invoke', async () => {
    await seedRole(USER_ID, TARGET, 'viewer')
    expect((await read(user())).ok).toBe(true)
    expect((await transcript(user())).ok).toBe(true)
    expect(await invoke(user())).toEqual({ ok: false, status: 403, error: 'Forbidden: caller has no user access to target agent' })
    expect(mockDeliver).not.toHaveBeenCalled()
  })

  it('a user can invoke', async () => {
    await seedRole(USER_ID, TARGET, 'user')
    expect(await invoke(user())).toEqual({ ok: true, value: { sessionId: SESSION_ID, status: 'running' } })
    expect(mockDeliver).toHaveBeenCalledTimes(1)
  })

  it("runs the target's start and delivery as the target's work, for a person or an agent caller", async () => {
    await seedRole(USER_ID, TARGET, 'owner')
    await seedRole(USER_ID, CALLER_AGENT, 'owner')
    const seen: Array<string | null> = []
    const record = async () => { seen.push(currentAgentSlug()) }
    fakeActor.container.start.mockImplementationOnce(record).mockImplementationOnce(record)
    mockDeliver.mockImplementationOnce(record).mockImplementationOnce(record)
    await invoke(user())
    // An agent's invoke runs inside its own gate's scope: the target's scope wins inside, the caller's returns after.
    await runWithAgent(CALLER_AGENT, async () => {
      await invokeAgent(agentXAgentCaller(CALLER_AGENT), { slug: TARGET, prompt: 'hi', sessionId: SESSION_ID })
      seen.push(currentAgentSlug())
    })
    expect(seen).toEqual([TARGET, TARGET, TARGET, TARGET, CALLER_AGENT])
  })

  it('no role on the target is refused everywhere', async () => {
    await seedRole(USER_ID, OTHER, 'owner')
    const refused = { ok: false, status: 403, error: 'Forbidden: caller has no access to target agent' }
    expect(await read(user())).toEqual(refused)
    expect(await transcript(user())).toEqual(refused)
    expect(await openDeliveredFile(user(), { slug: TARGET, sessionId: SESSION_ID, deliveryId: 'd1' })).toEqual(refused)
    expect(await invoke(user())).toEqual({ ok: false, status: 403, error: 'Forbidden: caller has no user access to target agent' })
  })

  it('lists only the agents the user can read', async () => {
    await seedRole(USER_ID, TARGET, 'viewer')
    const result = await listVisibleAgents(user())
    expect(result.ok && result.value.agents.map((a) => a.name)).toEqual(['Target'])
  })

  it('an admin passes without a role', async () => {
    expect((await read(user(true))).ok).toBe(true)
    expect((await invoke(user(true))).ok).toBe(true)
  })

  it('the local user passes in non-auth mode', async () => {
    authModeEnabled = false
    const local = userXAgentCaller({ userId: 'local' })
    expect((await read(local)).ok).toBe(true)
    expect((await invoke(local)).ok).toBe(true)
  })

  it('a user caller can download a delivered file it can read', async () => {
    await seedRole(USER_ID, TARGET, 'viewer')
    const result = await openDeliveredFile(user(), { slug: TARGET, sessionId: SESSION_ID, deliveryId: 'd1' })
    if (!result.ok) throw new Error(result.error)
    expect(result.value.filename).toBe('out.txt')
    expect(result.value.sizeBytes).toBe(4)
    expect(await new Response(result.value.body).text()).toBe('data')
  })

  it('refuses attachments from a user caller', async () => {
    await seedRole(USER_ID, TARGET, 'user')
    expect(await invokeAgent(user(), { slug: TARGET, prompt: 'hi', attachments: ['/workspace/a.txt'] }))
      .toEqual({ ok: false, status: 400, error: 'Attachments can only be sent by an agent.' })
    expect(mockStart).not.toHaveBeenCalled()
  })

  it('a user caller must name its target', async () => {
    await seedRole(USER_ID, TARGET, 'owner')
    expect(await invokeAgent(user(), { prompt: 'hi' })).toEqual({ ok: false, status: 404, error: 'Target agent not found' })
  })

  it('no agent policy is consulted and no review is raised', async () => {
    await seedRole(USER_ID, TARGET, 'owner')
    mockEvaluatePolicy.mockResolvedValue('block')
    expect((await listVisibleAgents(user())).ok).toBe(true)
    expect((await read(user())).ok).toBe(true)
    expect((await transcript(user())).ok).toBe(true)
    expect((await invoke(user())).ok).toBe(true)
    expect(mockEvaluatePolicy).not.toHaveBeenCalled()
    expect(mockRequestXAgent).not.toHaveBeenCalled()
  })

  it('an agent caller, by contrast, is held to the policy', async () => {
    await seedRole(USER_ID, CALLER_AGENT, 'owner')
    await seedRole(USER_ID, TARGET, 'owner')
    mockEvaluatePolicy.mockResolvedValue('block')
    expect(await read(agentXAgentCaller(CALLER_AGENT))).toEqual({ ok: false, status: 403, error: 'Blocked by policy' })
    expect(mockEvaluatePolicy).toHaveBeenCalled()
  })
})

describe('a user caller starting a new session', () => {
  beforeEach(async () => {
    authModeEnabled = true
    await seedRole(USER_ID, TARGET, 'user')
  })

  it('names and registers it with the neutral defaults, created by and attributed to the user', async () => {
    const result = await invokeAgent(userXAgentCaller({ userId: USER_ID }), { slug: TARGET, prompt: 'hi' })
    expect(result).toEqual({ ok: true, value: { sessionId: NEW_SESSION_ID, status: 'running' } })
    expect(lastStart().name).toBe('New session')
    expect(lastStart().metadata).toEqual({ createdByUserId: USER_ID })
    const authors = await testDb.select().from(schema.messageAuthor).all()
    expect(authors).toHaveLength(1)
    expect(authors[0]).toMatchObject({ sessionId: NEW_SESSION_ID, agentSlug: TARGET, userId: USER_ID, billedUserId: null, authorAgentSlug: null })
  })

  it('takes the name and metadata the caller supplies', async () => {
    const caller = userXAgentCaller({ userId: USER_ID, sessionName: 'From MCP', sessionMetadata: { starred: true } })
    await invokeAgent(caller, { slug: TARGET, prompt: 'hi' })
    expect(lastStart().name).toBe('From MCP')
    expect(lastStart().metadata).toEqual({ starred: true, createdByUserId: USER_ID })
  })

  it('drops the service-owned keys from supplied metadata', async () => {
    const caller = userXAgentCaller({
      userId: USER_ID,
      sessionMetadata: { invokedByAgentSlug: CALLER_AGENT, createdByUserId: 'someone-else', starred: true },
    })
    await invokeAgent(caller, { slug: TARGET, prompt: 'hi' })
    expect(lastStart().metadata).toEqual({ starred: true, createdByUserId: USER_ID })
  })

  it('a message to an existing session carries none of the caller\'s metadata: the session keeps its own origin', async () => {
    const caller = userXAgentCaller({ userId: USER_ID, sessionName: 'From MCP', sessionMetadata: { mcpInvocation: { userId: USER_ID, clientName: 'Codex' } } })
    mockStart.mockClear()
    mockDeliver.mockClear()
    const result = await invokeAgent(caller, { slug: TARGET, prompt: 'hi', sessionId: SESSION_ID })
    expect(result).toEqual({ ok: true, value: { sessionId: SESSION_ID, status: 'running' } })
    expect(mockStart).not.toHaveBeenCalled()
    expect(mockDeliver).toHaveBeenCalledTimes(1)
    const request = mockDeliver.mock.calls[0][0] as Record<string, unknown>
    // No metadata written, no promotion, no rename: only the message goes.
    expect(request.metadataUpdates).toBeUndefined()
    expect(request.promote).toBeUndefined()
    expect(JSON.stringify(request)).not.toContain('mcpInvocation')
  })

  it('drops them even when the service has no creator to record', async () => {
    authModeEnabled = false
    const caller = userXAgentCaller({ userId: 'local', sessionMetadata: { invokedByAgentSlug: CALLER_AGENT, createdByUserId: 'someone-else' } })
    await invokeAgent(caller, { slug: TARGET, prompt: 'hi' })
    expect(lastStart().metadata).toEqual({})
  })
})

describe('the last assistant reply after a boundary', () => {
  const findLastEntry = fakeActor.messages.findLastEntry as unknown as ReturnType<typeof vi.fn>
  const assistant = (uuid: string, content: unknown, extra: Record<string, unknown> = {}) => ({ type: 'assistant', uuid, message: { content }, ...extra })

  afterEach(() => {
    findLastEntry.mockReset()
    findLastEntry.mockImplementation(async () => undefined)
  })

  it('reads up to the given attempts at the given interval while the boundary is still last, then gives up', async () => {
    findLastEntry.mockImplementation(async () => assistant('old', 'previous answer'))
    const started = Date.now()
    expect(await readLastAssistantReply(await agents.require(TARGET), SESSION_ID, { boundaryUuid: 'old', attempts: 3, intervalMs: 20 })).toBeNull()
    expect(findLastEntry).toHaveBeenCalledTimes(3)
    expect(Date.now() - started).toBeGreaterThanOrEqual(35)
  })

  it('answers the newer entry with its uuid, spoken text and API-error flag', async () => {
    findLastEntry
      .mockImplementationOnce(async () => assistant('old', 'previous answer'))
      .mockImplementationOnce(async () => assistant('new', [{ type: 'text', text: 'Overloaded' }, { type: 'tool_use', name: 'Read', id: 't', input: {} }], { isApiErrorMessage: true }))
    expect(await readLastAssistantReply(await agents.require(TARGET), SESSION_ID, { boundaryUuid: 'old', attempts: 3, intervalMs: 5 })).toEqual({
      uuid: 'new', role: 'assistant', content: 'Overloaded\n[tool_use: Read]', spoken: 'Overloaded', toolName: 'Read', isApiErrorMessage: true,
    })
  })

  it('counts a system entry as the reply by default', async () => {
    findLastEntry.mockImplementation(async () => ({ type: 'system', uuid: 'sys', subtype: 'compact_boundary' }))
    expect(await readLastAssistantReply(await agents.require(TARGET), SESSION_ID)).toMatchObject({ role: 'system', content: '[context compacted]' })
    expect(await readLastAssistantReply(await agents.require(TARGET), SESSION_ID, { attempts: 1, includeSystem: false })).toBeNull()
  })
})

describe('toListedAgent', () => {
  it('caps the roster at 25 with people first, counts automated sessions, and treats a pending review as needing input', () => {
    const people = Array.from({ length: 26 }, (_, i) => ({ id: `u${i}`, name: `Person ${i}`, email: `p${i}@test`, image: null, avatarColor: 'tonal-blue' as const, role: 'user' as const, ...(i === 0 && { invited: true as const }) }))
    const agent = toListedAgent(
      { slug: TARGET, name: 'Target', avatar: { color: 'tonal-red', shape: 'squircle' }, createdAt: new Date(0), placement: { runtime: 'local', workspaceHandle: null } },
      {
        live: { container: { status: 'stopped', port: null, healthWarnings: [], missingDrives: [], stale: false, idleSince: null }, activeSessionIds: [], awaitingSessionIds: [], openRequests: [], pendingReviews: [{ id: 'r1', displayText: 'GET /x' }] },
        sessions: { sessionIds: ['s1', 's2'], sessionCount: 2, lastActivityAt: new Date(5), metadata: { s2: { isScheduledExecution: true } } },
        artifacts: { dashboards: [{ slug: 'pipeline', name: '', description: '', status: 'stopped', port: 0 }], widgets: [] },
        refreshingWidgets: [],
      },
      people,
      [{ slug: OTHER, name: 'Other', avatar: { color: 'tonal-red', shape: 'squircle' }, role: 'user', readDecision: 'allow' }],
      ['gmail'],
    )
    expect(agent.members).toHaveLength(25)
    expect(agent.members.every((m) => m.kind === 'person')).toBe(true)
    expect(agent.members[0]).toEqual({ name: 'Person 0', role: 'user', invited: true, kind: 'person' })
    expect(agent).toMatchObject({ memberCount: 27, needsInput: true, running: false, sessionCount: 2, automatedSessionCount: 1, dashboards: ['pipeline'] })
    expect(JSON.stringify(agent)).not.toContain('@test')
  })
})

describe('what a reader sees of who spoke and how a session started', () => {
  const caller = () => agentXAgentCaller(CALLER_AGENT)

  it('names the recorded sender on its line: a person by id and name, an agent by slug, an integration by provider, never email or the card', async () => {
    authModeEnabled = true
    await seedRole(USER_ID, CALLER_AGENT, 'owner')
    await seedRole(USER_ID, TARGET, 'viewer')
    await testDb.insert(schema.messageAuthor).values([
      { id: 'm-person', sessionId: SESSION_ID, agentSlug: TARGET, userId: USER_ID },
      { id: 'm-notice', sessionId: SESSION_ID, agentSlug: TARGET, userId: USER_ID },
      { id: 'm-agent', sessionId: SESSION_ID, agentSlug: TARGET, authorAgentSlug: OTHER, billedUserId: USER_ID },
      {
        id: 'm-slack', sessionId: SESSION_ID, agentSlug: TARGET, integrationId: 'int-1',
        display: JSON.stringify({
          version: 1,
          integration: { id: 'int-1', name: 'Team Slack', provider: 'slack', family: 'chat' },
          event: { type: 'message', label: 'Message' },
          request: { text: 'hi', author: { name: 'Dana Card' } },
          source: { kind: 'direct' },
        }),
      },
    ])
    fakeActor.messages.transcriptView.mockResolvedValueOnce({
      messages: [
        { id: 'm-person', role: 'user', content: 'rebase please', at: '2026-11-12T18:12:00.000Z' },
        { id: 'm-notice', role: 'user', content: 'sign-in request', kind: 'system' },
        { id: 'm-agent', role: 'user', content: 'from another agent' },
        { id: 'm-slack', role: 'user', content: 'hi' },
        { id: 'm-none', role: 'user', content: 'nobody recorded' },
        { id: 'a-1', role: 'assistant', content: 'done' },
      ],
      total: 6,
      deliveredFiles: [],
    })
    const result = await getTargetTranscript(caller(), { slug: TARGET, sessionId: SESSION_ID })
    expect(result.ok && result.value.messages).toEqual([
      { role: 'user', content: 'rebase please', at: '2026-11-12T18:12:00.000Z', sender: { kind: 'person', id: USER_ID, name: 'User' } },
      { role: 'user', content: 'sign-in request', kind: 'system', sender: { kind: 'person', id: USER_ID, name: 'User' } },
      { role: 'user', content: 'from another agent', sender: { kind: 'agent', slug: OTHER } },
      { role: 'user', content: 'hi', sender: { kind: 'integration', provider: 'slack' } },
      { role: 'user', content: 'nobody recorded' },
      { role: 'assistant', content: 'done' },
    ])
    expect(JSON.stringify(result)).not.toMatch(/user@test|Dana Card|Team Slack/)
  })

  it('says how each session started, and which agent started one', async () => {
    fakeActor.sessions.list.mockResolvedValueOnce([
      { id: SESSION_ID, name: 'Chat', createdAt: new Date(0), lastActivityAt: new Date(0), origin: 'user' },
      { id: 'session-2', name: 'Invoked', createdAt: new Date(0), lastActivityAt: new Date(0), origin: 'agent' },
    ])
    fakeActor.sessions.readMetadata.mockResolvedValueOnce({ 'session-2': { invokedByAgentSlug: OTHER } })
    const result = await getTargetSessions(caller(), { slug: TARGET, limit: 50, offset: 0 })
    expect(result.ok && result.value.sessions.map(({ origin, invokedBy }) => ({ origin, invokedBy }))).toEqual([
      { origin: 'user', invokedBy: undefined },
      { origin: 'agent', invokedBy: OTHER },
    ])
  })

  it('reads the transcript without senders when their lookup fails outside auth, and fails it with auth', async () => {
    const lines = { messages: [{ id: 'm-1', role: 'user', content: 'hi' }], total: 1, deliveredFiles: [] as [] }
    sendersLookup.fails = true
    try {
      fakeActor.messages.transcriptView.mockResolvedValueOnce(lines)
      const local = await getTargetTranscript(caller(), { slug: TARGET, sessionId: SESSION_ID })
      expect(local.ok && local.value.messages).toEqual([{ role: 'user', content: 'hi' }])

      authModeEnabled = true
      await seedRole(USER_ID, CALLER_AGENT, 'owner')
      await seedRole(USER_ID, TARGET, 'viewer')
      fakeActor.messages.transcriptView.mockResolvedValueOnce(lines)
      await expect(getTargetTranscript(caller(), { slug: TARGET, sessionId: SESSION_ID })).rejects.toThrow('db down')
    } finally {
      sendersLookup.fails = false
    }
  })
})
