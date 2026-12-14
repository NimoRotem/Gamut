/**
 * X-Agent route tests.
 *
 * Strategy: real in-memory SQLite for proxyTokens / agentAcl / xAgentPolicies
 * (so policy + ACL logic is exercised end-to-end). Mock the file-based agent/session
 * services, the container and the agents' live sessions.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { Hono } from 'hono'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import Database from 'better-sqlite3'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { randomUUID } from 'crypto'
import { agentRegistry } from '@shared/lib/agent-actor/registry'
import type { FileOps, OpenFile, StoreFileOps } from '@shared/lib/agent-actor/types'
import type { LocalAgentActor } from '@shared/lib/agent-actor/local-agent-actor'
import type { XAgentReviewRequest } from '@shared/lib/proxy/x-agent-review'
import { WorkspaceFileError } from '@shared/lib/agent-actor/workspace-path'
import { MessageNotAcceptedError } from '@shared/lib/container/message-dispatch-error'
import * as schema from '@shared/lib/db/schema'

// Shrink the readLastAssistantMessage retry budget in tests (default is 10×500ms).
// Hoisted via vi.hoisted so it runs before the x-agent module reads these envs.
vi.hoisted(() => {
  process.env.X_AGENT_READ_RETRY_ATTEMPTS = '4'
  process.env.X_AGENT_READ_RETRY_INTERVAL_MS = '50'
  process.env.X_AGENT_SUBSCRIBE_TIMEOUT_MS = '150'
})

// ----------------------------------------------------------------------------
// Mocks (must be set up BEFORE importing the route)
// ----------------------------------------------------------------------------

let testDir: string
let testDb: ReturnType<typeof drizzle>
let testSqlite: InstanceType<typeof Database>
let prevDataDir: string | undefined

vi.mock('@shared/lib/db', async () => ({
  get db() {
    return testDb
  },
}))

// Auth mode toggle
let authModeEnabled = false
vi.mock('@shared/lib/auth/mode', () => ({
  isAuthMode: () => authModeEnabled,
}))

// Proxy token validation — returns the caller agent slug (or null)
vi.mock('@shared/lib/proxy/token-store', () => ({
  validateProxyToken: vi.fn(async (token: string): Promise<string | null> => {
    const rows = testDb
      .select()
      .from(schema.proxyTokens)
      .where(undefined as never)
      .all() as schema.ProxyToken[]
    const match = rows.find((r) => r.token === token)
    return match ? match.agentSlug : null
  }),
}))

// Agent service (file-based)
const mockGetAgent = vi.fn()
const mockListAgents = vi.fn()
const mockCreateAgent = vi.fn()
// The route reads identity from the catalog record; the fixtures below are
// still written as AGENTS.md-shaped agents and projected here.
type AgentFixture = { slug: string; frontmatter: { name: string; description?: string; createdAt?: string } }
const recordOf = (agent: AgentFixture | null | undefined) =>
  agent
    ? {
        slug: agent.slug,
        name: agent.frontmatter.name,
        description: agent.frontmatter.description,
        createdAt: new Date(agent.frontmatter.createdAt ?? 0),
        placement: { runtime: 'local', workspaceHandle: null },
      }
    : null
vi.mock('@shared/lib/services/agent-service', () => ({
  getAgentRecord: async (...args: unknown[]) => recordOf(await mockGetAgent(...args)),
  listAgents: async (...args: unknown[]) => ((await mockListAgents(...args)) as AgentFixture[]).map(recordOf),
  createAgent: (...args: unknown[]) => mockCreateAgent(...args),
}))

// Session service (file-based)
const mockListSessions = vi.fn((..._args: unknown[]): unknown => undefined)
const mockGetTranscript = vi.fn((..._args: unknown[]): unknown => undefined)
const mockRegisterSession = vi.fn(async (..._args: unknown[]) => {})
const mockUpdateSessionMetadata = vi.fn(async (..._args: unknown[]) => {})
const mockGetSessionMetadata = vi.fn(async (..._args: unknown[]): Promise<unknown> => null)
const mockSessionIsKnown = vi.fn(async (..._args: unknown[]) => true)
vi.mock('@shared/lib/services/session-service', () => ({
  listSessions: (...args: unknown[]) => mockListSessions(...args),
  getSessionMessagesWithCompact: (...args: unknown[]) => mockGetTranscript(...args),
  streamSessionMessagesWithCompact: async function* (...args: unknown[]) {
    yield* ((await mockGetTranscript(...args)) ?? []) as unknown[]
  },
  // Backed by the same transcript fixture so tests control both read paths.
  findLastSessionEntry: async (
    slug: unknown,
    sessionId: unknown,
    predicate: (entry: unknown) => boolean,
  ) => {
    const entries = ((await mockGetTranscript(slug, sessionId)) ?? []) as unknown[]
    for (let i = entries.length - 1; i >= 0; i--) {
      if (predicate(entries[i])) return entries[i]
    }
    return null
  },
  registerSession: (...args: unknown[]) => mockRegisterSession(...args),
  finalizeAutomationStatus: vi.fn(async () => 'not-automation'),
  updateSessionMetadata: (...args: unknown[]) => mockUpdateSessionMetadata(...args),
  getSessionMetadata: (...args: unknown[]) => mockGetSessionMetadata(...args),
  sessionIsKnown: (...args: unknown[]) => mockSessionIsKnown(...args),
  getSessionSummary: async () => ({ sessionIds: [], sessionCount: 0, lastActivityAt: null, metadata: {} }),
  // The look at an invoked session after its wait opens finds it gone, so no notice joins a test's sends.
  getSession: async () => null,
}))

function openBytes(bytes: Uint8Array | string, size?: number, body?: ReadableStream<Uint8Array>): OpenFile {
  const data = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes
  return {
    size: async () => size ?? data.length,
    stream: () => body ?? new Response(new Uint8Array(data)).body!,
    close: vi.fn(async () => {}),
    readAt: vi.fn(),
  }
}
const mockSourceOpen = vi.fn<StoreFileOps['open']>()
const mockTargetOpen = vi.fn<StoreFileOps['open']>()
const mockTargetWrite = vi.fn<FileOps['write']>()
const mockTargetDelete = vi.fn<FileOps['delete']>()

// Container manager
const mockCreateSession = vi.fn((..._args: unknown[]): unknown => undefined)
const mockSendMessage = vi.fn((..._args: unknown[]): unknown => undefined)
const mockDeleteSession = vi.fn(async (..._args: unknown[]) => true)
const mockTargetFetch = vi.fn(async (_path: string, _init?: RequestInit): Promise<Response> => Response.json({ success: true }))
const mockEnsureRunning = vi.fn(async (..._args: unknown[]) => ({
  createSession: (...args: unknown[]) => mockCreateSession(...args),
  sendMessage: (...args: unknown[]) => mockSendMessage(...args),
  deleteSession: (...args: unknown[]) => mockDeleteSession(...args),
  fetch: (fetchPath: string, init?: RequestInit) => mockTargetFetch(fetchPath, init),
}))
// The actor reaches the container client through getClient after start();
// hand back whatever ensureRunning last resolved to.
let mockClient: unknown
vi.mock('@shared/lib/container/container-host', async () => {
  const { hostFromManagerMock } = await import('@shared/lib/agent-actor/testing/host-from-manager-mock')
  return {
    containerHost: hostFromManagerMock({
      ensureRunning: async (...args: unknown[]) => {
        mockClient = await mockEnsureRunning(...args)
        return mockClient
      },
      getClient: () => mockClient,
    }),
  }
})

// Live sessions
const mockIsSessionActive = vi.fn((_agentSlug?: string, _sessionId?: string): boolean => false)
const mockActiveIds = vi.fn((_agentSlug: string): string[] => [])
const mockIsSessionAwaitingInput = vi.fn((_agentSlug?: string, _sessionId?: string): boolean => false)
const mockWaitForIdle = vi.fn(async (..._args: unknown[]): Promise<'idle' | 'timeout'> => 'idle')
const mockSubscribeToSession = vi.fn(async (..._args: unknown[]) => {})
const mockMarkSessionActive = vi.fn()
const mockMarkSessionIdle = vi.fn()
const mockPublishGlobal = vi.fn()
const mockPublishToUsers = vi.fn()
vi.mock('@shared/lib/notifications/global-feed', () => ({
  globalFeed: {
    publish: (...args: unknown[]) => mockPublishGlobal(...args),
    publishToUsers: (...args: unknown[]) => mockPublishToUsers(...args),
  },
}))

vi.mock('@shared/lib/agent-actor/live/live-sessions', async () => ({
  LiveSessions: (await import('@shared/lib/agent-actor/testing/live-sessions-double')).liveSessionsDouble({
    markSending: (agentSlug, sessionId) => {
      const queued = mockIsSessionActive(agentSlug, sessionId)
      mockMarkSessionActive(agentSlug, sessionId)
      return { queued, rollback: () => mockMarkSessionIdle(agentSlug, sessionId) }
    },
    isActive: (agentSlug, sessionId) => mockIsSessionActive(agentSlug, sessionId),
    activeIds: (agentSlug) => mockActiveIds(agentSlug),
    isAwaitingInput: (agentSlug, sessionId) => mockIsSessionAwaitingInput(agentSlug, sessionId),
    waitForIdle: (...args) => mockWaitForIdle(...args),
    subscribe: (...args) => mockSubscribeToSession(...args),
    markActive: (...args) => mockMarkSessionActive(...args),
    markIdle: (...args) => mockMarkSessionIdle(...args),
  }),
}))

// Settings + secrets (only used by invoke for new sessions)
vi.mock('@shared/lib/config/settings', () => ({
  getTeamBrain: async () => null,
  getEffectiveModels: async () => ({ agentModel: 'sonnet', browserModel: 'sonnet', agentEffort: 'medium' }),
  effectiveModelsFrom: () => ({ agentModel: 'sonnet', browserModel: 'sonnet', agentEffort: 'medium' }),
  getEffectiveAgentLimits: async () => ({}),
  getCustomEnvVars: async () => ({}),
  getSettings: async () => ({ app: {} }),
}))
vi.mock('@shared/lib/services/secrets-service', () => ({
  getSecretEnvVars: vi.fn(async () => []),
}))

// Agent preferences (file-based) — per-agent default model/effort
const mockReadAgentPreferences = vi.fn(async (..._args: unknown[]): Promise<Record<string, unknown>> => ({}))
vi.mock('@shared/lib/services/agent-preferences-service', () => ({
  readAgentPreferences: (...args: unknown[]) => mockReadAgentPreferences(...args),
}))

// The model check and resolve, real unless a test overrides one call: these
// tests run without connections, where every name binds and every pick runs.
const { mockBindAgentModelChoice, mockResolveConnectionRuntimeInherit } = vi.hoisted(() => ({
  mockBindAgentModelChoice: vi.fn(),
  mockResolveConnectionRuntimeInherit: vi.fn(),
}))
vi.mock('@shared/lib/llm-provider/connection-runtime', async () => {
  const actual = await vi.importActual<typeof import('@shared/lib/llm-provider/connection-runtime')>('@shared/lib/llm-provider/connection-runtime')
  mockBindAgentModelChoice.mockImplementation(actual.bindAgentModelChoice)
  mockResolveConnectionRuntimeInherit.mockImplementation(actual.resolveConnectionRuntimeInherit)
  return {
    ...actual,
    bindAgentModelChoice: (...args: Parameters<typeof actual.bindAgentModelChoice>) => mockBindAgentModelChoice(...args),
    resolveConnectionRuntimeInherit: (...args: Parameters<typeof actual.resolveConnectionRuntimeInherit>) => mockResolveConnectionRuntimeInherit(...args),
  }
})

// Review manager (direct decision injection)
let reviewDecisions: Array<'allow' | 'deny'> = []
const mockRequestXAgentReview = vi.fn(async (..._args: unknown[]) => {
  const next = reviewDecisions.shift()
  if (!next) throw new Error('No queued review decision')
  return next
})
// The caller's reviews: the queued decision is the request's outcome, under
// the arguments it was raised with.
const xAgentReviewRequests: XAgentReviewRequest[] = []
// On for tests that drive real sweeps: the agent's real reviews answer, in place of the queued decisions.
let realReviews = false
// What was typed or picked with a decision, when a test says so.
const mockTakeDecisionDetail = vi.fn(async (_agentSlug: string, _id: string): Promise<import('@shared/lib/proxy/agent-reviews').ReviewDecisionDetail | undefined> => undefined)
vi.mock('@shared/lib/proxy/agent-reviews', async (importOriginal) => {
  const { agentReviewsWith } = await import('@shared/lib/agent-actor/testing/agent-store-mocks')
  return agentReviewsWith(await importOriginal<typeof import('@shared/lib/proxy/agent-reviews')>(), (callerSlug, real) => ({
    requestXAgent: (request, options) => {
      xAgentReviewRequests.push(request)
      if (realReviews) return real.requestXAgent(request, options)
      return mockRequestXAgentReview(
        callerSlug, request.targetAgentSlug, request.targetAgentName, request.operation, request.preview, request.fileTransfer,
      )
    },
    resume: (id) => (realReviews ? real.resume(id) : undefined),
    settle: (id, decision) => (realReviews ? real.settle(id, decision) : undefined),
    withdraw: (id) => (realReviews ? real.withdraw(id) : undefined),
    takeDecisionDetail: async (id) => (await mockTakeDecisionDetail(callerSlug, id)) ?? (realReviews ? real.takeDecisionDetail(id) : {}),
    pending: () => (realReviews ? real.pending() : []),
  }))
})
/** The calling agent's own reviews, as its actor holds them. */
const callerReviews = () => (agentRegistry.get(CALLER_SLUG) as LocalAgentActor).state.reviews

const mockCaptureException = vi.fn()
vi.mock('@shared/lib/error-reporting', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}))

// ----------------------------------------------------------------------------
// Imports (after mocks)
// ----------------------------------------------------------------------------

import xAgentRoute from './x-agent'
import { INVOKE_WAIT_NOTE } from '@shared/lib/services/x-agent/wait-notices'
import { backgroundSettled } from '@shared/lib/background'

// ----------------------------------------------------------------------------
// Test app + helpers
// ----------------------------------------------------------------------------

let app: Hono
const CALLER_TOKEN = 'caller-token-123'
const CALLER_SLUG = 'caller-agent'
const TARGET_SLUG = 'target-agent'
const OWNER_USER_ID = 'user-owner'
const OTHER_USER_ID = 'user-other'

function authedFetch(path: string, body: unknown, token = CALLER_TOKEN) {
  return app.request(path, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
}

async function grantCallerOwnerTargetAccess() {
  await testDb.insert(schema.agentAcl).values({
    id: randomUUID(),
    userId: OWNER_USER_ID,
    agentSlug: TARGET_SLUG,
    role: 'user',
    createdAt: new Date(),
  })
}

function deliveredFileTranscript(
  filePath: string,
  sizeBytes: number,
  deliveryId = 'delivery-1',
  sha256?: string,
): unknown[] {
  const delivered = JSON.stringify({ sizeBytes, ...(sha256 ? { sha256 } : {}) })
  return [
    {
      uuid: 'assistant-delivery',
      parentUuid: null,
      type: 'assistant',
      sessionId: 'delivered-session',
      timestamp: '2026-09-12T10:00:00.000Z',
      message: {
        role: 'assistant',
        id: 'assistant-message',
        content: [{
          type: 'tool_use',
          id: deliveryId,
          name: 'mcp__user-input__deliver_file',
          input: { filePath, description: 'Result file' },
        }],
      },
    },
    {
      uuid: 'result-delivery',
      parentUuid: 'assistant-delivery',
      type: 'user',
      sessionId: 'delivered-session',
      timestamp: '2026-09-12T10:00:01.000Z',
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: deliveryId,
          content: `File "${filePath}" (${sizeBytes} bytes) has been delivered to the user.\n\nDelivered: ${delivered}`,
          is_error: false,
        }],
      },
    },
  ]
}

