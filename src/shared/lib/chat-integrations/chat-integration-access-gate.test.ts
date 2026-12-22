import { seedAgents } from '@shared/lib/db/testing/seed-agents'
import { testDeliveryAttempt } from '../agent-integrations/testing/delivery-attempt'
import type { IntegrationRoute } from '../agent-integrations/types'
import type { DeliveryAttempt } from '../agent-integrations/delivery-queue'
import { inputEvent, mockChatIntegration } from './test-helpers'
import type { IntegrationInputEvent, IntegrationResponseEvent } from '../agent-integrations/types'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import * as path from 'path'
import crypto from 'node:crypto'
import * as schema from '../db/schema'

// ---------------------------------------------------------------------------
// Task 5 — inbound access gate on handleIncomingMessageInner.
//
// The gate hits the REAL access service, which reads/writes the REAL db. We
// wire one in-memory better-sqlite3 behind @shared/lib/db (db + sqlite over a
// single connection, exactly like chat-integration-access-service.test.ts) so
// the gate decisions exercise genuine SQL — bootstrap, pending insert, caps.
//
// The container/agent spend path is stubbed: ensureRunning is the spend spy and
// is made to reject so the handler bails right after the spy records the call —
// we only need to know whether spend was REACHED, never to run it.
// ---------------------------------------------------------------------------

let testDb: ReturnType<typeof drizzle>
let testSqlite: InstanceType<typeof Database>

vi.mock('../db', () => ({
  get db() {
    return testDb
  },
}))

// Manager-shaped mock behind the container host: the actor gets its agent's
// runtime from containerHost.createRuntime(slug), and the adapter forwards each
// runtime method here with the slug prepended.
const containerManager = vi.hoisted(() => ({ ensureRunning: vi.fn() }))
vi.mock('@shared/lib/container/container-host', async () => {
  const { hostFromManagerMock } = await import('@shared/lib/agent-actor/testing/host-from-manager-mock')
  return { containerHost: hostFromManagerMock(containerManager) }
})

// The agent's reviews: a decision submitted to them. The mock is told which agent's.
const mockSubmitReview = vi.hoisted(() => vi.fn())
vi.mock('@shared/lib/proxy/agent-reviews', async (importOriginal) => {
  const { agentReviewsWith } = await import('@shared/lib/agent-actor/testing/agent-store-mocks')
  return agentReviewsWith(await importOriginal<typeof import('@shared/lib/proxy/agent-reviews')>(), (agentSlug) => ({
    submit: (...args) => mockSubmitReview(agentSlug, ...args),
  }))
})

vi.mock('@shared/lib/services/agent-service', () => ({
  agentExists: vi.fn(),
}))

import { agentIntegrationManager } from '../agent-integrations/agent-integration-manager'
import { createIntegrationSession } from '../agent-integrations/store'
import { agents } from '@shared/lib/agent-actor'
import { registerTasks } from '@shared/lib/background-work/testing/register-tasks'

beforeEach(() => registerTasks(agentIntegrationManager))
import { agentExists } from '@shared/lib/services/agent-service'
import {
  getChatAccess,
  approveChatAccess,
  denyChatAccess,
  revokeChatAccess,
} from '@shared/lib/services/chat-integration-access-service'
import type { IncomingMessage } from './chat-agent-integration'

const INT = 'int-tg'

interface ManagerInternals {
  connections: Map<string, unknown>
  messageQueues: Map<string, unknown>
  chatSessions: Map<string, unknown>
  handleIncomingMessageInner: (
    integrationId: string,
    message: IntegrationInputEvent,
    integration: unknown,
    route: IntegrationRoute,
    attempt: DeliveryAttempt,
  ) => Promise<void>
  handleInteractiveResponse: (
    integrationId: string,
    event: IntegrationResponseEvent,
  ) => Promise<void>
}

const mgr = agentIntegrationManager as unknown as ManagerInternals

const integration = {
  id: INT,
  agentSlug: 'test-agent',
  provider: 'telegram',
  name: 'Test Bot',
  model: null,
  effort: null,
  sessionTimeout: 24,
  createdByUserId: null,
}

let sendMessage: ReturnType<typeof vi.fn>

function seedIntegration(requireApproval = true): void {
  const now = Date.now()
  testSqlite
    .prepare(
      `INSERT INTO chat_integrations (id, agent_slug, provider, config, require_approval, created_at, updated_at)
       VALUES (?, 'test-agent', 'telegram', '{}', ?, ?, ?)`,
    )
    .run(INT, requireApproval ? 1 : 0, now, now)
}