async function seedAgentRows(slugs: string[]) {
  await testDb.insert(schema.agents).values(
    slugs.map((slug) => ({ slug, name: slug, createdAt: new Date(), runtime: 'local' })),
  )
}

beforeEach(async () => {
  testDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xagent-test-'))
  // Point the data dir at testDir so workspace writes land there. Caller/target
  // are seeded as bare folders matching the legacy-style test slugs.
  prevDataDir = process.env.SUPERAGENT_DATA_DIR
  process.env.SUPERAGENT_DATA_DIR = testDir
  await fs.promises.mkdir(path.join(testDir, 'agents', CALLER_SLUG, 'workspace'), { recursive: true })
  await fs.promises.mkdir(path.join(testDir, 'agents', TARGET_SLUG, 'workspace'), { recursive: true })
  testSqlite = new Database(':memory:')
  testSqlite.pragma('foreign_keys = ON')
  testDb = drizzle(testSqlite, { schema })
  const migrationsFolder = path.join(process.cwd(), 'src/shared/lib/db/migrations')
  migrate(testDb, { migrationsFolder })
  // The catalog (which agents exist, and slug resolution) is the agents table.
  await seedAgentRows([CALLER_SLUG, TARGET_SLUG])
  // The routes read the target's name from its catalog row.
  await testDb.update(schema.agents).set({ name: 'Target' }).where(eq(schema.agents.slug, TARGET_SLUG))

  // Seed users + caller token (proxyTokens has unique constraint on agentSlug)
  await testDb.insert(schema.user).values([
    { id: OWNER_USER_ID, name: 'Owner', email: 'owner@test', emailVerified: false },
    { id: OTHER_USER_ID, name: 'Other', email: 'other@test', emailVerified: false },
  ])
  await testDb.insert(schema.proxyTokens).values({
    id: randomUUID(),
    agentSlug: CALLER_SLUG,
    token: CALLER_TOKEN,
    createdAt: new Date(),
  })

  // Default: caller has owner ACL
  await testDb.insert(schema.agentAcl).values({
    id: randomUUID(),
    userId: OWNER_USER_ID,
    agentSlug: CALLER_SLUG,
    role: 'owner',
    createdAt: new Date(),
  })

  vi.restoreAllMocks()
  // Reset state
  authModeEnabled = false
  reviewDecisions = []
  xAgentReviewRequests.length = 0
  vi.clearAllMocks()
  mockIsSessionActive.mockReturnValue(false)
  mockIsSessionAwaitingInput.mockReturnValue(false)
  mockWaitForIdle.mockResolvedValue('idle')
  mockSessionIsKnown.mockResolvedValue(true)
  mockReadAgentPreferences.mockResolvedValue({})
  mockGetSessionMetadata.mockResolvedValue(null)
  mockEnsureRunning.mockClear()
  mockEnsureRunning.mockResolvedValue({
    createSession: mockCreateSession,
    sendMessage: mockSendMessage,
    deleteSession: mockDeleteSession,
    fetch: mockTargetFetch,
  } as never)
  mockSourceOpen.mockImplementation(async () => openBytes('source'))
  mockTargetOpen.mockImplementation(async () => openBytes('data'))
  // The store's files, inside each actor: reads of either agent's go through their opens.
  const sourceFiles = (agentRegistry.get(CALLER_SLUG) as LocalAgentActor).store.files as StoreFileOps
  const targetFiles = (agentRegistry.get(TARGET_SLUG) as LocalAgentActor).store.files as StoreFileOps
  mockTargetWrite.mockImplementation(targetFiles.write.bind(targetFiles))
  mockTargetDelete.mockImplementation(targetFiles.delete.bind(targetFiles))
  vi.spyOn(sourceFiles, 'open').mockImplementation(mockSourceOpen)
  vi.spyOn(targetFiles, 'open').mockImplementation(mockTargetOpen)
  vi.spyOn(targetFiles, 'write').mockImplementation(mockTargetWrite)
  vi.spyOn(targetFiles, 'delete').mockImplementation(mockTargetDelete)
  mockTargetFetch.mockResolvedValue(Response.json({ success: true }))

  app = new Hono()
  app.route('/x-agent', xAgentRoute)
})

afterEach(async () => {
  // An invoke's first look at the callee runs in the background and reads the database.
  await backgroundSettled()
  testSqlite?.close()
  await fs.promises.rm(testDir, { recursive: true, force: true })
  if (prevDataDir === undefined) delete process.env.SUPERAGENT_DATA_DIR
  else process.env.SUPERAGENT_DATA_DIR = prevDataDir
})

// ============================================================================
// Auth
// ============================================================================

describe('auth', () => {
  it('rejects requests without a token', async () => {
    const res = await app.request('/x-agent/list', { method: 'POST' })
    expect(res.status).toBe(401)
  })

  it('rejects requests with an invalid token', async () => {
    const res = await authedFetch('/x-agent/list', {}, 'wrong-token')
    expect(res.status).toBe(401)
  })

  it('accepts requests with a valid token (after policy allow)', async () => {
    reviewDecisions.push('allow')
    mockListAgents.mockResolvedValue([])
    const res = await authedFetch('/x-agent/list', {})
    expect(res.status).toBe(200)
  })
})

// ============================================================================
// /list
// ============================================================================

describe('/list', () => {
  it('blocks when policy is block (no review prompt)', async () => {
    const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
    await setPolicy(CALLER_SLUG, 'list', null, 'block')
    const res = await authedFetch('/x-agent/list', {})
    expect(res.status).toBe(403)
  })

  it('allows when policy is allow (no review prompt)', async () => {
    const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
    await setPolicy(CALLER_SLUG, 'list', null, 'allow')
    await seedAgentRows(['a'])
    mockListAgents.mockResolvedValue([
      { slug: 'a', frontmatter: { name: 'Agent A', description: 'd1' } },
      { slug: CALLER_SLUG, frontmatter: { name: 'Caller' } },
    ])
    const res = await authedFetch('/x-agent/list', {})
    expect(res.status).toBe(200)
    const body = await res.json()
    // caller is filtered out
    expect(body.agents).toEqual([expect.objectContaining({ slug: 'a', name: 'Agent A', description: 'd1' })])
  })

  it('prompts for review when no policy exists, denies if user denies', async () => {
    reviewDecisions.push('deny')
    const res = await authedFetch('/x-agent/list', {})
    expect(res.status).toBe(403)
  })

  it('passes the reason typed with a deny to the calling agent', async () => {
    mockTakeDecisionDetail.mockResolvedValueOnce({ reason: 'wrong agent' })
    reviewDecisions.push('deny')
    const res = await authedFetch('/x-agent/list', {})
    expect(res.status).toBe(403)
    expect((await res.json()).error).toBe('Denied by user. They said: "wrong agent"')
  })

  it('filters by ACL in auth mode (caller owner can only see their agents)', async () => {
    authModeEnabled = true
    reviewDecisions.push('allow')
    // OWNER_USER_ID owns CALLER_SLUG (seeded) and 'visible-agent' but not 'hidden-agent'
    await testDb.insert(schema.agentAcl).values([
      {
        id: randomUUID(),
        userId: OWNER_USER_ID,
        agentSlug: 'visible-agent',
        role: 'user',
        createdAt: new Date(),
      },
      {
        id: randomUUID(),
        userId: OTHER_USER_ID,
        agentSlug: 'hidden-agent',
        role: 'owner',
        createdAt: new Date(),
      },
    ])
    await seedAgentRows(['visible-agent', 'hidden-agent'])
    mockListAgents.mockResolvedValue([
      { slug: 'visible-agent', frontmatter: { name: 'Visible' } },
      { slug: 'hidden-agent', frontmatter: { name: 'Hidden' } },
      { slug: CALLER_SLUG, frontmatter: { name: 'Caller' } },
    ])
    const res = await authedFetch('/x-agent/list', {})
    const body = await res.json()
    expect(body.agents.map((a: { slug: string }) => a.slug)).toEqual(['visible-agent'])
  })

  it('lists in auth mode an agent the caller is allowed to invoke by name, though no owner of it can see the agent', async () => {
    authModeEnabled = true
    const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
    await setPolicy(CALLER_SLUG, 'list', null, 'allow')
    await setPolicy(CALLER_SLUG, 'invoke', 'granted-agent', 'allow')
    // None of these brings an agent the owners cannot see into the list.
    await setPolicy(CALLER_SLUG, 'invoke', null, 'allow')
    await setPolicy(CALLER_SLUG, 'read', 'read-agent', 'allow')
    await setPolicy(CALLER_SLUG, 'invoke', 'asking-agent', 'review')
    await seedAgentRows(['granted-agent', 'read-agent', 'asking-agent', 'hidden-agent'])
    await testDb.insert(schema.agentAcl).values(['granted-agent', 'read-agent', 'asking-agent', 'hidden-agent'].map((agentSlug) => ({
      id: randomUUID(), userId: OTHER_USER_ID, agentSlug, role: 'owner' as const, createdAt: new Date(),
    })))
    mockListAgents.mockResolvedValue(['granted-agent', 'read-agent', 'asking-agent', 'hidden-agent', CALLER_SLUG]
      .map((slug) => ({ slug, frontmatter: { name: slug } })))
    const res = await authedFetch('/x-agent/list', {})
    const body = await res.json()
    expect(body.agents.map((a: { slug: string }) => a.slug)).toEqual(['granted-agent'])
  })
  it('describes each agent: its people, the agents it is shared with, and its account services', async () => {
    authModeEnabled = true
    const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
    await setPolicy(CALLER_SLUG, 'list', null, 'allow')
    await setPolicy(CALLER_SLUG, 'invoke', TARGET_SLUG, 'allow')
    // Shared with the target too, but no owner of the caller can see it.
    await seedAgentRows(['hidden-agent'])
    await setPolicy('hidden-agent', 'invoke', TARGET_SLUG, 'allow')
    await grantCallerOwnerTargetAccess()
    // Joined first, so the roster lists Other before Owner whatever the clock does.
    await testDb.insert(schema.agentAcl).values({ id: randomUUID(), userId: OTHER_USER_ID, agentSlug: TARGET_SLUG, role: 'owner', createdAt: new Date(0) })
    const now = new Date()
    await testDb.insert(schema.connectedAccounts).values([
      { id: 'acct-gmail', providerConnectionId: 'c1', toolkitSlug: 'gmail', displayName: 'Work mail', status: 'active', userId: OTHER_USER_ID, createdAt: now, updatedAt: now },
      { id: 'acct-slack', providerConnectionId: 'c2', toolkitSlug: 'slack', displayName: 'Old Slack', status: 'revoked', userId: OTHER_USER_ID, createdAt: now, updatedAt: now },
      { id: 'acct-gmail-old', providerConnectionId: 'c3', toolkitSlug: 'gmail', displayName: 'Old mail', status: 'expired', userId: OTHER_USER_ID, createdAt: now, updatedAt: now },
    ])
    await testDb.insert(schema.agentConnectedAccounts).values([
      { id: randomUUID(), agentSlug: TARGET_SLUG, connectedAccountId: 'acct-gmail-old', createdAt: now },
      { id: randomUUID(), agentSlug: TARGET_SLUG, connectedAccountId: 'acct-gmail', createdAt: now },
      { id: randomUUID(), agentSlug: TARGET_SLUG, connectedAccountId: 'acct-slack', createdAt: now },
    ])
    mockListAgents.mockResolvedValue([
      { slug: TARGET_SLUG, frontmatter: { name: 'Target', createdAt: '2026-09-14T10:00:00.000Z' } },
      { slug: CALLER_SLUG, frontmatter: { name: 'Caller' } },
    ])
    const res = await authedFetch('/x-agent/list', {})
    expect(res.status).toBe(200)
    const [agent] = (await res.json()).agents
    expect(agent).toMatchObject({
      createdAt: '2026-09-14T10:00:00.000Z',
      members: [
        { name: 'Other', role: 'owner', kind: 'person' },
        { name: 'Owner', role: 'user', kind: 'person' },
        { name: CALLER_SLUG, role: 'user', kind: 'agent' },
      ],
      memberCount: 3,
      accountServices: ['gmail', 'slack'],
    })
    expect(JSON.stringify(agent)).not.toContain('@test')
  })
})

// ============================================================================
// /members
// ============================================================================

describe('/members', () => {
  async function addMember(agentSlug: string, userId: string, role: 'owner' | 'user' | 'viewer') {
    await testDb.insert(schema.agentAcl).values({ id: randomUUID(), userId, agentSlug, role, createdAt: new Date() })
  }

  it('returns the caller agent\'s members with no avatar', async () => {
    authModeEnabled = true
    await testDb.insert(schema.user).values({ id: 'user-invited', name: 'Invited', email: 'invited@test', emailVerified: false, image: 'https://img.test/a.png', status: 'invited' })
    await addMember(CALLER_SLUG, 'user-invited', 'viewer')
    const res = await authedFetch('/x-agent/members', {})
    expect(res.status).toBe(200)
    const { members } = await res.json() as { members: unknown[] }
    expect(members).toHaveLength(2)
    expect(members).toEqual(expect.arrayContaining([
      { id: OWNER_USER_ID, name: 'Owner', email: 'owner@test', role: 'owner' },
      { id: 'user-invited', name: 'Invited', email: 'invited@test', role: 'viewer', invited: true },
    ]))
  })

  it('reads the token\'s agent, never a slug from the body', async () => {
    authModeEnabled = true
    await addMember(TARGET_SLUG, OTHER_USER_ID, 'owner')
    const res = await authedFetch('/x-agent/members', { slug: TARGET_SLUG, agentSlug: TARGET_SLUG })
    const body = await res.json() as { members: { id: string }[] }
    expect(body.members.map((m) => m.id)).toEqual([OWNER_USER_ID])
  })

  it('caps a very large roster and says so', async () => {
    authModeEnabled = true
    const ids = Array.from({ length: 500 }, (_, i) => `user-${i}`)
    await testDb.insert(schema.user).values(ids.map((id) => ({ id, name: id, email: `${id}@test`, emailVerified: false })))
    await testDb.insert(schema.agentAcl).values(ids.map((userId) => ({ id: randomUUID(), userId, agentSlug: CALLER_SLUG, role: 'user' as const, createdAt: new Date() })))
    const body = await (await authedFetch('/x-agent/members', {})).json() as { members: unknown[]; truncated: boolean }
    expect(body.members).toHaveLength(500)
    expect(body.truncated).toBe(true)
  })

  it('lists no one without sign-in', async () => {
    const res = await authedFetch('/x-agent/members', {})
    expect(await res.json()).toEqual({ truncated: false, members: [] })
  })
})

// ============================================================================
// /create
// ============================================================================

describe('/create', () => {
  it('always reviews — blocks if user denies (no remembered policy)', async () => {
    reviewDecisions.push('deny')
    const res = await authedFetch('/x-agent/create', { name: 'New Helper' })
    expect(res.status).toBe(403)
  })

  it('creates and returns slug on allow', async () => {
    reviewDecisions.push('allow')
    mockCreateAgent.mockResolvedValue({ slug: 'new-helper', displaySlug: 'new-helper', name: 'New Helper' })
    const res = await authedFetch('/x-agent/create', { name: 'New Helper' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({ slug: 'new-helper', name: 'New Helper' })
  })

  it('does NOT consult the policy table even with allow stored', async () => {
    // 'create' is intentionally not in the XAgentOperation enum, so we can't store
    // a remembered allow for it. Verify: with the review queue empty, create blocks.
    const res = await authedFetch('/x-agent/create', { name: 'X' })
    expect(res.status).toBe(403) // because reviewDecisions is empty → throws "No queued review decision"
  })

  it('raises the card in the calling session, so a chat on it gets the card', async () => {
    reviewDecisions.push('allow')
    mockCreateAgent.mockResolvedValue({ slug: 'new-helper', displaySlug: 'new-helper', name: 'New' })
    expect((await authedFetch('/x-agent/create', { name: 'New', _callerSessionId: 'session-a' })).status).toBe(200)
    reviewDecisions.push('allow')
    mockListSessions.mockResolvedValue([])
    expect((await authedFetch('/x-agent/get-sessions', { slug: TARGET_SLUG, _callerSessionId: 'session-a' })).status).toBe(200)
    expect(xAgentReviewRequests).toMatchObject([
      { operation: 'create', callerSessionId: 'session-a' },
      { operation: 'read', callerSessionId: 'session-a' },
    ])
  })

  it('inherits owner ACL from caller in auth mode', async () => {
    authModeEnabled = true
    reviewDecisions.push('allow')
    mockCreateAgent.mockResolvedValue({ slug: 'new-helper', displaySlug: 'new-helper', name: 'New' })
    const res = await authedFetch('/x-agent/create', { name: 'New' })
    expect(res.status).toBe(200)
    const aclRows = testDb
      .select()
      .from(schema.agentAcl)
      .all()
    const newAgentAcl = aclRows.filter((r) => r.agentSlug === 'new-helper')
    expect(newAgentAcl).toHaveLength(1)
    expect(newAgentAcl[0].userId).toBe(OWNER_USER_ID)
    expect(newAgentAcl[0].role).toBe('owner')
  })

  it('announces agent_created to the inherited owners only after their ACL is persisted', async () => {
    authModeEnabled = true
    reviewDecisions.push('allow')
    // slug and displaySlug must DIFFER here: agentSlug is the ACL filter key the
    // global stream matches against, and only the canonical slug is stored in the
    // ACL. A fixture where both are equal cannot tell the two apart.
    mockCreateAgent.mockResolvedValue({
      slug: 'a1b2c3d4e5',
      displaySlug: 'new-a1b2c3d4e5',
      name: 'New',
    })

    let ownerAclAtBroadcast: Array<{ userId: string; role: string }> = []
    mockPublishToUsers.mockImplementation(() => {
      ownerAclAtBroadcast = testDb
        .select()
        .from(schema.agentAcl)
        .all()
        .filter((r) => r.agentSlug === 'a1b2c3d4e5' && r.role === 'owner')
        .map((r) => ({ userId: r.userId, role: r.role }))
    })

    const res = await authedFetch('/x-agent/create', { name: 'New' })
    expect(res.status).toBe(200)

    expect(ownerAclAtBroadcast).toEqual([{ userId: OWNER_USER_ID, role: 'owner' }])
    // On each owner's own channel: their streams do not follow the new agent's yet.
    expect(mockPublishToUsers).toHaveBeenCalledTimes(1)
    expect(mockPublishToUsers).toHaveBeenCalledWith([OWNER_USER_ID], {
      type: 'agent_created',
      agentSlug: 'a1b2c3d4e5',
    })
    expect(mockPublishGlobal).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'agent_created' }))
  })
})

// ============================================================================
// /invoke (cycle cap, self-invoke, ACL)
// ============================================================================