function insertAccess(chatId: string, status: 'pending' | 'allowed' | 'denied'): string {
  const id = crypto.randomUUID()
  const now = Date.now()
  testSqlite
    .prepare(
      `INSERT INTO chat_integration_access
         (id, integration_id, external_chat_id, chat_type, status, requested_at, created_at, updated_at)
       VALUES (?, ?, ?, 'private', ?, ?, ?, ?)`,
    )
    .run(id, INT, chatId, status, now, now, now)
  return id
}

function msg(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    externalMessageId: 'm1',
    text: 'hello',
    chatId: 'c1',
    userId: 'u1',
    chatType: 'private',
    userName: 'Alice',
    chatName: 'Alice',
    timestamp: new Date(),
    ...overrides,
  }
}

function injectConn(): void {
  sendMessage = vi.fn().mockResolvedValue('sent-id')
  mgr.connections.set(INT, {
    connector: mockChatIntegration({ sendMessage }),
    integration,
    errorUnsubscribe: null,
    eventUnsubscribe: null,
  })
}

function deliver(message: IncomingMessage): Promise<void> {
  return mgr.handleIncomingMessageInner(INT, inputEvent(message), integration, mockChatIntegration({}).resolveRoute(inputEvent(message)), testDeliveryAttempt).catch(error => { if (error.message !== 'stop-after-spend') throw error })
}