describe('/invoke', () => {
  beforeEach(() => {
    mockGetAgent.mockResolvedValue({
      slug: TARGET_SLUG,
      frontmatter: { name: 'Target', createdAt: '2024-01-01' },
      instructions: '',
    })
    mockCreateSession.mockResolvedValue({ id: 'new-sess-id' })
  })

  it.each([{}, { slug: CALLER_SLUG }])('targets the caller itself without a policy or review (%o)', async (target) => {
    // A cross-agent block does not reach the agent's own sessions.
    const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
    await setPolicy(CALLER_SLUG, 'invoke', null, 'block')
    const res = await authedFetch('/x-agent/invoke', { ...target, prompt: 'hi' })
    expect(res.status).toBe(200)
    expect(mockRequestXAgentReview).not.toHaveBeenCalled()
    expect(mockEnsureRunning).toHaveBeenCalledWith(CALLER_SLUG)
    expect(mockRegisterSession).toHaveBeenCalledWith(
      expect.objectContaining({ slug: CALLER_SLUG }),
      'new-sess-id',
      expect.any(String),
      expect.objectContaining({ invokedByAgentSlug: CALLER_SLUG }),
    )
  })

  it('rejects a session sending a message to itself', async () => {
    const res = await authedFetch('/x-agent/invoke', {
      prompt: 'hi',
      sessionId: 'caller-session',
      _callerSessionId: 'caller-session',
    })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/cannot send a message to itself/)
    expect(mockEnsureRunning).not.toHaveBeenCalled()
    expect(mockSendMessage).not.toHaveBeenCalled()
  })

  it.each(['some-other-agent', CALLER_SLUG])('rejects when calling session was itself invoked by %s (one-hop rule)', async (invokedByAgentSlug) => {
    reviewDecisions.push('allow')
    const callerSessionId = 'caller-session-invoked'
    mockGetSessionMetadata.mockImplementation(async (store: unknown, sessionId: unknown) => {
      if ((store as { slug: string }).slug === CALLER_SLUG && sessionId === callerSessionId) {
        return { name: 'invoked', createdAt: new Date().toISOString(), invokedByAgentSlug }
      }
      return null
    })

    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'hi',
      _callerSessionId: callerSessionId,
    })
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error).toMatch(/one hop|invoked by/i)
    // Should reject before even consulting the policy/review system
    expect(mockEnsureRunning).not.toHaveBeenCalled()
  })

  it('allows invoke when calling session was NOT invoked by another agent', async () => {
    reviewDecisions.push('allow')
    const callerSessionId = 'caller-session-normal'
    mockGetSessionMetadata.mockImplementation(async (store: unknown, sessionId: unknown) => {
      if ((store as { slug: string }).slug === CALLER_SLUG && sessionId === callerSessionId) {
        return { name: 'normal', createdAt: new Date().toISOString() } // no invokedByAgentSlug
      }
      return null
    })
    mockCreateSession.mockResolvedValue({ id: 'new-sess-1', slashCommands: [] })

    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'hi',
      _callerSessionId: callerSessionId,
      callerToolUseId: 'invoke-tool',
    })
    expect(res.status).toBe(200)
    // The review identifies both the calling session and the exact pending invocation.
    expect(xAgentReviewRequests).toMatchObject([{ operation: 'invoke', callerSessionId, toolUseId: 'invoke-tool' }])
  })

  it('returns 404 when target agent does not exist', async () => {
    mockGetAgent.mockResolvedValue(null)
    const res = await authedFetch('/x-agent/invoke', { slug: 'ghost', prompt: 'hi' })
    expect(res.status).toBe(404)
  })

  it('blocks invoke when policy is block', async () => {
    const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
    await setPolicy(CALLER_SLUG, 'invoke', TARGET_SLUG, 'block')
    const res = await authedFetch('/x-agent/invoke', { slug: TARGET_SLUG, prompt: 'hi' })
    expect(res.status).toBe(403)
  })

  it('creates a new session on allow (async)', async () => {
    reviewDecisions.push('allow')
    const res = await authedFetch('/x-agent/invoke', { slug: TARGET_SLUG, prompt: 'hello' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({ sessionId: 'new-sess-id', status: 'running' })
    expect(mockEnsureRunning).toHaveBeenCalledWith(TARGET_SLUG)
    expect(mockCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({
        initialMessage: 'hello',
        metadata: { isAutomated: true },
      }),
    )
    expect(mockCreateSession.mock.calls[0][0]).not.toHaveProperty('initialMessageUuid')
    // The id no longer needs claiming: markSessionActive creates the state
    // under a key that already carries the target agent, so it cannot collide
    // with another agent's session of the same id.
    expect(mockMarkSessionActive).toHaveBeenCalledWith(TARGET_SLUG, 'new-sess-id')
    expect(mockRegisterSession).toHaveBeenCalledWith(
      expect.objectContaining({ slug: TARGET_SLUG }),
      'new-sess-id',
      expect.any(String),
      expect.objectContaining({ invokedByAgentSlug: CALLER_SLUG }),
    )
  })

  it('copies caller attachments before creating a session and sends only target-local paths', async () => {
    reviewDecisions.push('allow')
    const sourceBytes = Uint8Array.from([0, 255, 1, 128])
    mockSourceOpen.mockResolvedValue(openBytes(sourceBytes))

    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'inspect this binary',
      attachments: ['/workspace/results/report.bin'],
    })

    expect(res.status).toBe(200)
    expect(mockSourceOpen).toHaveBeenCalledWith('/workspace/results/report.bin', { confined: true })
    // Bytes, whatever array type carried them.
    expect(new Uint8Array((await agentRegistry.get(TARGET_SLUG).files.getDoc(mockTargetWrite.mock.calls[0][0]))!)).toEqual(sourceBytes)
    const initialMessage = (mockCreateSession.mock.calls[0][0] as { initialMessage: string }).initialMessage
    expect(initialMessage).toMatch(/^inspect this binary\n\n\[Attached files:\]\n- \/workspace\/uploads\/x-agent\/[\w-]+\/0\/report\.bin$/)
    expect(initialMessage).not.toContain('/workspace/results/report.bin')
    expect(mockRequestXAgentReview).toHaveBeenCalledWith(
      CALLER_SLUG,
      TARGET_SLUG,
      'Target',
      'invoke',
      'inspect this binary',
      { kind: 'send', paths: ['/workspace/results/report.bin'] },
    )
  })

  it('sends attachments without a review when a saved policy allows messages', async () => {
    const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
    await setPolicy(CALLER_SLUG, 'invoke', TARGET_SLUG, 'allow')

    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'share this',
      attachments: ['/workspace/report.bin'],
    })

    expect(res.status).toBe(200)
    expect(mockSourceOpen).toHaveBeenCalledWith('/workspace/report.bin', { confined: true })
    expect(mockRequestXAgentReview).not.toHaveBeenCalled()
  })

  it('removes staged attachments when session creation fails', async () => {
    reviewDecisions.push('allow')
    mockCreateSession.mockRejectedValueOnce(new Error('create failed'))

    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'inspect this',
      attachments: ['/workspace/report.bin'],
    })

    expect(res.status).toBe(500)
    expect(mockTargetDelete).toHaveBeenCalledWith(expect.stringMatching(/^\/workspace\/uploads\/x-agent\//), { recursive: true, confined: true })
  })

  it('removes staged attachments when session registration fails', async () => {
    reviewDecisions.push('allow')
    mockRegisterSession.mockRejectedValueOnce(new Error('register failed'))

    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'inspect this',
      attachments: ['/workspace/report.bin'],
    })

    expect(res.status).toBe(500)
    expect(mockDeleteSession).toHaveBeenCalledWith('new-sess-id')
    expect(mockTargetDelete).toHaveBeenCalledWith(expect.stringMatching(/^\/workspace\/uploads\/x-agent\//), { recursive: true, confined: true })
  })

  it('does not read attachments when invoke policy is denied', async () => {
    reviewDecisions.push('deny')

    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'do not send',
      attachments: ['/workspace/private.txt'],
    })

    expect(res.status).toBe(403)
    expect(mockSourceOpen).not.toHaveBeenCalled()
    expect(mockTargetFetch).not.toHaveBeenCalled()
    expect(mockCreateSession).not.toHaveBeenCalled()
  })

  it('does not deliver a prompt when an attachment cannot be read', async () => {
    reviewDecisions.push('allow')
    mockSourceOpen.mockRejectedValue(new WorkspaceFileError('not-found'))

    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'missing input',
      attachments: ['/workspace/missing.txt'],
    })

    expect(res.status).toBe(404)
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(mockSendMessage).not.toHaveBeenCalled()
    expect(mockTargetDelete).toHaveBeenCalledWith(expect.stringMatching(/uploads\/x-agent/), { recursive: true, confined: true })
  })

  it('returns 409 without reporting a stream length mismatch to Sentry', async () => {
    reviewDecisions.push('allow')
    mockSourceOpen.mockResolvedValue(openBytes('short', 10))
    const res = await authedFetch('/x-agent/invoke', { slug: TARGET_SLUG, prompt: 'file', attachments: ['/workspace/changing.bin'] })
    expect(res.status).toBe(409)
    expect(mockCaptureException).not.toHaveBeenCalled()
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(mockTargetDelete).toHaveBeenCalled()
  })

  it('names a new session after the caller agent display name', async () => {
    reviewDecisions.push('allow')
    mockGetAgent.mockImplementation(async (slug: unknown) => {
      if (slug === CALLER_SLUG) {
        return {
          slug: CALLER_SLUG,
          frontmatter: { name: 'Business Analyst Agent', createdAt: '2024-01-01' },
          instructions: '',
        }
      }
      return {
        slug: TARGET_SLUG,
        frontmatter: { name: 'Target', createdAt: '2024-01-01' },
        instructions: '',
      }
    })

    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'hello',
    })

    expect(res.status).toBe(200)
    expect(mockRegisterSession).toHaveBeenCalledWith(
      expect.objectContaining({ slug: TARGET_SLUG }),
      'new-sess-id',
      'Invoked by Business Analyst Agent',
      expect.objectContaining({ invokedByAgentSlug: CALLER_SLUG }),
    )
  })

  it('falls back to the caller slug when display-name lookup fails', async () => {
    reviewDecisions.push('allow')
    mockGetAgent.mockImplementation(async (slug: unknown) => {
      if (slug === CALLER_SLUG) throw new Error('caller metadata unavailable')
      return {
        slug: TARGET_SLUG,
        frontmatter: { name: 'Target', createdAt: '2024-01-01' },
        instructions: '',
      }
    })

    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'hello',
    })

    expect(res.status).toBe(200)
    expect(mockRegisterSession).toHaveBeenCalledWith(
      expect.objectContaining({ slug: TARGET_SLUG }),
      'new-sess-id',
      `Invoked by ${CALLER_SLUG}`,
      expect.objectContaining({ invokedByAgentSlug: CALLER_SLUG }),
    )
  })

  it('attributes a new invoked message to the latest sender in a shared caller session', async () => {
    authModeEnabled = true
    reviewDecisions.push('allow')
    const callerSessionId = 'shared-caller-session'
    await grantCallerOwnerTargetAccess()
    await testDb.insert(schema.messageAuthor).values([
      {
        id: 'owner-message',
        sessionId: callerSessionId,
        agentSlug: CALLER_SLUG,
        userId: OWNER_USER_ID,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      },
      {
        id: 'other-message',
        sessionId: callerSessionId,
        agentSlug: CALLER_SLUG,
        userId: OTHER_USER_ID,
        createdAt: new Date('2026-01-01T00:00:01.000Z'),
      },
    ])
    mockGetSessionMetadata.mockResolvedValue({
      name: 'Shared session',
      createdAt: new Date().toISOString(),
      createdByUserId: OWNER_USER_ID,
    })

    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'hello from the shared session',
      _callerSessionId: callerSessionId,
    })

    expect(res.status).toBe(200)
    const createArgs = mockCreateSession.mock.calls[0][0] as Record<string, unknown>
    expect(createArgs.initialMessageUuid).toEqual(expect.any(String))
    const targetAuthors = await testDb
      .select()
      .from(schema.messageAuthor)
      .where(eq(schema.messageAuthor.sessionId, 'new-sess-id'))
    expect(targetAuthors).toEqual([
      expect.objectContaining({
        id: createArgs.initialMessageUuid,
        agentSlug: TARGET_SLUG,
        userId: null,
        authorAgentSlug: CALLER_SLUG,
        billedUserId: OTHER_USER_ID,
      }),
    ])
    expect(mockRegisterSession).toHaveBeenCalledWith(
      expect.objectContaining({ slug: TARGET_SLUG }),
      'new-sess-id',
      expect.any(String),
      expect.objectContaining({ createdByUserId: OTHER_USER_ID }),
    )
  })

  it('falls back to the session creator when no message author is recorded', async () => {
    authModeEnabled = true
    reviewDecisions.push('allow')
    const callerSessionId = 'legacy-caller-session'
    await grantCallerOwnerTargetAccess()
    mockGetSessionMetadata.mockResolvedValue({
      name: 'Legacy shared session',
      createdAt: new Date().toISOString(),
      createdByUserId: OTHER_USER_ID,
    })

    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'legacy hello',
      _callerSessionId: callerSessionId,
    })

    expect(res.status).toBe(200)
    const targetAuthors = await testDb
      .select()
      .from(schema.messageAuthor)
      .where(eq(schema.messageAuthor.sessionId, 'new-sess-id'))
    expect(targetAuthors).toEqual([
      expect.objectContaining({ userId: null, billedUserId: OTHER_USER_ID }),
    ])
    expect(mockRegisterSession).toHaveBeenCalledWith(
      expect.objectContaining({ slug: TARGET_SLUG }),
      'new-sess-id',
      expect.any(String),
      expect.objectContaining({ createdByUserId: OTHER_USER_ID }),
    )
  })

  it('falls back to the caller owner when legacy metadata has no user attribution', async () => {
    authModeEnabled = true
    reviewDecisions.push('allow')
    await grantCallerOwnerTargetAccess()

    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'owner fallback',
      _callerSessionId: 'legacy-caller-session',
    })

    expect(res.status).toBe(200)
    const targetAuthors = await testDb
      .select()
      .from(schema.messageAuthor)
      .where(eq(schema.messageAuthor.sessionId, 'new-sess-id'))
    expect(targetAuthors).toEqual([
      expect.objectContaining({ userId: null, billedUserId: OWNER_USER_ID }),
    ])
    expect(mockRegisterSession).toHaveBeenCalledWith(
      expect.objectContaining({ slug: TARGET_SLUG }),
      'new-sess-id',
      expect.any(String),
      expect.objectContaining({ createdByUserId: OWNER_USER_ID }),
    )
  })

  it('continues without attribution when legacy createdByUserId no longer exists', async () => {
    authModeEnabled = true
    reviewDecisions.push('allow')
    await grantCallerOwnerTargetAccess()
    mockGetSessionMetadata.mockResolvedValue({
      name: 'Deleted user session',
      createdAt: new Date().toISOString(),
      createdByUserId: 'deleted-user',
    })

    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'still invoke',
      _callerSessionId: 'legacy-caller-session',
    })

    expect(res.status).toBe(200)
    expect(mockRegisterSession).toHaveBeenCalled()
    const targetAuthors = await testDb
      .select()
      .from(schema.messageAuthor)
      .where(eq(schema.messageAuthor.sessionId, 'new-sess-id'))
    expect(targetAuthors).toEqual([])
    expect(mockRegisterSession).toHaveBeenCalledWith(
      expect.objectContaining({ slug: TARGET_SLUG }),
      'new-sess-id',
      expect.any(String),
      { invokedByAgentSlug: CALLER_SLUG, model: 'sonnet', effort: 'medium' },
    )
  })

  it.each([
    ['human message', { userId: OTHER_USER_ID }],
    ['incoming agent call', { authorAgentSlug: 'another-agent', billedUserId: OTHER_USER_ID }],
  ] as const)('carries the payer of a %s into a continued target session', async (_source, author) => {
    authModeEnabled = true
    reviewDecisions.push('allow')
    const callerSessionId = 'shared-caller-session'
    await grantCallerOwnerTargetAccess()
    await testDb.insert(schema.messageAuthor).values({
      id: 'other-message',
      sessionId: callerSessionId,
      agentSlug: CALLER_SLUG,
      ...author,
      createdAt: new Date(),
    })

    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'follow-up',
      sessionId: 'existing-sess',
      _callerSessionId: callerSessionId,
    })

    expect(res.status).toBe(200)
    // An existing session keeps its own model, so its card names none.
    expect(xAgentReviewRequests[0].runtime).toBeUndefined()
    expect(mockSendMessage).toHaveBeenCalledWith(
      'existing-sess',
      'follow-up',
      expect.any(String),
      expect.objectContaining({ isAutomated: true }),
    )
    const sentMessageUuid = mockSendMessage.mock.calls[0][2]
    const targetAuthors = await testDb
      .select()
      .from(schema.messageAuthor)
      .where(eq(schema.messageAuthor.sessionId, 'existing-sess'))
    expect(targetAuthors).toEqual([
      expect.objectContaining({
        id: sentMessageUuid,
        agentSlug: TARGET_SLUG,
        userId: null,
        authorAgentSlug: CALLER_SLUG,
        billedUserId: OTHER_USER_ID,
      }),
    ])
  })

  it('404s when the continued session belongs to some other agent', async () => {
    // Invoke rights on the target say nothing about the session id passed with
    // them. Without an ownership check, a caller allowed to invoke the target
    // could name a THIRD agent's session and have its live sessions re-point it at
    // the target's container — and the target's transcript written under it.
    reviewDecisions.push('allow')
    await grantCallerOwnerTargetAccess()
    mockSessionIsKnown.mockResolvedValue(false)

    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'follow-up',
      sessionId: 'third-agent-session',
    })

    expect(res.status).toBe(404)
    // Checked against the TARGET, whose container the session would be driven
    // on — not the caller, who never owns it either way.
    expect(mockSessionIsKnown).toHaveBeenCalledWith(expect.objectContaining({ slug: TARGET_SLUG }), 'third-agent-session')
    expect(mockSubscribeToSession).not.toHaveBeenCalled()
    expect(mockMarkSessionActive).not.toHaveBeenCalled()
    expect(mockSendMessage).not.toHaveBeenCalled()
  })

  it('removes continued-session attribution when the container refuses the message', async () => {
    authModeEnabled = true
    reviewDecisions.push('allow')
    await grantCallerOwnerTargetAccess()
    mockSendMessage.mockRejectedValueOnce(new MessageNotAcceptedError('rejected', 'send refused'))

    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'follow-up',
      sessionId: 'existing-sess',
    })

    expect(res.status).toBe(500)
    const targetAuthors = await testDb
      .select()
      .from(schema.messageAuthor)
      .where(eq(schema.messageAuthor.sessionId, 'existing-sess'))
    expect(targetAuthors).toEqual([])
  })

  it('releases an existing session and staged files when the container refuses the message', async () => {
    reviewDecisions.push('allow')
    mockSendMessage.mockRejectedValueOnce(new MessageNotAcceptedError('rejected', 'send rejected'))

    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'follow-up',
      sessionId: 'existing-sess',
      attachments: ['/workspace/report.bin'],
    })

    expect(res.status).toBe(500)
    expect(mockMarkSessionIdle).toHaveBeenCalledWith(TARGET_SLUG, 'existing-sess')
    expect(mockTargetDelete).toHaveBeenCalledWith(expect.stringMatching(/^\/workspace\/uploads\/x-agent\//), { recursive: true, confined: true })
  })

  it('settles a failed send the container is not running, but keeps the files and author a sent message may need', async () => {
    authModeEnabled = true
    reviewDecisions.push('allow')
    await grantCallerOwnerTargetAccess()
    mockSendMessage.mockRejectedValueOnce(new Error('socket hang up'))
    mockEnsureRunning.mockResolvedValue({
      createSession: mockCreateSession,
      sendMessage: mockSendMessage,
      deleteSession: mockDeleteSession,
      getSession: vi.fn(async () => ({ id: 'existing-sess', isRunning: false })),
      fetch: mockTargetFetch,
    } as never)

    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'follow-up',
      sessionId: 'existing-sess',
      attachments: ['/workspace/report.bin'],
    })

    expect(res.status).toBe(500)
    expect(mockMarkSessionIdle).toHaveBeenCalledWith(TARGET_SLUG, 'existing-sess')
    expect(mockTargetDelete).not.toHaveBeenCalled()
    const targetAuthors = await testDb.select().from(schema.messageAuthor).where(eq(schema.messageAuthor.sessionId, 'existing-sess'))
    expect(targetAuthors).toHaveLength(1)
  })

  it('cleans up the container session if registerSession fails (no orphan)', async () => {
    reviewDecisions.push('allow')
    mockRegisterSession.mockRejectedValueOnce(new Error('disk full'))

    const res = await authedFetch('/x-agent/invoke', { slug: TARGET_SLUG, prompt: 'hello' })
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.error).toMatch(/disk full/i)
    // Container session should have been deleted to avoid burning model budget on an orphan
    expect(mockDeleteSession).toHaveBeenCalledWith('new-sess-id')
    expect(mockCaptureException).toHaveBeenCalled()
  })

  it('cleans up an attributed author row when registerSession fails', async () => {
    authModeEnabled = true
    reviewDecisions.push('allow')
    await grantCallerOwnerTargetAccess()
    mockRegisterSession.mockRejectedValueOnce(new Error('disk full'))

    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'hello',
    })

    expect(res.status).toBe(500)
    const targetAuthors = await testDb
      .select()
      .from(schema.messageAuthor)
      .where(eq(schema.messageAuthor.sessionId, 'new-sess-id'))
    expect(targetAuthors).toEqual([])
  })

  it('returns 500 with stage=ensure_running when target container start fails', async () => {
    reviewDecisions.push('allow')
    mockEnsureRunning.mockRejectedValueOnce(new Error('Failed to start container: 500'))

    const res = await authedFetch('/x-agent/invoke', { slug: TARGET_SLUG, prompt: 'hello' })
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.error).toMatch(/ensure_running/)
    expect(body.error).toMatch(/Failed to start container: 500/)
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: expect.objectContaining({ area: 'x-agent', op: 'invoke', stage: 'ensure_running' }),
      }),
    )
  })

  it('returns 500 with stage=create_session when session create fails after start', async () => {
    reviewDecisions.push('allow')
    mockCreateSession.mockRejectedValueOnce(
      new Error('Failed to start session - request timed out'),
    )

    const res = await authedFetch('/x-agent/invoke', { slug: TARGET_SLUG, prompt: 'hello' })
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.error).toMatch(/create_session/)
    expect(body.error).toMatch(/timed out/)
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: expect.objectContaining({ stage: 'create_session' }),
      }),
    )
  })

  it('returns at once, sync or not, and tells the calling session it will hear when the target finishes', async () => {
    reviewDecisions.push('allow')
    const res = await authedFetch('/x-agent/invoke', { slug: TARGET_SLUG, prompt: 'hello', sync: true, _callerSessionId: 'calling-session' })
    expect(await res.json()).toEqual({ sessionId: 'new-sess-id', status: 'running', error: INVOKE_WAIT_NOTE })
    expect(mockWaitForIdle).not.toHaveBeenCalled()
  })

  it('refuses to deliver when startup exceeds the delivery cutoff (existing session)', async () => {
    // Past ~240s the caller's fetch is already dead (undici 300s); delivering
    // anyway creates a ghost run that the caller's retry then duplicates.
    reviewDecisions.push('allow')
    const realNow = Date.now.bind(Date)
    let clockOffsetMs = 0
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffsetMs)
    try {
      mockEnsureRunning.mockImplementationOnce(async () => {
        clockOffsetMs = 250_000
        return {
          createSession: mockCreateSession,
          sendMessage: mockSendMessage,
          deleteSession: mockDeleteSession,
        } as never
      })
      const res = await authedFetch('/x-agent/invoke', {
        slug: TARGET_SLUG,
        prompt: 'too late',
        sessionId: 'existing-sess',
      })
      expect(res.status).toBe(504)
      expect((await res.json()).error).toMatch(/not delivered/i)
      expect(mockSendMessage).not.toHaveBeenCalled()
      expect(mockMarkSessionActive).not.toHaveBeenCalled()
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('refuses to deliver when the stream attach eats the cutoff (existing session)', async () => {
    // The cutoff is checked AFTER subscribe — a check before it could pass,
    // then the unbounded pre-send awaits could carry delivery past the
    // caller's 300s fetch timeout anyway.
    reviewDecisions.push('allow')
    const realNow = Date.now.bind(Date)
    let clockOffsetMs = 0
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffsetMs)
    try {
      mockSubscribeToSession.mockImplementationOnce(async () => {
        clockOffsetMs = 250_000
      })
      const res = await authedFetch('/x-agent/invoke', {
        slug: TARGET_SLUG,
        prompt: 'too late',
        sessionId: 'existing-sess',
      })
      expect(res.status).toBe(504)
      expect((await res.json()).error).toMatch(/not delivered/i)
      expect(mockSendMessage).not.toHaveBeenCalled()
      expect(mockMarkSessionActive).not.toHaveBeenCalled()
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('fails fast instead of hanging when the stream attach stalls (existing session)', async () => {
    // The live sessions' WebSocket ready promise has no timeout of its own; a
    // wedged container must surface as an error before the prompt goes out,
    // not hold the caller's fetch open indefinitely.
    reviewDecisions.push('allow')
    mockSubscribeToSession.mockImplementationOnce(() => new Promise(() => {}))
    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'hello',
      sessionId: 'existing-sess',
    })
    expect(res.status).toBe(500)
    expect((await res.json()).error).toMatch(/attaching to session stream/i)
    expect(mockSendMessage).not.toHaveBeenCalled()
  })

  it('revokes a session created after the delivery cutoff', async () => {
    // createSession cannot be cancelled mid-flight; when it lands after the
    // caller's fetch is already dead, the session must be deleted the moment
    // it materializes — otherwise the caller's retry duplicates the run.
    reviewDecisions.push('allow')
    const realNow = Date.now.bind(Date)
    let clockOffsetMs = 0
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffsetMs)
    try {
      // Enter createSession with ~50ms left to the cutoff; the create resolves
      // 120ms later — past the deadline.
      mockEnsureRunning.mockImplementationOnce(async () => {
        clockOffsetMs = 239_950
        return {
          createSession: mockCreateSession,
          sendMessage: mockSendMessage,
          deleteSession: mockDeleteSession,
        } as never
      })
      mockCreateSession.mockImplementationOnce(
        () => new Promise((resolve) => setTimeout(() => resolve({ id: 'late-sess' }), 120)),
      )
      const res = await authedFetch('/x-agent/invoke', {
        slug: TARGET_SLUG,
        prompt: 'slow create',
      })
      expect(res.status).toBe(504)
      expect((await res.json()).error).toMatch(/safe to retry/i)
      expect(mockRegisterSession).not.toHaveBeenCalled()
      await vi.waitFor(() => expect(mockDeleteSession).toHaveBeenCalledWith('late-sess'))
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('revokes the new session when the stream attach stalls, instead of leaving a ghost run', async () => {
    // Post-delivery, an unsubscribed session would run with nothing persisting
    // its transcript — delete it like a failed registration.
    reviewDecisions.push('allow')
    mockSubscribeToSession.mockImplementationOnce(() => new Promise(() => {}))
    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'hello',
    })
    expect(res.status).toBe(500)
    expect((await res.json()).error).toMatch(/attach/i)
    expect(mockDeleteSession).toHaveBeenCalledWith('new-sess-id')
  })

  it('refuses to create a session past the delivery cutoff', async () => {
    reviewDecisions.push('allow')
    const realNow = Date.now.bind(Date)
    let clockOffsetMs = 0
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffsetMs)
    try {
      mockEnsureRunning.mockImplementationOnce(async () => {
        clockOffsetMs = 250_000
        return {
          createSession: mockCreateSession,
          sendMessage: mockSendMessage,
          deleteSession: mockDeleteSession,
        } as never
      })
      const res = await authedFetch('/x-agent/invoke', {
        slug: TARGET_SLUG,
        prompt: 'too late',
      })
      expect(res.status).toBe(504)
      expect((await res.json()).error).toMatch(/not delivered/i)
      expect(mockCreateSession).not.toHaveBeenCalled()
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('proceeds with invoke when getSessionMetadata returns null (no metadata yet)', async () => {
    // Brand-new caller sessions may not have persisted metadata. The
    // one-hop check should treat absent metadata as "not invoked by anyone".
    reviewDecisions.push('allow')
    mockGetSessionMetadata.mockResolvedValueOnce(null)
    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'hi',
      _callerSessionId: 'fresh-session',
    })
    expect(res.status).toBe(200)
    expect(mockGetSessionMetadata).toHaveBeenCalledWith(expect.objectContaining({ slug: CALLER_SLUG }), 'fresh-session')
  })

  it('proceeds with invoke when _callerSessionId is omitted (no metadata lookup)', async () => {
    // Callers without a session context (e.g. host-initiated invocations) skip
    // the one-hop check entirely.
    reviewDecisions.push('allow')
    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'hi',
    })
    expect(res.status).toBe(200)
    expect(mockGetSessionMetadata).not.toHaveBeenCalled()
  })

  it('adds the prompt to the turn of an already-running session', async () => {
    reviewDecisions.push('allow')
    mockIsSessionActive.mockReturnValue(true)
    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'hi',
      sessionId: 'existing-sess',
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ sessionId: 'existing-sess', status: 'running' })
    expect(mockSendMessage).toHaveBeenCalledWith('existing-sess', 'hi', undefined, expect.objectContaining({ preserveRuntime: true }))
  })

  it('continues existing session via sendMessage when not running', async () => {
    reviewDecisions.push('allow')
    mockIsSessionActive.mockReturnValue(false)
    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'follow-up',
      sessionId: 'existing-sess',
    })
    expect(res.status).toBe(200)
    expect(mockSendMessage).toHaveBeenCalledWith(
      'existing-sess',
      'follow-up',
      undefined,
      expect.objectContaining({ isAutomated: true }),
    )
    expect(mockCreateSession).not.toHaveBeenCalled()
  })

  it('copies attachments before continuing an existing session', async () => {
    reviewDecisions.push('allow')
    mockIsSessionActive.mockReturnValue(false)
    mockSourceOpen.mockResolvedValue(openBytes('follow-up bytes'))

    const res = await authedFetch('/x-agent/invoke', {
      slug: TARGET_SLUG,
      prompt: 'continued file',
      sessionId: 'existing-sess',
      attachments: ['out/data.txt'],
    })

    expect(res.status).toBe(200)
    expect(mockSendMessage).toHaveBeenCalledWith(
      'existing-sess',
      expect.stringMatching(/^continued file\n\n\[Attached files:\]\n- \/workspace\/uploads\/x-agent\/[\w-]+\/0\/data\.txt$/),
      undefined,
      expect.objectContaining({ isAutomated: true }),
    )
  })

  it('asks in auth mode when caller owner lacks user role on target and nothing allows it', async () => {
    authModeEnabled = true
    reviewDecisions.push('allow')
    // OWNER_USER_ID has no ACL row on TARGET_SLUG
    const res = await authedFetch('/x-agent/invoke', { slug: TARGET_SLUG, prompt: 'hi' })
    expect(res.status).toBe(200)
    expect(xAgentReviewRequests).toHaveLength(1)
  })

  it('passes in auth mode without the owner\'s role when allowed on the target itself', async () => {
    authModeEnabled = true
    const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
    await setPolicy(CALLER_SLUG, 'invoke', TARGET_SLUG, 'allow')
    const res = await authedFetch('/x-agent/invoke', { slug: TARGET_SLUG, prompt: 'hi' })
    expect(res.status).toBe(200)
    expect(xAgentReviewRequests).toHaveLength(0)
  })

  it('asks in auth mode without the owner\'s role when allowed for all agents', async () => {
    authModeEnabled = true
    const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
    await setPolicy(CALLER_SLUG, 'invoke', null, 'allow')
    reviewDecisions.push('deny')
    const res = await authedFetch('/x-agent/invoke', { slug: TARGET_SLUG, prompt: 'hi' })
    expect(res.status).toBe(403)
    expect((await res.json()).error).toBe('Denied by user.')
    expect(xAgentReviewRequests).toHaveLength(1)
    expect(mockCreateSession).not.toHaveBeenCalled()
  })

  it('passes in auth mode when caller owner has user role on target', async () => {
    authModeEnabled = true
    reviewDecisions.push('allow')
    await testDb.insert(schema.agentAcl).values({
      id: randomUUID(),
      userId: OWNER_USER_ID,
      agentSlug: TARGET_SLUG,
      role: 'user',
      createdAt: new Date(),
    })
    const res = await authedFetch('/x-agent/invoke', { slug: TARGET_SLUG, prompt: 'hi' })
    expect(res.status).toBe(200)
  })
})

// ============================================================================
// /invoke model and effort resolution
// ============================================================================

describe('/invoke model and effort resolution', () => {
  // The caller's pick > target agent default > app default. Same inherit helper as the other start paths.
  beforeEach(() => {
    mockGetAgent.mockResolvedValue({
      slug: TARGET_SLUG,
      frontmatter: { name: 'Target', createdAt: '2024-01-01' },
      instructions: '',
    })
    mockCreateSession.mockResolvedValue({ id: 'new-sess-id' })
    reviewDecisions.push('allow')
  })

  it('uses the target agent default over the global default', async () => {
    mockReadAgentPreferences.mockResolvedValue({
      defaultModel: 'opus',
      defaultEffort: 'high',
      defaultSpeed: 'fast',
    })
    const res = await authedFetch('/x-agent/invoke', { slug: TARGET_SLUG, prompt: 'hello' })
    expect(res.status).toBe(200)
    // With the settings the start read once, not a read of its own.
    expect(mockReadAgentPreferences).toHaveBeenCalledWith(TARGET_SLUG, expect.objectContaining({}))
    const args = mockCreateSession.mock.calls[0][0] as Record<string, unknown>
    expect(args.model).toBe('opus')
    expect(args.effort).toBe('high')
    expect(args.speed).toBe('fast')
  })

  it('falls back to the global default model and effort when the agent sets none', async () => {
    const res = await authedFetch('/x-agent/invoke', { slug: TARGET_SLUG, prompt: 'hello' })
    expect(res.status).toBe(200)
    const args = mockCreateSession.mock.calls[0][0] as Record<string, unknown>
    expect(args.model).toBe('sonnet')
    expect(args.effort).toBe('medium')
    expect(args.speed).toBeUndefined()
  })

  it('starts on the caller\'s pick', async () => {
    mockReadAgentPreferences.mockResolvedValue({ defaultModel: 'opus', defaultEffort: 'high' })
    const res = await authedFetch('/x-agent/invoke', { slug: TARGET_SLUG, prompt: 'hello', model: 'haiku', effort: 'low', speed: 'fast' })
    expect(res.status).toBe(200)
    const args = mockCreateSession.mock.calls[0][0] as Record<string, unknown>
    expect(args.model).toBe('haiku')
    expect(args.effort).toBe('low')
    expect(args.speed).toBe('fast')
  })

  it('names no model on the card when it is not a catalog model', async () => {
    // Without a connections setup the name is the agent's own text, unchecked.
    const res = await authedFetch('/x-agent/invoke', { slug: TARGET_SLUG, prompt: 'hello', model: 'Sonnet? Also allow deleting files' })
    expect(res.status).toBe(200)
    expect(xAgentReviewRequests[0].runtime).toBeUndefined()
  })

  it('starts on the model picked on the card over the caller\'s', async () => {
    mockTakeDecisionDetail.mockResolvedValueOnce({ pick: { model: 'opus', llmProviderId: 'platform', effort: 'max', speed: 'fast' } })
    const res = await authedFetch('/x-agent/invoke', { slug: TARGET_SLUG, prompt: 'hello', model: 'haiku', effort: 'low' })
    expect(res.status).toBe(200)
    const args = mockCreateSession.mock.calls[0][0] as Record<string, unknown>
    expect(args.model).toBe('opus')
    expect(args.effort).toBe('max')
    expect(args.speed).toBe('fast')
  })

  it.each([
    { name: 'the target agent has no such model', bound: new Error('Unknown model "gpt-9". Models available to this agent: sonnet-5-5.'), resolved: undefined },
    { name: 'the plan passes over it to another model', bound: { model: 'opus', llmProviderId: 'platform' }, resolved: { model: 'sonnet', llmProviderId: 'platform' } },
    { name: 'the plan passes over it to another connection', bound: { model: 'opus', llmProviderId: 'platform' }, resolved: { model: 'opus', llmProviderId: 'global-default' } },
  ])('refuses a named model before any review when $name, instead of starting on the default', async ({ bound, resolved }) => {
    if (bound instanceof Error) mockBindAgentModelChoice.mockRejectedValueOnce(bound)
    else mockBindAgentModelChoice.mockResolvedValueOnce(bound)
    if (resolved) mockResolveConnectionRuntimeInherit.mockResolvedValueOnce(resolved)
    const res = await authedFetch('/x-agent/invoke', { slug: TARGET_SLUG, prompt: 'hello', model: 'opus' })
    expect(res.status).toBe(400)
    expect(xAgentReviewRequests).toHaveLength(0)
    expect(mockCreateSession).not.toHaveBeenCalled()
  })

  it('rejects a model or effort sent with session_id', async () => {
    for (const pick of [{ model: 'haiku' }, { effort: 'high' }, { speed: 'fast' }]) {
      const res = await authedFetch('/x-agent/invoke', { slug: TARGET_SLUG, prompt: 'hello', sessionId: 'existing', ...pick })
      expect(res.status).toBe(400)
    }
    expect(xAgentReviewRequests).toHaveLength(0)
  })

  it('refuses a blocked call before looking up the model', async () => {
    const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
    await setPolicy(CALLER_SLUG, 'invoke', TARGET_SLUG, 'block')
    const res = await authedFetch('/x-agent/invoke', { slug: TARGET_SLUG, prompt: 'hello', model: 'gpt-9' })
    expect(res.status).toBe(403)
    expect(mockBindAgentModelChoice).not.toHaveBeenCalled()
  })
})

// ============================================================================
// /get-sessions and /get-transcript (read access + ACL)
// ============================================================================

describe('/get-sessions', () => {
  beforeEach(() => {
    mockGetAgent.mockResolvedValue({
      slug: TARGET_SLUG,
      frontmatter: { name: 'Target', createdAt: '2024-01-01' },
      instructions: '',
    })
  })

  it('returns sessions with isRunning annotation', async () => {
    reviewDecisions.push('allow')
    mockListSessions.mockResolvedValue([
      { id: 'sess-1', name: 'S1', createdAt: new Date(), lastActivityAt: new Date() },
      { id: 'sess-2', name: 'S2', createdAt: new Date(), lastActivityAt: new Date() },
    ])
    mockActiveIds.mockReturnValueOnce(['sess-1'])
    const res = await authedFetch('/x-agent/get-sessions', { slug: TARGET_SLUG })
    const body = await res.json()
    expect(body.sessions).toHaveLength(2)
    expect(body.sessions[0]).toEqual(expect.objectContaining({ id: 'sess-1', isRunning: true }))
    expect(body.sessions[1]).toEqual(expect.objectContaining({ id: 'sess-2', isRunning: false }))
  })

  it('lists the caller\'s own sessions without a review', async () => {
    mockListSessions.mockResolvedValue([])
    const res = await authedFetch('/x-agent/get-sessions', { slug: CALLER_SLUG })
    expect(res.status).toBe(200)
    expect(mockRequestXAgentReview).not.toHaveBeenCalled()
  })

  it('does NOT auto-allow read just because invoke=allow (the two are independent)', async () => {
    const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
    await setPolicy(CALLER_SLUG, 'invoke', TARGET_SLUG, 'allow')
    // No 'read' policy and no review queued — should prompt for review (which then errors out)
    mockListSessions.mockResolvedValue([])
    const res = await authedFetch('/x-agent/get-sessions', { slug: TARGET_SLUG })
    expect(res.status).toBe(403)
  })

  it('explicit read=allow + invoke=review supports view-only access', async () => {
    const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
    await setPolicy(CALLER_SLUG, 'read', TARGET_SLUG, 'allow')
    mockListSessions.mockResolvedValue([])
    const res = await authedFetch('/x-agent/get-sessions', { slug: TARGET_SLUG })
    expect(res.status).toBe(200)
  })

  it('global read=allow (target=null) lets get-sessions through with no per-target policy', async () => {
    const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
    await setPolicy(CALLER_SLUG, 'read', null, 'allow')
    mockListSessions.mockResolvedValue([])
    const res = await authedFetch('/x-agent/get-sessions', { slug: TARGET_SLUG })
    expect(res.status).toBe(200)
  })

  it('per-target block overrides a global read=allow', async () => {
    const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
    await setPolicy(CALLER_SLUG, 'read', null, 'allow')
    await setPolicy(CALLER_SLUG, 'read', TARGET_SLUG, 'block')
    mockListSessions.mockResolvedValue([])
    const res = await authedFetch('/x-agent/get-sessions', { slug: TARGET_SLUG })
    expect(res.status).toBe(403)
  })

  it('paginates with limit and offset, returns total', async () => {
    const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
    await setPolicy(CALLER_SLUG, 'read', TARGET_SLUG, 'allow')
    const all = Array.from({ length: 75 }, (_, i) => ({
      id: `sess-${i}`,
      name: `S${i}`,
      createdAt: new Date(),
      lastActivityAt: new Date(),
    }))
    mockListSessions.mockResolvedValue(all)

    const res1 = await authedFetch('/x-agent/get-sessions', { slug: TARGET_SLUG })
    const body1 = await res1.json()
    expect(body1.sessions).toHaveLength(50)
    expect(body1.total).toBe(75)
    expect(body1.offset).toBe(0)
    expect(body1.limit).toBe(50)
    expect(body1.sessions[0].id).toBe('sess-0')

    const res2 = await authedFetch('/x-agent/get-sessions', { slug: TARGET_SLUG, offset: 50 })
    const body2 = await res2.json()
    expect(body2.sessions).toHaveLength(25)
    expect(body2.total).toBe(75)
    expect(body2.sessions[0].id).toBe('sess-50')

    const res3 = await authedFetch('/x-agent/get-sessions', { slug: TARGET_SLUG, limit: 10, offset: 5 })
    const body3 = await res3.json()
    expect(body3.sessions).toHaveLength(10)
    expect(body3.sessions[0].id).toBe('sess-5')
  })
})