describe('chat-integration inbound access gate', () => {
  beforeEach(async () => {
    testSqlite = new Database(':memory:')
    testDb = drizzle(testSqlite, { schema })
    migrate(testDb, { migrationsFolder: path.join(process.cwd(), 'src/shared/lib/db/migrations') })
    await seedAgents(testDb, 'test-agent')
    seedIntegration(true)

    // The spend-stop stub rejects ensureRunning, which the handler logs via
    // console.error before bailing — expected, so silence it.
    vi.spyOn(console, 'error').mockImplementation(() => {})

    vi.mocked(agentExists).mockReset().mockResolvedValue(true)
    // Stop the handler the moment spend is reached: the spy records the call,
    // the catch swallows the rejection and returns.
    vi.mocked(containerManager.ensureRunning).mockReset().mockRejectedValue(new Error('stop-after-spend'))

    mgr.connections.clear()
    mgr.messageQueues.clear()
    mgr.chatSessions.clear()
    injectConn()
  })

  afterEach(async () => {
    testSqlite?.close()
    mgr.connections.clear()
    mgr.messageQueues.clear()
    mgr.chatSessions.clear()
    vi.restoreAllMocks()
  })

  it('allowed chat → reaches the spend path (container start)', async () => {
    const id = insertAccess('c1', 'pending')
    await approveChatAccess(id, 'owner')

    await deliver(msg({ chatId: 'c1' }))

    expect(containerManager.ensureRunning).toHaveBeenCalledTimes(1)
  })

  it('private first contact → bootstraps to allowed and forwards', async () => {
    await deliver(msg({ chatId: 'c1', chatType: 'private' }))

    const row = (await getChatAccess(INT, 'c1'))
    expect(row?.status).toBe('allowed')
    expect(row?.approvalSource).toBe('auto_first_contact')
    expect(containerManager.ensureRunning).toHaveBeenCalledTimes(1)
  })

  it('group first contact → blocked, pending row, exactly one notice', async () => {
    // A first private contact would bootstrap; bootstrap an unrelated private
    // chat so the group is a genuine second contact and stays pending.
    await deliver(msg({ chatId: 'owner-dm', chatType: 'private' }))
    sendMessage.mockClear()
    vi.mocked(containerManager.ensureRunning).mockClear()

    await deliver(msg({ chatId: 'g1', chatType: 'group', text: 'hi from group' }))

    const row = (await getChatAccess(INT, 'g1'))
    expect(row?.status).toBe('pending')
    expect(row?.requestNoticeSentAt).not.toBeNull()
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(sendMessage).toHaveBeenCalledWith('g1', {
      text: 'This bot needs the owner to approve this conversation before it can respond.',
    })
    expect(containerManager.ensureRunning).not.toHaveBeenCalled()
  })

  it('pending repeat → no second notice', async () => {
    await deliver(msg({ chatId: 'owner-dm', chatType: 'private' }))
    await deliver(msg({ chatId: 'g1', chatType: 'group', text: 'first' }))
    sendMessage.mockClear()

    await deliver(msg({ chatId: 'g1', chatType: 'group', text: 'second' }))

    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('denied chat → silent drop, no notice, no spend', async () => {
    const id = insertAccess('c9', 'pending')
    await denyChatAccess(id, 'owner')

    await deliver(msg({ chatId: 'c9' }))

    expect(sendMessage).not.toHaveBeenCalled()
    expect(containerManager.ensureRunning).not.toHaveBeenCalled()
  })

  it('/start from a new private chat → bootstraps, greets once, agent not invoked', async () => {
    await deliver(msg({ chatId: 'c1', chatType: 'private', text: '/start' }))

    expect((await getChatAccess(INT, 'c1'))?.status).toBe('allowed')
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(sendMessage).toHaveBeenCalledWith('c1', {
      text: "You're connected. Send a message to start.",
    })
    expect(agentExists).not.toHaveBeenCalled()
    expect(containerManager.ensureRunning).not.toHaveBeenCalled()
  })

  it('/start on a non-telegram integration → forwarded to the agent, not intercepted', async () => {
    // The /start greeting is Telegram-only (it's the allowlist bootstrap UX). A
    // literal "/start" on another provider must reach the agent like any message.
    const SLACK = 'int-slack'
    const now = Date.now()
    testSqlite
      .prepare(
        `INSERT INTO chat_integrations (id, agent_slug, provider, config, require_approval, created_at, updated_at)
         VALUES (?, 'test-agent', 'slack', '{}', 1, ?, ?)`,
      )
      .run(SLACK, now, now)
    const slackIntegration = { ...integration, id: SLACK, provider: 'slack' }
    const slackSend = vi.fn().mockResolvedValue('sent-id')
    mgr.connections.set(SLACK, {
      connector: mockChatIntegration({ provider: 'slack', sendMessage: slackSend }),
      integration: slackIntegration,
      errorUnsubscribe: null,
      eventUnsubscribe: null,
    })

    await mgr.handleIncomingMessageInner(SLACK, inputEvent(msg({ chatId: 'sc1', chatType: 'private', text: '/start' })), slackIntegration, { externalId: 'sc1', action: 'run' }, testDeliveryAttempt).catch(error => { if (error.message !== 'stop-after-spend') throw error })

    // Not intercepted with the greeting; reached the spend path (agent lookup +
    // container start) instead.
    expect(slackSend).not.toHaveBeenCalledWith('sc1', { text: "You're connected. Send a message to start." })
    expect(agentExists).toHaveBeenCalled()
    expect(containerManager.ensureRunning).toHaveBeenCalledTimes(1)
  })

  it('revoke between two sends → second is dropped at the gate before spend', async () => {
    const id = insertAccess('c1', 'pending')
    await approveChatAccess(id, 'owner')

    await deliver(msg({ chatId: 'c1', text: 'first' }))
    expect(containerManager.ensureRunning).toHaveBeenCalledTimes(1)

    await revokeChatAccess(id, 'owner')

    await deliver(msg({ chatId: 'c1', text: 'second' }))
    expect(containerManager.ensureRunning).toHaveBeenCalledTimes(1)
  })

  it('revoke mid-flight (after the gate, before container start) → spend re-check drops it', async () => {
    const id = insertAccess('c1', 'pending')
    await approveChatAccess(id, 'owner')

    // Revoke lands during the agentExists await — after the gate has passed but
    // before the container starts. The re-check guarding ensureRunning must catch it.
    vi.mocked(agentExists).mockImplementationOnce(async () => {
      await revokeChatAccess(id, 'owner')
      return true
    })

    await deliver(msg({ chatId: 'c1', text: 'mid-flight' }))

    expect(agentExists).toHaveBeenCalledTimes(1)
    expect(containerManager.ensureRunning).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Task 6 — callback gate on handleInteractiveResponse.
//
// Button-tap callbacks carry the originating chat id. The gate checks
// isChatAllowed before any review/resolve logic, failing closed when the
// chat id is missing (undefined → '' → not allowed).
//
// Spy: the agent's reviews' `submit` — hit on the review: branch immediately
// after the gate, so it's the cheapest probe for "did the handler run?"
// ---------------------------------------------------------------------------

describe('chat-integration callback access gate', () => {
  function callback(chatId?: string): Promise<void> {
    return mgr.handleInteractiveResponse(INT, { type: 'response', externalId: chatId ?? '', requestId: 'test-review', requestKind: 'review', value: 'allow' })
  }

  beforeEach(async () => {
    testSqlite = new Database(':memory:')
    testDb = drizzle(testSqlite, { schema })
    migrate(testDb, { migrationsFolder: path.join(process.cwd(), 'src/shared/lib/db/migrations') })
    await seedAgents(testDb, 'test-agent')
    seedIntegration(true)

    mockSubmitReview.mockReset()
    vi.spyOn(console, 'error').mockImplementation(() => {})

    mgr.connections.clear()
    mgr.messageQueues.clear()
    mgr.chatSessions.clear()
    injectConn()
  })

  afterEach(async () => {
    testSqlite?.close()
    mgr.connections.clear()
    mgr.messageQueues.clear()
    mgr.chatSessions.clear()
    vi.restoreAllMocks()
  })

  it('allowed chat → reaches the review/resolve path', async () => {
    const id = insertAccess('c1', 'pending')
    await approveChatAccess(id, 'owner')

    await callback('c1')

    expect(mockSubmitReview).toHaveBeenCalledTimes(1)
    // Bound to the integration's agent: a caller-supplied review id must not be
    // decidable through another agent's chat.
    expect(mockSubmitReview).toHaveBeenCalledWith('test-agent', 'test-review', 'allow', undefined)
  })

  it('reports the pending review decision to its card, including a second click after settlement', async () => {
    const id = insertAccess('c1', 'pending')
    await approveChatAccess(id, 'owner')
    const onReviewResult = vi.fn()
    const response: IntegrationResponseEvent = {
      type: 'response', externalId: 'c1', requestId: 'test-review', requestKind: 'review', value: 'allow', onReviewResult,
    }
    mockSubmitReview.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    await mgr.handleInteractiveResponse(INT, response)
    await mgr.handleInteractiveResponse(INT, { ...response, value: 'deny' })
    expect(mockSubmitReview.mock.calls).toEqual([
      ['test-agent', 'test-review', 'allow', undefined],
      ['test-agent', 'test-review', 'deny', undefined],
    ])
    expect(onReviewResult.mock.calls).toEqual([[true], [false]])
  })

  it('revoked chat → silently dropped before review/resolve', async () => {
    const id = insertAccess('c1', 'pending')
    await approveChatAccess(id, 'owner')
    await revokeChatAccess(id, 'owner')

    await callback('c1')

    expect(mockSubmitReview).not.toHaveBeenCalled()
  })

  it('unknown chat → silently dropped (no row)', async () => {
    await callback('unknown-chat')

    expect(mockSubmitReview).not.toHaveBeenCalled()
  })

  it('answers a request only from the chat whose session raised it', async () => {
    const id = insertAccess('c1', 'pending')
    await approveChatAccess(id, 'owner')
    await createIntegrationSession({ integrationId: INT, externalId: 'c1', sessionId: 'session-c1' })
    const inputs = (await agents.require('test-agent')).inputs
    await inputs.register({ id: 'other-review', kind: 'proxy_review', scope: { sessionId: 'session-c2' }, blocking: true, payload: {} })
    await inputs.register({ id: 'other-question', kind: 'question', scope: { sessionId: 'session-c2' }, blocking: true, payload: {} })
    await inputs.register({ id: 'own-review', kind: 'proxy_review', scope: { sessionId: 'session-c1' }, blocking: true, payload: {} })
    const alreadyHandled = vi.spyOn(mgr as any, 'replyAlreadyHandled')
    const onReviewResult = vi.fn()

    await mgr.handleInteractiveResponse(INT, { type: 'response', externalId: 'c1', requestId: 'other-review', requestKind: 'review', value: 'allow', onReviewResult })
    expect(mockSubmitReview).not.toHaveBeenCalled()
    expect(onReviewResult).toHaveBeenCalledWith(false)
    await mgr.handleInteractiveResponse(INT, { type: 'response', externalId: 'c1', requestId: 'other-question', requestKind: 'input', value: { q: 'a' } })
    expect(alreadyHandled).toHaveBeenCalledWith(INT, 'c1', 'other-question')
    expect(await inputs.get('other-question')).toBeTruthy()

    await mgr.handleInteractiveResponse(INT, { type: 'response', externalId: 'c1', requestId: 'own-review', requestKind: 'review', value: 'allow', onReviewResult })
    expect(mockSubmitReview).toHaveBeenCalledWith('test-agent', 'own-review', 'allow', undefined)
  })

  it('chatId undefined → fails closed (empty string is not an allowed chat)', async () => {
    // Even if there were a row for '', the gate must reject it.
    await callback(undefined)

    expect(mockSubmitReview).not.toHaveBeenCalled()
  })

  it('chatId undefined → fails closed even where every chat is allowed', async () => {
    testSqlite.prepare('UPDATE chat_integrations SET require_approval = 0').run()
    await callback(undefined)

    expect(mockSubmitReview).not.toHaveBeenCalled()
  })
})