describe('/get-transcript', () => {
  beforeEach(() => {
    mockGetAgent.mockResolvedValue({
      slug: TARGET_SLUG,
      frontmatter: { name: 'Target', createdAt: '2024-01-01' },
      instructions: '',
    })
  })

  it('returns idle status + compact messages', async () => {
    reviewDecisions.push('allow')
    mockGetTranscript.mockResolvedValue([
      { type: 'user', message: { role: 'user', content: 'hello' } },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'hi' },
            { type: 'tool_use', id: 't1', name: 'Bash', input: {} },
          ],
        },
      },
    ])
    const res = await authedFetch('/x-agent/get-transcript', {
      slug: TARGET_SLUG,
      sessionId: 'sess-1',
    })
    const body = await res.json()
    expect(body.status).toBe('idle')
    expect(body.messages).toHaveLength(2)
    expect(body.messages[0]).toEqual({ role: 'user', content: 'hello' })
    expect(body.messages[1]).toEqual({ role: 'assistant', content: 'hi' })
  })

  it('keeps tool stubs when fullTranscript is true', async () => {
    reviewDecisions.push('allow')
    mockGetTranscript.mockResolvedValue([
      { type: 'user', message: { role: 'user', content: 'hello' } },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'hi' },
            { type: 'tool_use', id: 't1', name: 'Bash', input: {} },
          ],
        },
      },
    ])
    const res = await authedFetch('/x-agent/get-transcript', {
      slug: TARGET_SLUG,
      sessionId: 'sess-1',
      fullTranscript: true,
    })
    const body = await res.json()
    expect(body.messages[1]).toEqual({
      role: 'assistant',
      content: 'hi\n[tool_use: Bash]',
      toolName: 'Bash',
    })
  })

  it('404s before consulting global status for a session outside the target', async () => {
    reviewDecisions.push('allow')
    mockSessionIsKnown.mockResolvedValue(false)

    const res = await authedFetch('/x-agent/get-transcript', {
      slug: TARGET_SLUG,
      sessionId: 'third-agent-session',
      sync: true,
    })

    expect(res.status).toBe(404)
    expect(mockSessionIsKnown).toHaveBeenCalledWith(expect.objectContaining({ slug: TARGET_SLUG }), 'third-agent-session')
    expect(mockIsSessionActive).not.toHaveBeenCalled()
    expect(mockIsSessionAwaitingInput).not.toHaveBeenCalled()
    expect(mockWaitForIdle).not.toHaveBeenCalled()
    expect(mockGetTranscript).not.toHaveBeenCalled()
  })

  it('reports running / awaiting_input status', async () => {
    reviewDecisions.push('allow')
    mockIsSessionActive.mockReturnValue(true)
    mockGetTranscript.mockResolvedValue([])
    let res = await authedFetch('/x-agent/get-transcript', {
      slug: TARGET_SLUG,
      sessionId: 'sess-1',
    })
    expect((await res.json()).status).toBe('running')

    reviewDecisions.push('allow')
    mockIsSessionActive.mockReturnValue(false)
    mockIsSessionAwaitingInput.mockReturnValue(true)
    res = await authedFetch('/x-agent/get-transcript', {
      slug: TARGET_SLUG,
      sessionId: 'sess-2',
    })
    expect((await res.json()).status).toBe('awaiting_input')
  })

  it('returns the current transcript when an older client sends sync: true', async () => {
    reviewDecisions.push('allow')
    mockIsSessionActive.mockReturnValue(true)
    mockGetTranscript.mockResolvedValue([
      { type: 'user', message: { role: 'user', content: 'hello' } },
    ])

    const res = await authedFetch('/x-agent/get-transcript', {
      slug: TARGET_SLUG,
      sessionId: 'sess-1',
      sync: true,
    })

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ status: 'running', total: 1, messages: [{ content: 'hello' }] })
    expect(mockWaitForIdle).not.toHaveBeenCalled()
  })

  it('returns only the last `limit` messages and the total count', async () => {
    reviewDecisions.push('allow')
    mockGetTranscript.mockResolvedValue([
      { type: 'user', message: { role: 'user', content: 'first' } },
      { type: 'assistant', message: { role: 'assistant', content: 'one' } },
      { type: 'user', message: { role: 'user', content: 'second' } },
      { type: 'assistant', message: { role: 'assistant', content: 'two' } },
      { type: 'assistant', message: { role: 'assistant', content: 'three' } },
    ])
    const res = await authedFetch('/x-agent/get-transcript', {
      slug: TARGET_SLUG,
      sessionId: 'sess-1',
      limit: 2,
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.total).toBe(5)
    expect(body.messages).toHaveLength(2)
    expect(body.messages.map((m: { content: string }) => m.content)).toEqual(['two', 'three'])
  })

  it('returns delivered files independently of message pagination', async () => {
    reviewDecisions.push('allow')
    mockGetTranscript.mockResolvedValue([
      ...deliveredFileTranscript('/workspace/output/report.bin', 4),
      { type: 'assistant', message: { role: 'assistant', content: 'final' } },
    ])

    const res = await authedFetch('/x-agent/get-transcript', {
      slug: TARGET_SLUG,
      sessionId: 'delivered-session',
      limit: 1,
    })

    const body = await res.json()
    expect(body.messages).toEqual([{ role: 'assistant', content: 'final' }])
    expect(body.deliveredFiles).toEqual([{
      deliveryId: 'delivery-1',
      filename: 'report.bin',
      description: 'Result file',
      sizeBytes: 4,
    }])
  })

  it('returns the full transcript and total when limit is omitted', async () => {
    reviewDecisions.push('allow')
    mockGetTranscript.mockResolvedValue([
      { type: 'user', message: { role: 'user', content: 'a' } },
      { type: 'assistant', message: { role: 'assistant', content: 'b' } },
    ])
    const res = await authedFetch('/x-agent/get-transcript', {
      slug: TARGET_SLUG,
      sessionId: 'sess-1',
    })
    const body = await res.json()
    expect(body.total).toBe(2)
    expect(body.messages).toHaveLength(2)
  })

  it('rejects limit below 1 and above 500', async () => {
    reviewDecisions.push('allow')
    for (const limit of [0, 501]) {
      const res = await authedFetch('/x-agent/get-transcript', {
        slug: TARGET_SLUG,
        sessionId: 'sess-1',
        limit,
      })
      expect(res.status).toBe(400)
    }
  })

  it('slices after the quiet view, so limit 1 is the last spoken turn', async () => {
    reviewDecisions.push('allow')
    mockGetTranscript.mockResolvedValue([
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'thinking', thinking: 'do not leak this' }],
        },
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'secret' } }],
        },
      },
      { type: 'assistant', message: { role: 'assistant', content: 'final' } },
    ])
    const res = await authedFetch('/x-agent/get-transcript', {
      slug: TARGET_SLUG,
      sessionId: 'sess-1',
      limit: 1,
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.total).toBe(2)
    expect(body.messages).toHaveLength(1)
    expect(body.messages[0].content).toBe('final')
    expect(JSON.stringify(body)).not.toContain('do not leak this')
    expect(JSON.stringify(body)).not.toContain('secret')
  })
})

describe('/download-file', () => {
  beforeEach(() => {
    mockGetAgent.mockResolvedValue({
      slug: TARGET_SLUG,
      frontmatter: { name: 'Target', createdAt: '2024-01-01' },
      instructions: '',
    })
    mockGetTranscript.mockResolvedValue(deliveredFileTranscript('/workspace/output/result.bin', 4))
  })

  it('streams exact delivered bytes and derives the source path only from the transcript', async () => {
    reviewDecisions.push('allow')
    const bytes = Uint8Array.from([0, 255, 1, 128])
    mockTargetOpen.mockResolvedValue(openBytes(bytes))

    const res = await authedFetch('/x-agent/download-file', {
      slug: TARGET_SLUG,
      sessionId: 'delivered-session',
      deliveryId: 'delivery-1',
      filePath: '/workspace/private/forged.bin',
    })

    expect(res.status).toBe(200)
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes)
    expect(mockTargetOpen).toHaveBeenCalledWith('/workspace/output/result.bin', { confined: true })
    expect(res.headers.get('Content-Disposition')).toContain('filename="result.bin"')
    expect(res.headers.get('Cache-Control')).toBe('private, no-store, max-age=0')
    expect(mockRequestXAgentReview).toHaveBeenCalledWith(
      CALLER_SLUG,
      TARGET_SLUG,
      'Target',
      'read',
      undefined,
      { kind: 'download', filename: 'result.bin' },
    )
  })

  it.each(['allow', 'block'] as const)('follows a saved read decision without a review: %s', async (decision) => {
    const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
    await setPolicy(CALLER_SLUG, 'read', TARGET_SLUG, decision)
    mockTargetOpen.mockResolvedValue(openBytes(Uint8Array.from([0, 255, 1, 128])))
    const res = await authedFetch('/x-agent/download-file', { slug: TARGET_SLUG, sessionId: 'delivered-session', deliveryId: 'delivery-1' })
    expect(res.status).toBe(decision === 'allow' ? 200 : 403)
    expect(mockRequestXAgentReview).not.toHaveBeenCalled()
    if (decision === 'block') expect(mockTargetOpen).not.toHaveBeenCalled()
    else await res.arrayBuffer()
  })

  it('rejects unknown, unresolved, and errored delivery IDs', async () => {
    reviewDecisions.push('allow', 'allow', 'allow')
    const unknown = await authedFetch('/x-agent/download-file', {
      slug: TARGET_SLUG,
      sessionId: 'delivered-session',
      deliveryId: 'unknown',
    })
    expect(unknown.status).toBe(404)

    const unresolved = deliveredFileTranscript('/workspace/output/result.bin', 4)
    unresolved.pop()
    mockGetTranscript.mockResolvedValue(unresolved)
    const unresolvedResponse = await authedFetch('/x-agent/download-file', {
      slug: TARGET_SLUG,
      sessionId: 'delivered-session',
      deliveryId: 'delivery-1',
    })
    expect(unresolvedResponse.status).toBe(404)

    const errored = deliveredFileTranscript('/workspace/output/result.bin', 4) as Array<{
      message?: { content?: Array<{ is_error?: boolean }> }
    }>
    errored[1].message!.content![0].is_error = true
    mockGetTranscript.mockResolvedValue(errored)
    const erroredResponse = await authedFetch('/x-agent/download-file', {
      slug: TARGET_SLUG,
      sessionId: 'delivered-session',
      deliveryId: 'delivery-1',
    })
    expect(erroredResponse.status).toBe(404)
    expect(mockTargetOpen).not.toHaveBeenCalled()
  })

  it('rejects unknown sessions before reading the transcript', async () => {
    reviewDecisions.push('allow')
    mockSessionIsKnown.mockResolvedValue(false)

    const res = await authedFetch('/x-agent/download-file', {
      slug: TARGET_SLUG,
      sessionId: 'other-session',
      deliveryId: 'delivery-1',
    })

    expect(res.status).toBe(404)
    expect(mockGetTranscript).not.toHaveBeenCalled()
    expect(mockTargetOpen).not.toHaveBeenCalled()
  })

  it('applies target viewer ACL and read policy before opening the file', async () => {
    authModeEnabled = true
    reviewDecisions.push('allow')

    const res = await authedFetch('/x-agent/download-file', {
      slug: TARGET_SLUG,
      sessionId: 'delivered-session',
      deliveryId: 'delivery-1',
    })

    expect(res.status).toBe(403)
    expect(mockGetTranscript).not.toHaveBeenCalled()
    expect(mockTargetOpen).not.toHaveBeenCalled()
  })

  it('rejects a file whose current size differs from the successful delivery', async () => {
    reviewDecisions.push('allow')
    mockTargetOpen.mockResolvedValue(openBytes('changed'))

    const res = await authedFetch('/x-agent/download-file', {
      slug: TARGET_SLUG,
      sessionId: 'delivered-session',
      deliveryId: 'delivery-1',
    })

    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatch(/changed/i)
  })

  it('downloads current same-size contents even when an old delivery recorded a digest', async () => {
    reviewDecisions.push('allow')
    const original = Buffer.from('good')
    const replacement = Buffer.from('evil')
    mockGetTranscript.mockResolvedValue(deliveredFileTranscript(
      '/workspace/output/result.bin',
      original.length,
      'delivery-1',
      'a'.repeat(64),
    ))
    mockTargetOpen.mockResolvedValue(openBytes(replacement))

    const res = await authedFetch('/x-agent/download-file', {
      slug: TARGET_SLUG,
      sessionId: 'delivered-session',
      deliveryId: 'delivery-1',
    })

    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Length')).toBe(String(replacement.length))
    expect(Buffer.from(await res.arrayBuffer())).toEqual(replacement)
  })

  it.each([false, true])('streams current bytes over real HTTP (truncated: %s)', async (truncated) => {
    const { serve } = await import('@hono/node-server')
    reviewDecisions.push('allow')
    const original = Buffer.alloc(128 * 1024, 65)
    const bytes = Buffer.alloc(truncated ? original.length / 2 : original.length, 66)
    mockGetTranscript.mockResolvedValue(deliveredFileTranscript(
      '/workspace/output/result.bin', original.length, 'delivery-1',
      'a'.repeat(64),
    ))
    let finishUpstream!: () => void
    const upstreamFinished = new Promise<void>((resolve) => { finishUpstream = resolve })
    mockTargetOpen.mockResolvedValue(openBytes(bytes, original.length, new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(bytes)
        await upstreamFinished
        controller.close()
      },
    })))
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' })
    try {
      if (!server.listening) await new Promise<void>((resolve) => server.once('listening', resolve))
      const address = server.address() as { port: number }
      const response = await fetch(`http://127.0.0.1:${address.port}/x-agent/download-file`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${CALLER_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: TARGET_SLUG, sessionId: 'delivered-session', deliveryId: 'delivery-1' }),
      })
      expect(response.status).toBe(200)
      const reader = response.body!.getReader()
      let received = 0
      while (received < bytes.length) {
        const chunk = await reader.read()
        expect(chunk.done).toBe(false)
        received += chunk.value!.byteLength
      }
      // Truncation must fail at EOF; a complete download can finish as soon
      // as the declared byte count arrives, without a digest pass.
      const completion = reader.read()
      const assertion = truncated
        ? expect(completion).rejects.toThrow()
        : expect(completion).resolves.toMatchObject({ done: true })
      finishUpstream()
      await assertion
    } finally {
      finishUpstream()
      if ('closeAllConnections' in server) server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('does not expose target container error details', async () => {
    reviewDecisions.push('allow')
    mockTargetOpen.mockRejectedValue(new WorkspaceFileError('not-found', '/secret/host/path missing'))

    const res = await authedFetch('/x-agent/download-file', {
      slug: TARGET_SLUG,
      sessionId: 'delivered-session',
      deliveryId: 'delivery-1',
    })

    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Delivered file is no longer available' })
  })

  it('rejects a legacy delivery whose transcript path escapes the workspace', async () => {
    reviewDecisions.push('allow')
    mockGetTranscript.mockResolvedValue(deliveredFileTranscript('/workspace/../../etc/passwd', 4))

    const res = await authedFetch('/x-agent/download-file', {
      slug: TARGET_SLUG,
      sessionId: 'delivered-session',
      deliveryId: 'delivery-1',
    })

    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'Delivered file path is invalid' })
    expect(mockTargetOpen).not.toHaveBeenCalled()
  })
})

// ============================================================================
// Display-slug resolution: model-facing slugs resolve to the canonical id,
// and every ACL / policy / runtime call below keys on the id (not the prefix).
// ============================================================================

describe('display-slug resolution', () => {
  const TARGET_ID = 't1234567ab' // 10-char minted id
  const DISPLAY_SLUG = `pretty-target-${TARGET_ID}`

  beforeEach(async () => {
    await fs.promises.mkdir(path.join(testDir, 'agents', TARGET_ID), { recursive: true })
    await seedAgentRows([TARGET_ID])
    mockGetAgent.mockResolvedValue({
      slug: TARGET_ID,
      frontmatter: { name: 'Pretty Target', createdAt: '2024-01-01' },
      instructions: '',
    })
    mockCreateSession.mockResolvedValue({ id: 'sess-id' })
  })

  it('/list projects {slug(name)}-{id} for a minted agent', async () => {
    const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
    await setPolicy(CALLER_SLUG, 'list', null, 'allow')
    mockListAgents.mockResolvedValue([{ slug: TARGET_ID, frontmatter: { name: 'Pretty Target' } }])
    const res = await authedFetch('/x-agent/list', {})
    const body = await res.json()
    expect(body.agents).toEqual([expect.objectContaining({ slug: DISPLAY_SLUG, name: 'Pretty Target' })])
  })

  it('/invoke accepts the display slug and keys runtime calls on the id', async () => {
    const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
    await setPolicy(CALLER_SLUG, 'invoke', TARGET_ID, 'allow')
    const res = await authedFetch('/x-agent/invoke', { slug: DISPLAY_SLUG, prompt: 'hello' })
    expect(res.status).toBe(200)
    expect(mockRegisterSession).toHaveBeenCalledWith(
      expect.objectContaining({ slug: TARGET_ID }),
      expect.any(String),
      expect.any(String),
      expect.objectContaining({ invokedByAgentSlug: CALLER_SLUG }),
    )
  })

  it('/invoke accepts a wrong-prefix slug (the prefix is decorative)', async () => {
    const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
    await setPolicy(CALLER_SLUG, 'invoke', TARGET_ID, 'allow')
    const res = await authedFetch('/x-agent/invoke', { slug: `anything-${TARGET_ID}`, prompt: 'hi' })
    expect(res.status).toBe(200)
  })

  it('policy is keyed on the resolved id — a block on the id blocks a display-slug invoke', async () => {
    const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
    await setPolicy(CALLER_SLUG, 'invoke', TARGET_ID, 'block')
    const res = await authedFetch('/x-agent/invoke', { slug: DISPLAY_SLUG, prompt: 'hi' })
    expect(res.status).toBe(403)
  })

  it('/get-sessions accepts the display slug and lists by id', async () => {
    const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
    await setPolicy(CALLER_SLUG, 'read', TARGET_ID, 'allow')
    mockListSessions.mockResolvedValue([])
    const res = await authedFetch('/x-agent/get-sessions', { slug: DISPLAY_SLUG })
    expect(res.status).toBe(200)
    expect(mockListSessions).toHaveBeenCalledWith(expect.objectContaining({ slug: TARGET_ID }))
  })

  it('returns 404 for a well-formed display slug whose id does not exist', async () => {
    const res = await authedFetch('/x-agent/invoke', { slug: 'ghost-zzzzzzzzzz', prompt: 'hi' })
    expect(res.status).toBe(404)
  })
})

describe('a card approved after a Block is set does not run the operation', () => {
  // The review only answers "ask". A Block set while the card waits beats the approval, as it would have before the card.
  beforeEach(async () => {
    mockGetAgent.mockResolvedValue({ slug: TARGET_SLUG, frontmatter: { name: 'Target', createdAt: '2024-01-01' }, instructions: '' })
    await grantCallerOwnerTargetAccess()
  })

  it('refuses a message when a Block on the target lands while the card is open', async () => {
    authModeEnabled = true
    const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
    mockRequestXAgentReview.mockImplementationOnce(async () => {
      await setPolicy(CALLER_SLUG, 'invoke', TARGET_SLUG, 'block')
      return 'allow'
    })
    mockCreateSession.mockResolvedValue({ id: 'new-sess-id', slashCommands: [] })
    const res = await authedFetch('/x-agent/invoke', { slug: TARGET_SLUG, prompt: 'hi' })
    expect(res.status).toBe(403)
    expect(mockCreateSession).not.toHaveBeenCalled()
  })
})

describe('/invoke names the model on the review', () => {
  beforeEach(async () => {
    realReviews = true
    mockGetAgent.mockResolvedValue({ slug: TARGET_SLUG, frontmatter: { name: 'Target', createdAt: '2024-01-01' }, instructions: '' })
  })
  afterEach(() => {
    callerReviews().rejectAll()
    realReviews = false
  })

  it('carries the catalog label and effort into the card and the notification text', async () => {
    const reviews = callerReviews()
    mockBindAgentModelChoice.mockResolvedValueOnce({ model: 'haiku', llmProviderId: 'platform' })
    mockResolveConnectionRuntimeInherit.mockResolvedValueOnce({
      model: 'haiku', llmProviderId: 'platform', effort: 'low', speed: 'slow', wireModel: 'claude-haiku-5-5',
      connection: { provider: 'platform', modelOverrides: '[]' },
    })
    const res = authedFetch('/x-agent/invoke', { slug: TARGET_SLUG, prompt: 'hello', model: 'haiku', effort: 'low' })
    await vi.waitFor(() => expect(reviews.pending()).toHaveLength(1))
    const [card] = reviews.pending()
    // The catalog id seeds the card's picker. Haiku runs at one speed, so the speed shown is Normal.
    expect(card.xAgent?.runtime).toEqual({ model: 'claude-haiku-5-5', llmProviderId: 'platform', effort: 'low', speed: 'normal', label: 'Haiku 5.5' })
    expect(card.displayText).toBe('Allow agent to send a message to "Target" on Haiku 5.5?')
    reviews.submit(card.id, 'deny')
    expect((await res).status).toBe(403)
  })
})

describe('a request settled by a sweep from another card is decided again', () => {
  beforeEach(async () => {
    realReviews = true
    mockGetAgent.mockResolvedValue({ slug: TARGET_SLUG, frontmatter: { name: 'Target', createdAt: '2024-01-01' }, instructions: '' })
    mockListSessions.mockResolvedValue([])
  })
  afterEach(() => {
    callerReviews().rejectAll()
    realReviews = false
  })

  it('keeps waiting after a sweep until a saved link allows it', async () => {
    const reviews = callerReviews()
    const res = authedFetch('/x-agent/get-sessions', { slug: TARGET_SLUG })
    await vi.waitFor(() => expect(reviews.pending()).toHaveLength(1))
    const [card] = reviews.pending()

    // Another card's "always" sweeps this card's scope with nothing saved for it.
    reviews.resolveMatching(card.matchedScopes[0], 'allow')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(reviews.pending()).toHaveLength(1)
    expect(mockListSessions).not.toHaveBeenCalled()

    const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
    await setPolicy(CALLER_SLUG, 'read', TARGET_SLUG, 'allow')
    reviews.resolveMatching(card.matchedScopes[0], 'allow')
    expect((await res).status).toBe(200)
    expect(mockListSessions).toHaveBeenCalled()
  })
})

// ============================================================================
// Cross-agent authorization: one decision table for the four target routes
// ============================================================================

describe('cross-agent authorization decision table', () => {
  const MINTED_ID = 'm1234567ab' // 10-char minted id
  const DISPLAY_SLUG = `minted-target-${MINTED_ID}`
  const NAMES: Record<string, string> = { [TARGET_SLUG]: 'Target', [MINTED_ID]: 'Minted Target', [CALLER_SLUG]: 'Caller' }
  const SESSION_ID = 'delivered-session'

  type Decision = 'allow' | 'review' | 'block'
  type Role = 'owner' | 'user' | 'viewer'
  type Outcome = 'ok' | 'not-found' | 'no-access' | 'blocked' | 'denied'
  type RouteName = 'get-sessions' | 'get-transcript' | 'download-file' | 'invoke'

  const READ_NO_ACCESS = 'Forbidden: caller has no access to target agent'
  const ROUTES: Record<RouteName, {
    operation: 'read' | 'invoke'
    otherOperation: 'read' | 'invoke'
    body: (slug: string) => Record<string, unknown>
    noAccess: string
  }> = {
    'get-sessions': { operation: 'read', otherOperation: 'invoke', body: (slug) => ({ slug }), noAccess: READ_NO_ACCESS },
    'get-transcript': { operation: 'read', otherOperation: 'invoke', body: (slug) => ({ slug, sessionId: SESSION_ID }), noAccess: READ_NO_ACCESS },
    'download-file': {
      operation: 'read',
      otherOperation: 'invoke',
      body: (slug) => ({ slug, sessionId: SESSION_ID, deliveryId: 'delivery-1' }),
      noAccess: READ_NO_ACCESS,
    },
    invoke: {
      operation: 'invoke',
      otherOperation: 'read',
      body: (slug) => ({ slug, prompt: 'hi' }),
      noAccess: 'Forbidden: caller has no user access to target agent',
    },
  }
  const ROUTE_NAMES = Object.keys(ROUTES) as RouteName[]

  interface Row {
    name: string
    auth: boolean
    /** How the request names the target. Default: its id. */
    target?: 'id' | 'display' | 'missing' | 'missing-display'
    /** Users holding `owner` on the caller. Default: the seeded owner. */
    callerOwners?: string[]
    /** ACL rows on the target. */
    targetAcl?: Array<[userId: string, role: Role]>
    /** Saved decisions for the route's own operation. */
    exact?: Decision
    global?: Decision
    /** A saved decision for the other operation on the same target: never applies. */
    otherOperation?: Decision
    /** What the person answers if a card is raised. */
    review?: 'allow' | 'deny'
    /** The outcome, for every route or split by the role each needs. */
    expect: Outcome | { read: Outcome; invoke: Outcome }
    /** Whether a card is raised (when the route gets as far as the policy). */
    asks: boolean
  }

  const ROWS: Row[] = [
    // Local mode: no ACL, the policy alone decides.
    { name: 'local, no policy, approved', auth: false, review: 'allow', expect: 'ok', asks: true },
    { name: 'local, no policy, denied', auth: false, review: 'deny', expect: 'denied', asks: true },
    { name: 'local, target allowed', auth: false, exact: 'allow', expect: 'ok', asks: false },
    { name: 'local, target blocked', auth: false, exact: 'block', expect: 'blocked', asks: false },
    { name: 'local, target on review, approved', auth: false, exact: 'review', review: 'allow', expect: 'ok', asks: true },
    { name: 'local, all agents allowed', auth: false, global: 'allow', expect: 'ok', asks: false },
    { name: 'local, all agents blocked', auth: false, global: 'block', expect: 'blocked', asks: false },
    { name: 'local, all agents on review, denied', auth: false, global: 'review', review: 'deny', expect: 'denied', asks: true },
    { name: 'local, target allowed over all blocked', auth: false, exact: 'allow', global: 'block', expect: 'ok', asks: false },
    { name: 'local, target blocked over all allowed', auth: false, exact: 'block', global: 'allow', expect: 'blocked', asks: false },
    { name: 'local, target on review over all allowed, denied', auth: false, exact: 'review', global: 'allow', review: 'deny', expect: 'denied', asks: true },
    { name: 'local, target on review over all blocked, approved', auth: false, exact: 'review', global: 'block', review: 'allow', expect: 'ok', asks: true },
    { name: 'local, only the other operation allowed, denied', auth: false, otherOperation: 'allow', review: 'deny', expect: 'denied', asks: true },
    { name: 'local, only the other operation blocked, approved', auth: false, otherOperation: 'block', review: 'allow', expect: 'ok', asks: true },
    { name: 'local, no owner on the caller and no ACL on the target', auth: false, callerOwners: [], exact: 'allow', expect: 'ok', asks: false },
    { name: 'local, missing target', auth: false, target: 'missing', exact: 'allow', global: 'allow', expect: 'not-found', asks: false },
    { name: 'local, display slug of a missing id', auth: false, target: 'missing-display', global: 'allow', expect: 'not-found', asks: false },
    { name: 'local, display slug, allowed on the id', auth: false, target: 'display', exact: 'allow', expect: 'ok', asks: false },
    { name: 'local, display slug, blocked on the id', auth: false, target: 'display', exact: 'block', expect: 'blocked', asks: false },
    { name: 'local, display slug, no policy, approved', auth: false, target: 'display', review: 'allow', expect: 'ok', asks: true },

    // Auth mode: the caller's owners need a role on the target first.
    { name: 'auth, same owner on both', auth: true, targetAcl: [[OWNER_USER_ID, 'owner']], exact: 'allow', expect: 'ok', asks: false },
    { name: 'auth, owner is a user of the target', auth: true, targetAcl: [[OWNER_USER_ID, 'user']], exact: 'allow', expect: 'ok', asks: false },
    // Invoking: an allow on the target itself needs no role of the owners';
    // anything else that gets past a block asks without it.
    { name: 'auth, owner is a viewer of the target', auth: true, targetAcl: [[OWNER_USER_ID, 'viewer']], exact: 'allow', expect: 'ok', asks: false },
    { name: 'auth, owner is a viewer, no policy, approved', auth: true, targetAcl: [[OWNER_USER_ID, 'viewer']], review: 'allow', expect: 'ok', asks: true },
    { name: 'auth, owner has no role on the target, allowed on it', auth: true, exact: 'allow', global: 'allow', expect: { read: 'no-access', invoke: 'ok' }, asks: false },
    { name: 'auth, no role on the target and blocked: reading meets the ACL, invoking the block', auth: true, exact: 'block', expect: { read: 'no-access', invoke: 'blocked' }, asks: false },
    { name: 'auth, no role on the target and no policy: invoking asks, approved', auth: true, review: 'allow', expect: { read: 'no-access', invoke: 'ok' }, asks: true },
    { name: 'auth, no role on the target and no policy: invoking asks, denied', auth: true, review: 'deny', expect: { read: 'no-access', invoke: 'denied' }, asks: true },
    { name: 'auth, no role on the target, all agents allowed: invoking asks, approved', auth: true, global: 'allow', review: 'allow', expect: { read: 'no-access', invoke: 'ok' }, asks: true },
    { name: 'auth, no role on the target, all agents allowed: invoking asks, denied', auth: true, global: 'allow', review: 'deny', expect: { read: 'no-access', invoke: 'denied' }, asks: true },
    { name: 'auth, no role on the target, on review over all allowed: invoking asks', auth: true, exact: 'review', global: 'allow', review: 'allow', expect: { read: 'no-access', invoke: 'ok' }, asks: true },
    { name: 'auth, no role on the target, allowed on it over all blocked', auth: true, exact: 'allow', global: 'block', expect: { read: 'no-access', invoke: 'ok' }, asks: false },
    { name: 'auth, no role on the target, all agents blocked', auth: true, global: 'block', expect: { read: 'no-access', invoke: 'blocked' }, asks: false },
    { name: 'auth, only someone else has a role on the target', auth: true, targetAcl: [[OTHER_USER_ID, 'owner']], exact: 'allow', expect: { read: 'no-access', invoke: 'ok' }, asks: false },
    { name: 'auth, caller has no owner', auth: true, callerOwners: [], targetAcl: [[OWNER_USER_ID, 'owner']], exact: 'allow', expect: { read: 'no-access', invoke: 'ok' }, asks: false },
    { name: 'auth, second owner of the caller has the role', auth: true, callerOwners: [OWNER_USER_ID, OTHER_USER_ID], targetAcl: [[OTHER_USER_ID, 'user']], exact: 'allow', expect: 'ok', asks: false },
    { name: 'auth, one owner views and the other uses', auth: true, callerOwners: [OWNER_USER_ID, OTHER_USER_ID], targetAcl: [[OWNER_USER_ID, 'viewer'], [OTHER_USER_ID, 'user']], exact: 'allow', expect: 'ok', asks: false },
    { name: 'auth, with access, blocked', auth: true, targetAcl: [[OWNER_USER_ID, 'owner']], exact: 'block', expect: 'blocked', asks: false },
    { name: 'auth, with access, all agents blocked', auth: true, targetAcl: [[OWNER_USER_ID, 'user']], global: 'block', expect: 'blocked', asks: false },
    { name: 'auth, with access, all agents allowed', auth: true, targetAcl: [[OWNER_USER_ID, 'user']], global: 'allow', expect: 'ok', asks: false },
    { name: 'auth, with access, no policy, approved', auth: true, targetAcl: [[OWNER_USER_ID, 'user']], review: 'allow', expect: 'ok', asks: true },
    { name: 'auth, with access, no policy, denied', auth: true, targetAcl: [[OWNER_USER_ID, 'user']], review: 'deny', expect: 'denied', asks: true },
    { name: 'auth, with access, target on review over all allowed, denied', auth: true, targetAcl: [[OWNER_USER_ID, 'user']], exact: 'review', global: 'allow', review: 'deny', expect: 'denied', asks: true },
    { name: 'auth, missing target', auth: true, target: 'missing', global: 'allow', expect: 'not-found', asks: false },
    { name: 'auth, display slug, with access, allowed', auth: true, target: 'display', targetAcl: [[OWNER_USER_ID, 'user']], exact: 'allow', expect: 'ok', asks: false },
    { name: 'auth, display slug, no role on the target', auth: true, target: 'display', exact: 'allow', expect: { read: 'no-access', invoke: 'ok' }, asks: false },
    { name: 'auth, display slug, with access, blocked', auth: true, target: 'display', targetAcl: [[OWNER_USER_ID, 'user']], exact: 'block', expect: 'blocked', asks: false },
  ]

  const EXPECTED: Record<Exclude<Outcome, 'ok' | 'no-access'>, { status: number; error: string }> = {
    'not-found': { status: 404, error: 'Target agent not found' },
    blocked: { status: 403, error: 'Blocked by policy' },
    denied: { status: 403, error: 'Denied by user.' },
  }

  async function grant(userId: string, agentSlug: string, role: Role) {
    await testDb.insert(schema.agentAcl).values({ id: randomUUID(), userId, agentSlug, role, createdAt: new Date() })
  }

  /** Every target-side effect a refused request must not have had. */
  function expectTargetUntouched() {
    expect(mockListSessions).not.toHaveBeenCalled()
    expect(mockTargetOpen).not.toHaveBeenCalled()
    expect(mockEnsureRunning).not.toHaveBeenCalled()
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(mockSendMessage).not.toHaveBeenCalled()
  }

  beforeEach(async () => {
    await fs.promises.mkdir(path.join(testDir, 'agents', MINTED_ID, 'workspace'), { recursive: true })
    await seedAgentRows([MINTED_ID])
    // The names the catalog holds and the names the agent service answers agree.
    for (const [slug, name] of Object.entries(NAMES)) {
      await testDb.update(schema.agents).set({ name }).where(eq(schema.agents.slug, slug))
    }
    mockGetAgent.mockImplementation(async (slug: unknown) =>
      typeof slug === 'string' && NAMES[slug]
        ? { slug, frontmatter: { name: NAMES[slug], createdAt: '2024-01-01' }, instructions: '' }
        : null)
    mockListSessions.mockResolvedValue([])
    mockGetTranscript.mockResolvedValue(deliveredFileTranscript('/workspace/output/result.bin', 4))
    mockTargetOpen.mockImplementation(async () => openBytes(Uint8Array.from([0, 255, 1, 128])))
    const mintedFiles = (agentRegistry.get(MINTED_ID) as LocalAgentActor).store.files as StoreFileOps
    vi.spyOn(mintedFiles, 'open').mockImplementation(mockTargetOpen)
    mockCreateSession.mockResolvedValue({ id: 'new-sess-id', slashCommands: [] })
  })

  describe.each(ROUTE_NAMES)('/%s', (routeName) => {
    const route = ROUTES[routeName]

    it.each(ROWS)('$name', async (row) => {
      const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
      authModeEnabled = row.auth
      const targetId = row.target === 'display' ? MINTED_ID : TARGET_SLUG
      const requested = {
        id: TARGET_SLUG,
        display: DISPLAY_SLUG,
        missing: 'ghost',
        'missing-display': 'ghost-zzzzzzzzzz',
      }[row.target ?? 'id']

      if (row.callerOwners) {
        await testDb.delete(schema.agentAcl).where(eq(schema.agentAcl.agentSlug, CALLER_SLUG))
        for (const userId of row.callerOwners) await grant(userId, CALLER_SLUG, 'owner')
      }
      for (const [userId, role] of row.targetAcl ?? []) await grant(userId, targetId, role)
      if (row.exact) await setPolicy(CALLER_SLUG, route.operation, targetId, row.exact)
      if (row.global) await setPolicy(CALLER_SLUG, route.operation, null, row.global)
      if (row.otherOperation) await setPolicy(CALLER_SLUG, route.otherOperation, targetId, row.otherOperation)
      if (row.review) reviewDecisions.push(row.review)

      const res = await authedFetch(`/x-agent/${routeName}`, route.body(requested))

      const outcome = typeof row.expect === 'string' ? row.expect : row.expect[route.operation]
      if (outcome === 'ok') {
        expect(res.status).toBe(200)
        await res.arrayBuffer()
      } else {
        const expected = outcome === 'no-access' ? { status: 403, error: route.noAccess } : EXPECTED[outcome]
        expect({ status: res.status, body: await res.json() }).toEqual({ status: expected.status, body: { error: expected.error } })
        expectTargetUntouched()
      }

      // A card is raised only once the ACL has let a read through (an invoke
      // meets no ACL), and names the resolved target, never what the request
      // called it.
      const reachesPolicy = outcome === 'ok' || outcome === 'blocked' || outcome === 'denied'
      if (row.asks && reachesPolicy) {
        expect(xAgentReviewRequests).toHaveLength(1)
        expect(xAgentReviewRequests[0]).toMatchObject({
          targetAgentSlug: targetId,
          targetAgentName: NAMES[targetId],
          operation: route.operation,
        })
      } else {
        expect(xAgentReviewRequests).toHaveLength(0)
      }
    })
  })

  describe('statements per request', () => {
    // Each statement is a round trip on Cloudflare D1. The token lookup is left
    // out: this file's token store stands in for it. The calling session's
    // metadata is one more read of the session index, which this file fakes.
    // Sorted: the reads after the target's are started together.
    async function tablesRead(routeName: RouteName, body: Record<string, unknown>) {
      const prepare = vi.spyOn(testSqlite, 'prepare')
      const res = await authedFetch(`/x-agent/${routeName}`, body)
      await res.arrayBuffer()
      const tables = prepare.mock.calls
        .map(([statement]) => /^select .*? from "(\w+)"/.exec(String(statement))?.[1] ?? String(statement))
        .filter((table) => table !== 'proxy_tokens')
        .sort()
      prepare.mockRestore()
      return { status: res.status, tables }
    }
    const READS: RouteName[] = ['get-sessions', 'get-transcript']

    it.each(READS)('/%s in auth mode: the target, the ACL and the policy', async (routeName) => {
      authModeEnabled = true
      const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
      await grant(OWNER_USER_ID, MINTED_ID, 'viewer')
      // Allowed for all agents: no row names the target, the longest policy read.
      await setPolicy(CALLER_SLUG, 'read', null, 'allow')
      expect(await tablesRead(routeName, ROUTES[routeName].body(DISPLAY_SLUG)))
        .toEqual({ status: 200, tables: ['agent_acl', 'agents', 'x_agent_policies'] })
    })

    it.each(READS)('/%s in local mode: the target and the policy', async (routeName) => {
      const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
      await setPolicy(CALLER_SLUG, 'read', null, 'allow')
      expect(await tablesRead(routeName, ROUTES[routeName].body(DISPLAY_SLUG)))
        .toEqual({ status: 200, tables: ['agents', 'x_agent_policies'] })
    })

    it('/download-file in auth mode: the target, the ACL and the policy', async () => {
      authModeEnabled = true
      const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
      await grant(OWNER_USER_ID, MINTED_ID, 'viewer')
      await setPolicy(CALLER_SLUG, 'read', null, 'allow')
      expect(await tablesRead('download-file', ROUTES['download-file'].body(DISPLAY_SLUG)))
        .toEqual({ status: 200, tables: ['agent_acl', 'agents', 'x_agent_policies'] })
    })

    it('/invoke in auth mode: the target, the triggering author, the ACL and the policy', async () => {
      authModeEnabled = true
      const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
      await grant(OWNER_USER_ID, MINTED_ID, 'user')
      await setPolicy(CALLER_SLUG, 'invoke', null, 'allow')
      // An unknown session ends the request right after it is authorized.
      mockSessionIsKnown.mockResolvedValue(false)
      const body = { slug: DISPLAY_SLUG, prompt: 'hi', sessionId: 'unknown-session', _callerSessionId: 'caller-session' }
      await testDb.insert(schema.messageAuthor).values({
        id: randomUUID(), sessionId: 'caller-session', agentSlug: CALLER_SLUG, userId: OWNER_USER_ID, createdAt: new Date(),
      })
      expect(await tablesRead('invoke', body))
        .toEqual({ status: 404, tables: ['agent_acl', 'agents', 'message_author', 'x_agent_policies'] })
    })

    it('/invoke in local mode: the target and the policy', async () => {
      const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
      await setPolicy(CALLER_SLUG, 'invoke', null, 'allow')
      mockSessionIsKnown.mockResolvedValue(false)
      const body = { slug: DISPLAY_SLUG, prompt: 'hi', sessionId: 'unknown-session', _callerSessionId: 'caller-session' }
      expect(await tablesRead('invoke', body)).toEqual({ status: 404, tables: ['agents', 'x_agent_policies'] })
    })

    it('/invoke to itself in local mode: the agent, and no policy', async () => {
      mockSessionIsKnown.mockResolvedValue(false)
      const body = { prompt: 'hi', sessionId: 'unknown-session', _callerSessionId: 'caller-session' }
      expect(await tablesRead('invoke', body)).toEqual({ status: 404, tables: ['agents'] })
    })

    it('a refusal by the ACL costs no more than a pass', async () => {
      authModeEnabled = true
      const refused = await tablesRead('get-sessions', { slug: DISPLAY_SLUG })
      expect(refused.status).toBe(403)
      expect(refused.tables).toEqual(['agent_acl', 'agents', 'x_agent_policies'])
    })
  })

  describe('the order refusals are reported in', () => {
    const invokedSession = 'caller-session-invoked'
    function callerSessionWasInvoked() {
      mockGetSessionMetadata.mockImplementation(async (store: unknown, sessionId: unknown) =>
        (store as { slug: string }).slug === CALLER_SLUG && sessionId === invokedSession
          ? { name: 'invoked', createdAt: new Date().toISOString(), invokedByAgentSlug: 'some-other-agent' }
          : null)
    }
    async function answer(routeName: RouteName, body: Record<string, unknown>) {
      const res = await authedFetch(`/x-agent/${routeName}`, body)
      return { status: res.status, body: await res.json() }
    }

    it('invoke: a missing target comes before the one-hop rule', async () => {
      authModeEnabled = true
      callerSessionWasInvoked()
      expect(await answer('invoke', { slug: 'ghost', prompt: 'hi', _callerSessionId: invokedSession }))
        .toEqual({ status: 404, body: { error: 'Target agent not found' } })
    })

    it('invoke: invoking itself still meets the one-hop rule', async () => {
      authModeEnabled = true
      callerSessionWasInvoked()
      expect(await answer('invoke', { prompt: 'hi', _callerSessionId: invokedSession })).toEqual({
        status: 403,
        body: {
          error: 'This session was invoked by agent "some-other-agent" and cannot invoke agents. Cross-agent invocation is one hop deep.',
        },
      })
      expect(xAgentReviewRequests).toHaveLength(0)
    })

    it('invoke: the one-hop rule comes before the ACL and the policy', async () => {
      authModeEnabled = true
      const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
      await setPolicy(CALLER_SLUG, 'invoke', TARGET_SLUG, 'block')
      callerSessionWasInvoked()
      expect(await answer('invoke', { slug: TARGET_SLUG, prompt: 'hi', _callerSessionId: invokedSession })).toEqual({
        status: 403,
        body: {
          error: 'This session was invoked by agent "some-other-agent" and cannot invoke agents. Cross-agent invocation is one hop deep.',
        },
      })
      expect(xAgentReviewRequests).toHaveLength(0)
    })

    it('invoke: the one-hop rule still refuses a caller the ACL and the policy would let through', async () => {
      authModeEnabled = true
      const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
      await grant(OWNER_USER_ID, TARGET_SLUG, 'owner')
      await setPolicy(CALLER_SLUG, 'invoke', TARGET_SLUG, 'allow')
      callerSessionWasInvoked()
      expect((await answer('invoke', { slug: TARGET_SLUG, prompt: 'hi', _callerSessionId: invokedSession })).status).toBe(403)
      expectTargetUntouched()
    })

    it('invoke: an unknown session is reported only after the policy', async () => {
      authModeEnabled = true
      const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
      mockSessionIsKnown.mockResolvedValue(false)
      const body = { slug: TARGET_SLUG, prompt: 'hi', sessionId: 'unknown-session' }

      reviewDecisions.push('deny')
      expect(await answer('invoke', body)).toEqual({ status: 403, body: { error: 'Denied by user.' } })
      await setPolicy(CALLER_SLUG, 'invoke', TARGET_SLUG, 'block')
      expect(await answer('invoke', body)).toEqual({ status: 403, body: { error: 'Blocked by policy' } })
      await setPolicy(CALLER_SLUG, 'invoke', TARGET_SLUG, 'allow')
      expect(await answer('invoke', body)).toEqual({ status: 404, body: { error: 'Session not found' } })
    })

    it('get-transcript: the ACL, then the policy, then the session', async () => {
      authModeEnabled = true
      const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
      mockSessionIsKnown.mockResolvedValue(false)
      const body = { slug: TARGET_SLUG, sessionId: 'unknown-session' }

      expect(await answer('get-transcript', body)).toEqual({ status: 403, body: { error: READ_NO_ACCESS } })
      await grant(OWNER_USER_ID, TARGET_SLUG, 'viewer')
      await setPolicy(CALLER_SLUG, 'read', TARGET_SLUG, 'block')
      expect(await answer('get-transcript', body)).toEqual({ status: 403, body: { error: 'Blocked by policy' } })
      await setPolicy(CALLER_SLUG, 'read', TARGET_SLUG, 'allow')
      expect(await answer('get-transcript', body)).toEqual({ status: 404, body: { error: 'Session not found' } })
    })

    it('download-file: the ACL, then the session, then the delivery, then the policy', async () => {
      authModeEnabled = true
      const { setPolicy } = await import('@shared/lib/services/x-agent-policy-service')
      await setPolicy(CALLER_SLUG, 'read', TARGET_SLUG, 'block')
      mockSessionIsKnown.mockResolvedValue(false)
      const body = { slug: TARGET_SLUG, sessionId: SESSION_ID, deliveryId: 'unknown-delivery' }

      expect(await answer('download-file', body)).toEqual({ status: 403, body: { error: READ_NO_ACCESS } })
      await grant(OWNER_USER_ID, TARGET_SLUG, 'viewer')
      expect(await answer('download-file', body)).toEqual({ status: 404, body: { error: 'Session not found' } })
      mockSessionIsKnown.mockResolvedValue(true)
      expect(await answer('download-file', body)).toEqual({ status: 404, body: { error: 'Delivered file not found' } })
      expect(await answer('download-file', { ...body, deliveryId: 'delivery-1' }))
        .toEqual({ status: 403, body: { error: 'Blocked by policy' } })
      expect(xAgentReviewRequests).toHaveLength(0)
    })

    // The policy is read alongside the checks before it. A read that fails
    // must not answer for a request an earlier check already refused.
    function policyReadsFail() {
      const prepare = testSqlite.prepare.bind(testSqlite)
      vi.spyOn(testSqlite, 'prepare').mockImplementation((statement: string) => {
        if (statement.includes('from "x_agent_policies"')) throw new Error('policy read failed')
        return prepare(statement)
      })
    }

    it('invoke: the one-hop rule answers even when the policy cannot be read', async () => {
      authModeEnabled = true
      await grant(OWNER_USER_ID, TARGET_SLUG, 'user')
      callerSessionWasInvoked()
      policyReadsFail()
      const refused = await answer('invoke', { slug: TARGET_SLUG, prompt: 'hi', _callerSessionId: invokedSession })
      expect(refused.status).toBe(403)
      expect(refused.body.error).toMatch(/one hop/)
    })

    it.each(['get-sessions', 'get-transcript'] as const)('%s: the ACL answers even when the policy cannot be read', async (routeName) => {
      authModeEnabled = true
      policyReadsFail()
      expect(await answer(routeName, ROUTES[routeName].body(TARGET_SLUG)))
        .toEqual({ status: 403, body: { error: ROUTES[routeName].noAccess } })
    })

    it('invoke: a policy that cannot be read fails the request whatever the owners\' role', async () => {
      authModeEnabled = true
      policyReadsFail()
      const res = await authedFetch('/x-agent/invoke', ROUTES.invoke.body(TARGET_SLUG))
      expect(res.status).toBe(500)
      expectTargetUntouched()
      expect(xAgentReviewRequests).toHaveLength(0)
    })

    it.each(['get-sessions', 'get-transcript', 'invoke'] as const)('%s: a policy that cannot be read fails a request the ACL lets through', async (routeName) => {
      authModeEnabled = true
      await grant(OWNER_USER_ID, TARGET_SLUG, 'user')
      policyReadsFail()
      const res = await authedFetch(`/x-agent/${routeName}`, ROUTES[routeName].body(TARGET_SLUG))
      expect(res.status).toBe(500)
      expectTargetUntouched()
      expect(xAgentReviewRequests).toHaveLength(0)
    })

    it('download-file: no card is raised for a delivery that does not exist', async () => {
      reviewDecisions.push('allow')
      expect(await answer('download-file', { slug: TARGET_SLUG, sessionId: SESSION_ID, deliveryId: 'unknown-delivery' }))
        .toEqual({ status: 404, body: { error: 'Delivered file not found' } })
      expect(xAgentReviewRequests).toHaveLength(0)
    })
  })
})
