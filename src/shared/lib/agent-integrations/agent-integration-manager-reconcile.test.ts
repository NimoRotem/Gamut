vi.mock('@shared/lib/agent-actor/agent-catalog', async () =>
  (await import('@shared/lib/agent-actor/testing/agent-fixture')).catalogFixture('test-agent'))

vi.mock('./delivery-store', async () => ({ deliveryStore: (await import('./testing/memory-delivery-store')).memoryDeliveryStore() }))
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// ---------------------------------------------------------------------------
// DB-driven health-check reconcile.
//
// The old runHealthChecks iterated the in-memory `connections` map, and both
// reconnect paths did removeIntegration → connectIntegration. A single failed
// connect left the integration absent from the map, so no later tick ever saw
// it again — permanently dead until app restart, with whatever status happened
// to be in the DB at the time ("stops responding").
//
// The reconcile loop instead treats the DB as the work list: every startup-
// eligible integration (status active/error) is checked each tick, so a failed
// reconnect is simply retried on the next tick. These tests drive
// runHealthChecks() directly with the service layer mocked and connectors
// stubbed, and assert:
//   1. an orphaned integration (in DB, not in the map) is reconnected,
//   2. a FAILED reconnect is retried on its backoff timer (the regression),
//   3. a failure time can fix keeps retrying, and one only a person can fix pauses,
//   3b. the tick leaves a pending retry alone, a system resume jumps it, a pause ends it,
//   4. a present-but-disconnected connector gets a grace window before the
//      manager tears it down (its own reconnect loop goes first),
//   5. recovery writes status 'active' back (both via manager reconnect and
//      via connector self-recovery), so no stale error badge remains,
//   6. healthy integrations cause zero writes and zero rebuilds,
//   7. a failed attempt records status 'error' with the attempt count,
//   8. per-integration in-flight guard: overlapping ticks don't double-connect,
//   9. an integration paused mid-tick is not reconnected.
// ---------------------------------------------------------------------------

vi.mock('@shared/lib/services/agent-integration-service', () => ({
  listStartupAgentIntegrations: vi.fn().mockReturnValue([]),
  listAgentIntegrations: vi.fn().mockReturnValue([]),
  getAgentIntegration: vi.fn(),
  updateAgentIntegrationStatus: vi.fn(),
}))

vi.mock('@shared/lib/services/agent-integration-session-service', () => ({
  getAgentIntegrationSession: vi.fn(),
  getAgentIntegrationSessionBySessionId: vi.fn(),
  createAgentIntegrationSession: vi.fn(),
  updateAgentIntegrationSessionName: vi.fn(),
  archiveAgentIntegrationSession: vi.fn(),
  touchAgentIntegrationSession: vi.fn(),
  listAgentIntegrationSessions: vi.fn().mockReturnValue([]),
  listActiveAgentIntegrationSessions: vi.fn().mockReturnValue([]),
  resolveActiveSession: vi.fn(),
  getLastDisplayName: vi.fn(),
}))

vi.mock('@shared/lib/services/chat-integration-access-service', () => ({
  decideInboundAccess: vi.fn(),
  isChatAllowed: vi.fn().mockReturnValue(true),
  getChatAccess: vi.fn(),
  markNoticeSent: vi.fn(),
}))

vi.mock('./finished-setup', () => ({ clearCompletedChannel: vi.fn() }))

vi.mock('@shared/lib/error-reporting', () => ({
  captureException: vi.fn(),
  addErrorBreadcrumb: vi.fn(),
}))

vi.mock('@shared/lib/notifications/notification-manager', () => ({
  notificationManager: {
    triggerChatIntegrationEvent: vi.fn().mockResolvedValue(undefined),
  },
}))

import { agentIntegrationManager, integrationRetryDelayMs } from './agent-integration-manager'
import { IntegrationNeedsAttentionError } from './agent-integration'
import { captureException } from '@shared/lib/error-reporting'
import { registerTasks } from '@shared/lib/background-work/testing/register-tasks'

beforeEach(() => registerTasks(agentIntegrationManager))
import {
  listStartupAgentIntegrations,
  listAgentIntegrations,
  getAgentIntegration,
  updateAgentIntegrationStatus,
} from '@shared/lib/services/agent-integration-service'
import { notificationManager } from '@shared/lib/notifications/notification-manager'
import type { ChatAgentIntegration } from '../chat-integrations/chat-agent-integration'
import type { ChatIntegration } from '@shared/lib/db/schema'

const listStartupMock = vi.mocked(listStartupAgentIntegrations)
const getIntegrationMock = vi.mocked(getAgentIntegration)
const updateStatusMock = vi.mocked(updateAgentIntegrationStatus)

interface ManagerTestSurface {
  connections: Map<string, { connector: ChatAgentIntegration }>
  chatSessions: Map<string, unknown>
  messageQueues: Map<string, unknown>
  disconnectedSince: Map<string, number>
  consecutiveFailures: Map<string, number>
  retryTimers: Map<string, ReturnType<typeof setTimeout>>
  reconcilingIds: Set<string>
  generations?: Map<string, number>
  isRunning: boolean
  registry: { getDefinition(provider: string): unknown; getProvider(provider: string): unknown }
  runHealthChecks(): Promise<void>
  reconnectAll(): Promise<void>
  createConnector(integration: unknown): Promise<ChatAgentIntegration>
  pauseIntegration(id: string): Promise<void>
  removeIntegration(id: string): Promise<void>
  addIntegration(id: string): Promise<void>
  stop(): void
}

const mgr = agentIntegrationManager as unknown as ManagerTestSurface

const INT = 'int-reconcile-test'

function integrationRow(overrides?: Partial<ChatIntegration>): ChatIntegration {
  return {
    id: INT,
    agentSlug: 'test-agent',
    provider: 'telegram',
    name: 'Test Bot',
    status: 'active',
    statusError: null,
    requireApproval: true,
    sessionTimeout: null,
    createdByUserId: null,
    config: '{}',
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  } as unknown as ChatIntegration
}

interface FakeConnector extends ChatAgentIntegration {
  connectedState: boolean
}

function fakeConnector(opts?: {
  connectImpl?: () => Promise<void>
  disconnectImpl?: () => Promise<void>
}): FakeConnector {
  const c = {
    provider: 'telegram',
    bindHost: vi.fn(),
    sessionsToRecover: async () => [],
    connectedState: true,
    connect: vi.fn(opts?.connectImpl ?? (async () => {})),
    disconnect: vi.fn(opts?.disconnectImpl ?? (async () => {})),
    isConnected: vi.fn(() => c.connectedState),
    onEvent: vi.fn().mockReturnValue(() => {}),
    onError: vi.fn().mockReturnValue(() => {}),
    onRecovered: vi.fn().mockReturnValue(() => {}),
  }
  return c as unknown as FakeConnector
}

/** Seed the DB mocks so `row` is the single startup-eligible integration. */
function seedRow(row: ChatIntegration): void {
  listStartupMock.mockResolvedValue([row])
  getIntegrationMock.mockResolvedValue(row)
}

function resetManagerState(): void {
  // Exercise the public teardown so new lifecycle state cannot leak between tests.
  mgr.stop()
}

beforeEach(async () => {
  vi.clearAllMocks()
  resetManagerState()
  listStartupMock.mockResolvedValue([])
  mgr.isRunning = true
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  resetManagerState()
  mgr.isRunning = false
})

// Real setImmediate drains the manager's awaits while setTimeout is faked.
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)) }

/** Run timers until the pending retry has made its next connect attempt. */
async function fireRetry(): Promise<void> {
  const attempts = vi.mocked(mgr.createConnector).mock.calls.length
  for (let i = 0; i < 5 && vi.mocked(mgr.createConnector).mock.calls.length === attempts; i++) {
    await vi.advanceTimersToNextTimerAsync()
    await flush()
  }
}

const fakeTimeouts = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

describe('integrationRetryDelayMs', () => {
  it('doubles from 30s to a 15-minute cap, with the top half of each step random', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    expect([1, 2, 3, 6, 20].map(integrationRetryDelayMs)).toEqual([15_000, 30_000, 60_000, 450_000, 450_000])
    vi.spyOn(Math, 'random').mockReturnValue(1)
    expect([1, 2, 3, 6, 20].map(integrationRetryDelayMs)).toEqual([30_000, 60_000, 120_000, 900_000, 900_000])
  })
})

describe('reconcile: DB-driven health check', () => {
  it('reconnects an orphaned integration (in DB, missing from the connections map)', async () => {
    const row = integrationRow({ status: 'error' } as Partial<ChatIntegration>)
    seedRow(row)
    const connector = fakeConnector()
    const createSpy = vi.spyOn(mgr, 'createConnector').mockResolvedValue(connector)

    await mgr.runHealthChecks()

    expect(createSpy).toHaveBeenCalledTimes(1)
    expect(connector.connect).toHaveBeenCalledTimes(1)
    expect(mgr.connections.has(INT)).toBe(true)
  })

  it('REGRESSION: a failed reconnect is retried, not orphaned forever', async () => {
    seedRow(integrationRow())
    const failing = fakeConnector({ connectImpl: async () => { throw new Error('network down') } })
    const working = fakeConnector()
    const createSpy = vi.spyOn(mgr, 'createConnector')
    createSpy.mockResolvedValueOnce(failing).mockResolvedValueOnce(working)
    fakeTimeouts()

    // Tick 1: connect fails — integration must NOT silently vanish from the work list.
    await mgr.runHealthChecks()
    expect(failing.connect).toHaveBeenCalledTimes(1)
    expect(mgr.connections.has(INT)).toBe(false)

    // Its retry timer tries again and recovers.
    await fireRetry()
    expect(working.connect).toHaveBeenCalledTimes(1)
    expect(mgr.connections.has(INT)).toBe(true)
  })

  it('keeps retrying a failure time can fix, reporting it once per outage', async () => {
    const row = integrationRow()
    seedRow(row)
    vi.spyOn(mgr, 'createConnector').mockImplementation(async () =>
      fakeConnector({ connectImpl: async () => { throw new Error('getaddrinfo ENOTFOUND slack.com') } }))
    vi.mocked(captureException).mockClear()
    fakeTimeouts()

    await mgr.runHealthChecks()
    for (let i = 1; i < 20; i++) await fireRetry()

    expect(mgr.createConnector).toHaveBeenCalledTimes(20)
    expect(updateStatusMock).not.toHaveBeenCalledWith(INT, 'paused', expect.anything())
    expect(updateStatusMock).toHaveBeenLastCalledWith(INT, 'error', expect.stringContaining('attempt 20'))
    expect(captureException).toHaveBeenCalledTimes(1)
  })

  it('leaves a pending retry to its timer, lets a system resume jump it, and drops it on pause', async () => {
    seedRow(integrationRow())
    vi.spyOn(mgr, 'createConnector').mockImplementation(async () =>
      fakeConnector({ connectImpl: async () => { throw new Error('getaddrinfo ENOTFOUND slack.com') } }))
    fakeTimeouts()

    await mgr.runHealthChecks()
    await mgr.runHealthChecks()
    expect(mgr.createConnector).toHaveBeenCalledTimes(1)

    const resuming = mgr.reconnectAll()
    await flush()
    expect(mgr.createConnector).toHaveBeenCalledTimes(2)

    await mgr.pauseIntegration(INT)
    expect(mgr.retryTimers.size).toBe(0)
    await vi.runAllTimersAsync()
    await resuming
    expect(mgr.createConnector).toHaveBeenCalledTimes(2)
  })

  it('waits out each backoff step before the next attempt', async () => {
    seedRow(integrationRow())
    vi.spyOn(mgr, 'createConnector').mockImplementation(async () =>
      fakeConnector({ connectImpl: async () => { throw new Error('getaddrinfo ENOTFOUND slack.com') } }))
    vi.spyOn(Math, 'random').mockReturnValue(0)
    fakeTimeouts()
    await mgr.runHealthChecks()

    for (const [attempts, step] of [[1, 15_000], [2, 30_000], [3, 60_000]]) {
      await vi.advanceTimersByTimeAsync(step - 1)
      await flush()
      expect(mgr.createConnector).toHaveBeenCalledTimes(attempts)
      await vi.advanceTimersByTimeAsync(1)
      await flush()
      expect(mgr.createConnector).toHaveBeenCalledTimes(attempts + 1)
    }
  })

  it('a connect made by someone else ends the pending retry instead of tearing it down later', async () => {
    seedRow(integrationRow({ status: 'error' } as Partial<ChatIntegration>))
    const working = fakeConnector()
    vi.spyOn(mgr, 'createConnector')
      .mockResolvedValueOnce(fakeConnector({ connectImpl: async () => { throw new Error('getaddrinfo ENOTFOUND slack.com') } }))
      .mockResolvedValueOnce(working)
    fakeTimeouts()
    await mgr.runHealthChecks()

    await mgr.addIntegration(INT)
    expect(mgr.retryTimers.size).toBe(0)
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000)
    await flush()

    expect(mgr.createConnector).toHaveBeenCalledTimes(2)
    expect(working.disconnect).not.toHaveBeenCalled()
  })

  it('a wake reconnect that succeeds ends the pending retry', async () => {
    seedRow(integrationRow())
    const working = fakeConnector()
    vi.spyOn(mgr, 'createConnector')
      .mockResolvedValueOnce(fakeConnector({ connectImpl: async () => { throw new Error('getaddrinfo ENOTFOUND slack.com') } }))
      .mockResolvedValueOnce(working)
    fakeTimeouts()
    await mgr.runHealthChecks()

    await mgr.reconnectAll()
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000)
    await flush()

    expect(mgr.createConnector).toHaveBeenCalledTimes(2)
    expect(working.disconnect).not.toHaveBeenCalled()
  })

  it('a retry does not reconnect a row that left active or error while it waited', async () => {
    const row = integrationRow()
    seedRow(row)
    vi.spyOn(mgr, 'createConnector').mockImplementation(async () =>
      fakeConnector({ connectImpl: async () => { throw new Error('getaddrinfo ENOTFOUND slack.com') } }))
    fakeTimeouts()
    await mgr.runHealthChecks()

    getIntegrationMock.mockResolvedValue({ ...row, status: 'disconnected' } as ChatIntegration)
    await vi.advanceTimersByTimeAsync(60_000)
    await flush()

    expect(mgr.createConnector).toHaveBeenCalledTimes(1)
  })

  it('pauses at once on a failure only a person can fix, then attempts stop', async () => {
    const row = integrationRow()
    seedRow(row)
    vi.spyOn(mgr, 'createConnector').mockImplementation(async () =>
      fakeConnector({ connectImpl: async () => { throw new IntegrationNeedsAttentionError('Slack bot token invalid: invalid_auth') } }))

    await mgr.runHealthChecks()

    expect(updateStatusMock).toHaveBeenCalledWith(INT, 'paused', 'Slack bot token invalid: invalid_auth')
    expect(mgr.consecutiveFailures.has(INT)).toBe(false)

    // Once paused the service stops listing it — no further attempts.
    listStartupMock.mockResolvedValue([])
    await mgr.runHealthChecks()
    expect(mgr.createConnector).toHaveBeenCalledTimes(1)
  })

  it('gives a present-but-disconnected connector a grace window before rebuilding', async () => {
    seedRow(integrationRow())
    const dead = fakeConnector()
    dead.connectedState = false
    mgr.connections.set(INT, { connector: dead } as never)
    const createSpy = vi.spyOn(mgr, 'createConnector').mockResolvedValue(fakeConnector())

    // First tick inside the grace window: the connector's own reconnect loop
    // (iMessage backoff, Slack socket-mode restart) gets to try first.
    await mgr.runHealthChecks()
    expect(createSpy).not.toHaveBeenCalled()
    expect(mgr.connections.get(INT)?.connector).toBe(dead)

    // Past the grace window the manager steps in and rebuilds.
    mgr.disconnectedSince.set(INT, Date.now() - 10 * 60 * 1000)
    await mgr.runHealthChecks()
    expect(createSpy).toHaveBeenCalledTimes(1)
  })

  it('writes status active back after a successful manager reconnect of an error-status row', async () => {
    seedRow(integrationRow({ status: 'error' } as Partial<ChatIntegration>))
    vi.spyOn(mgr, 'createConnector').mockResolvedValue(fakeConnector())

    await mgr.runHealthChecks()

    expect(updateStatusMock).toHaveBeenCalledWith(INT, 'active', null, { unlessDisconnected: true })
  })

  it('clears a stale error badge when the connector self-recovered', async () => {
    seedRow(integrationRow({ status: 'error' } as Partial<ChatIntegration>))
    const healthy = fakeConnector() // connectedState=true: recovered on its own
    mgr.connections.set(INT, { connector: healthy } as never)
    const createSpy = vi.spyOn(mgr, 'createConnector').mockResolvedValue(fakeConnector())

    await mgr.runHealthChecks()

    // No rebuild — just the badge fix.
    expect(createSpy).not.toHaveBeenCalled()
    expect(updateStatusMock).toHaveBeenCalledWith(INT, 'active', null, { unlessDisconnected: true })
  })

  it('does nothing for a healthy active integration', async () => {
    seedRow(integrationRow())
    mgr.connections.set(INT, { connector: fakeConnector() } as never)
    const createSpy = vi.spyOn(mgr, 'createConnector').mockResolvedValue(fakeConnector())

    await mgr.runHealthChecks()

    expect(createSpy).not.toHaveBeenCalled()
    expect(updateStatusMock).not.toHaveBeenCalled()
  })

  it('records status error with the attempt count on a failed reconnect', async () => {
    seedRow(integrationRow())
    vi.spyOn(mgr, 'createConnector').mockImplementation(async () =>
      fakeConnector({ connectImpl: async () => { throw new Error('boom') } }))

    fakeTimeouts()
    await mgr.runHealthChecks()
    expect(updateStatusMock).toHaveBeenCalledWith(INT, 'error', expect.stringContaining('attempt 1'))

    await fireRetry()
    expect(updateStatusMock).toHaveBeenCalledWith(INT, 'error', expect.stringContaining('attempt 2'))
  })

  it('notifies the user on the first failure only, not every tick', async () => {
    seedRow(integrationRow())
    vi.spyOn(mgr, 'createConnector').mockImplementation(async () =>
      fakeConnector({ connectImpl: async () => { throw new Error('boom') } }))

    fakeTimeouts()
    await mgr.runHealthChecks()
    await fireRetry()
    await fireRetry()
    // Let the fire-and-forget dynamic import in emitNotification settle.
    await flush()
    expect(mgr.createConnector).toHaveBeenCalledTimes(3)

    const errorNotifications = vi.mocked(notificationManager.triggerChatIntegrationEvent)
      .mock.calls.filter((c) => c[3] === 'error')
    expect(errorNotifications.length).toBe(1)
  })

  it('reports and announces an outage that starts at boot once, not again on the first tick', async () => {
    seedRow(integrationRow())
    vi.spyOn(mgr, 'createConnector').mockImplementation(async () =>
      fakeConnector({ connectImpl: async () => { throw new Error('getaddrinfo ENOTFOUND slack.com') } }))
    mgr.isRunning = false
    fakeTimeouts()
    await agentIntegrationManager.start()
    await fireRetry()
    await fireRetry()
    await flush()

    expect(mgr.createConnector).toHaveBeenCalledTimes(3)
    expect(captureException).toHaveBeenCalledTimes(1)
    const errorNotifications = vi.mocked(notificationManager.triggerChatIntegrationEvent)
      .mock.calls.filter((c) => c[3] === 'error')
    expect(errorNotifications.length).toBe(1)
  })

  it('says nothing about a boot connect that a pause cancelled', async () => {
    seedRow(integrationRow())
    let failConnect: (err: Error) => void = () => {}
    vi.spyOn(mgr, 'createConnector').mockImplementation(async () =>
      fakeConnector({ connectImpl: () => new Promise<void>((_resolve, reject) => { failConnect = reject }) }))
    mgr.isRunning = false
    const starting = agentIntegrationManager.start()
    await new Promise((r) => setTimeout(r, 0))
    await mgr.pauseIntegration(INT)
    failConnect(new Error('Slack connector was disconnected during connect'))
    await starting
    await new Promise((r) => setTimeout(r, 0))

    expect(captureException).not.toHaveBeenCalled()
    expect(vi.mocked(notificationManager.triggerChatIntegrationEvent).mock.calls.filter((c) => c[3] === 'error')).toEqual([])
  })

  it('in-flight guard: an integration mid-reconnect is skipped by the next tick', async () => {
    seedRow(integrationRow())
    let releaseConnect: () => void = () => {}
    const hanging = fakeConnector({
      connectImpl: () => new Promise<void>((resolve) => { releaseConnect = resolve }),
    })
    const createSpy = vi.spyOn(mgr, 'createConnector').mockResolvedValue(hanging)

    const tick1 = mgr.runHealthChecks()
    // Give tick1 a chance to enter the connect await.
    await new Promise((r) => setTimeout(r, 0))
    await mgr.runHealthChecks() // overlapping tick — must not double-connect

    expect(createSpy).toHaveBeenCalledTimes(1)

    releaseConnect()
    await tick1
    expect(mgr.connections.has(INT)).toBe(true)
  })

  it('skips an integration paused between the list snapshot and the attempt', async () => {
    const row = integrationRow()
    listStartupMock.mockResolvedValue([row])
    // Fresh re-read says paused — user acted mid-tick.
    getIntegrationMock.mockResolvedValue({ ...row, status: 'paused' } as ChatIntegration)
    const createSpy = vi.spyOn(mgr, 'createConnector').mockResolvedValue(fakeConnector())

    await mgr.runHealthChecks()

    expect(createSpy).not.toHaveBeenCalled()
    expect(mgr.connections.has(INT)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Lifecycle operations racing an in-flight rebuild.
//
// A rebuild spans two await gaps — the old connector's teardown and the new
// connector's connect — and user lifecycle operations (pause, delete, config
// update) can land inside either. Every public lifecycle mutation bumps a
// per-integration generation; a rebuild captures the generation up front and
// treats any change as CANCELLATION: no reconnect from its (now stale) row
// snapshot, no status writes over what the user's operation just wrote, and
// any socket it opened anyway is torn down. Without this, a background rebuild
// could resurrect a paused integration or restore pre-update credentials.
// ---------------------------------------------------------------------------

describe('reconcile: lifecycle operations racing a rebuild', () => {
  /** Let the microtask queue drain so an in-flight rebuild reaches its next await. */
  const settle = () => new Promise((r) => setTimeout(r, 0))

  it('a pause landing during the teardown await cancels the rebuild (stale-row reconnect)', async () => {
    const row = integrationRow()
    seedRow(row) // getAgentIntegration keeps returning the stale ACTIVE row: only the generation can save us
    let releaseDisconnect: () => void = () => {}
    const dead = fakeConnector({
      disconnectImpl: () => new Promise<void>((r) => { releaseDisconnect = r }),
    })
    dead.connectedState = false
    mgr.connections.set(INT, { connector: dead } as never)
    mgr.disconnectedSince.set(INT, Date.now() - 10 * 60 * 1000) // grace expired
    const createSpy = vi.spyOn(mgr, 'createConnector').mockResolvedValue(fakeConnector())

    const tick = mgr.runHealthChecks()
    await settle() // rebuild is now awaiting the old connector's teardown

    await mgr.pauseIntegration(INT) // user pauses; returns successfully
    releaseDisconnect()
    await tick

    // The rebuild must stand down completely: no reconnect, no status write
    // over the pause, nothing left in the map.
    expect(createSpy).not.toHaveBeenCalled()
    expect(mgr.connections.has(INT)).toBe(false)
    expect(updateStatusMock).toHaveBeenCalledWith(INT, 'paused', undefined)
    expect(updateStatusMock).not.toHaveBeenCalledWith(INT, 'error', expect.anything())
  })

  it('a pause landing during the connect await tears the new connector down and writes no active badge', async () => {
    seedRow(integrationRow({ status: 'error' } as Partial<ChatIntegration>))
    let releaseConnect: () => void = () => {}
    const connector = fakeConnector({
      connectImpl: () => new Promise<void>((r) => { releaseConnect = r }),
    })
    vi.spyOn(mgr, 'createConnector').mockResolvedValue(connector)

    const tick = mgr.runHealthChecks() // orphan rebuild starts, connect in flight
    await settle()

    await mgr.pauseIntegration(INT)
    releaseConnect() // the connect "succeeds" — but the user owns the integration now
    await tick

    expect(mgr.connections.has(INT)).toBe(false)
    expect(connector.disconnect).toHaveBeenCalled()
    // The error-row success path must NOT write 'active' over the fresh 'paused'.
    expect(updateStatusMock).not.toHaveBeenCalledWith(INT, 'active', null, { unlessDisconnected: true })
  })

  it('a connect FAILURE after a pause writes no error status and counts no failure', async () => {
    seedRow(integrationRow())
    let rejectConnect: (e: Error) => void = () => {}
    const connector = fakeConnector({
      connectImpl: () => new Promise<void>((_r, rej) => { rejectConnect = rej }),
    })
    vi.spyOn(mgr, 'createConnector').mockResolvedValue(connector)

    const tick = mgr.runHealthChecks()
    await settle()

    await mgr.pauseIntegration(INT)
    rejectConnect(new Error('socket torn down by the pause'))
    await tick

    // A cancelled rebuild reports nothing: writing 'error' here would flip the
    // row back to startup-eligible and resurrect the paused integration.
    expect(updateStatusMock).not.toHaveBeenCalledWith(INT, 'error', expect.anything())
    expect(mgr.consecutiveFailures.has(INT)).toBe(false)
  })

  it('a config update mid-rebuild wins: the stale rebuild does not resurrect the old connector', async () => {
    const rowV1 = integrationRow({ config: '{"v":1}' } as Partial<ChatIntegration>)
    const rowV2 = integrationRow({ config: '{"v":2}' } as Partial<ChatIntegration>)
    seedRow(rowV1)

    let releaseOldConnect: () => void = () => {}
    const connOld = fakeConnector({
      connectImpl: () => new Promise<void>((r) => { releaseOldConnect = r }),
    })
    const connNew = fakeConnector()
    let calls = 0
    vi.spyOn(mgr, 'createConnector').mockImplementation(async () => (++calls === 1 ? connOld : connNew))

    const tick = mgr.runHealthChecks() // rebuild from rowV1, connect in flight
    await settle()

    // Route-style config update: remove + add with the new row.
    await mgr.removeIntegration(INT)
    seedRow(rowV2)
    await mgr.addIntegration(INT)
    expect(mgr.connections.get(INT)?.connector).toBe(connNew)

    releaseOldConnect() // the STALE connect (old credentials) resolves late
    await tick

    // The new-credential connector must still own the integration; the stale
    // one must be torn down, not installed.
    expect(mgr.connections.get(INT)?.connector).toBe(connNew)
    expect(connOld.disconnect).toHaveBeenCalled()
    expect(connNew.disconnect).not.toHaveBeenCalled()
  })

  it("a stale rebuild's connect FAILURE must not tear down the winner that replaced it", async () => {
    const rowV1 = integrationRow({ config: '{"v":1}' } as Partial<ChatIntegration>)
    const rowV2 = integrationRow({ config: '{"v":2}' } as Partial<ChatIntegration>)
    seedRow(rowV1)

    let rejectOldConnect: (e: Error) => void = () => {}
    const connOld = fakeConnector({
      connectImpl: () => new Promise<void>((_r, rej) => { rejectOldConnect = rej }),
    })
    const connNew = fakeConnector()
    let calls = 0
    vi.spyOn(mgr, 'createConnector').mockImplementation(async () => (++calls === 1 ? connOld : connNew))

    const tick = mgr.runHealthChecks()
    await settle()

    await mgr.removeIntegration(INT)
    seedRow(rowV2)
    await mgr.addIntegration(INT)

    rejectOldConnect(new Error('old credentials no longer valid'))
    await tick

    // The loser's failure cleanup must only touch what it owns.
    expect(mgr.connections.get(INT)?.connector).toBe(connNew)
    expect(connNew.disconnect).not.toHaveBeenCalled()
    expect(updateStatusMock).not.toHaveBeenCalledWith(INT, 'error', expect.anything())
  })

  it('stop() during the teardown await is not resurrected by the in-flight rebuild', async () => {
    seedRow(integrationRow())
    let releaseDisconnect: () => void = () => {}
    const dead = fakeConnector({
      disconnectImpl: () => new Promise<void>((r) => { releaseDisconnect = r }),
    })
    dead.connectedState = false
    mgr.connections.set(INT, { connector: dead } as never)
    mgr.disconnectedSince.set(INT, Date.now() - 10 * 60 * 1000)
    const createSpy = vi.spyOn(mgr, 'createConnector').mockResolvedValue(fakeConnector())

    const tick = mgr.runHealthChecks()
    await settle() // rebuild parked on the teardown await

    mgr.stop() // app shutdown (or web-server restart)
    releaseDisconnect()
    await tick

    // A stopped manager must stay stopped: no fresh connector, empty map.
    expect(createSpy).not.toHaveBeenCalled()
    expect(mgr.connections.size).toBe(0)
  })
})

describe('setups waiting on someone outside Gamut', () => {
  it('a pass connects a setup its provider says finished, one check per setup at a time, never a paused one', async () => {
    const waiting = integrationRow({ status: 'disconnected' } as Partial<ChatIntegration>)
    let answer!: (result: 'finished' | 'waiting') => void
    const finish = vi.fn(() => new Promise<'finished' | 'waiting'>(resolve => { answer = resolve }))
    vi.spyOn(mgr.registry, 'getDefinition').mockReturnValue({ capabilities: [] })
    vi.spyOn(mgr.registry, 'getProvider').mockReturnValue({ setup: { finish } })
    vi.mocked(listAgentIntegrations).mockResolvedValue([waiting, integrationRow({ id: 'paused', status: 'paused' } as Partial<ChatIntegration>)])
    getIntegrationMock.mockResolvedValue(waiting)
    const resume = vi.spyOn(agentIntegrationManager, 'resumeIntegration').mockResolvedValue()

    await mgr.runHealthChecks()
    await mgr.runHealthChecks()
    expect(finish.mock.calls).toEqual([[waiting]])
    answer('waiting')
    await flush()
    expect(resume).not.toHaveBeenCalled()
    await mgr.runHealthChecks()
    answer('finished')
    await flush()
    expect(resume).toHaveBeenCalledWith(INT)
    expect(finish).toHaveBeenCalledTimes(2)
  })

  it('a check asked for now joins the one the pass started and answers once it connects', async () => {
    const waiting = integrationRow({ status: 'disconnected' } as Partial<ChatIntegration>)
    let answer!: (result: 'finished' | 'waiting') => void
    const finish = vi.fn(() => new Promise<'finished' | 'waiting'>(resolve => { answer = resolve }))
    vi.spyOn(mgr.registry, 'getDefinition').mockReturnValue({ capabilities: [] })
    vi.spyOn(mgr.registry, 'getProvider').mockReturnValue({ setup: { finish } })
    vi.mocked(listAgentIntegrations).mockResolvedValue([waiting])
    getIntegrationMock.mockResolvedValue(waiting)
    const resume = vi.spyOn(agentIntegrationManager, 'resumeIntegration').mockResolvedValue()

    await mgr.runHealthChecks()
    let answered = false
    const asked = agentIntegrationManager.finishWaitingSetup(INT).then(() => { answered = true })
    await flush()
    expect(answered).toBe(false)
    answer('finished')
    await asked
    expect(finish).toHaveBeenCalledTimes(1)
    expect(resume).toHaveBeenCalledWith(INT)
  })

  it('a pause that lands during the check keeps the integration paused', async () => {
    const waiting = integrationRow({ status: 'disconnected' } as Partial<ChatIntegration>)
    let answer!: (result: 'finished' | 'waiting') => void
    vi.spyOn(mgr.registry, 'getDefinition').mockReturnValue({ capabilities: [] })
    vi.spyOn(mgr.registry, 'getProvider').mockReturnValue({ setup: { finish: () => new Promise(resolve => { answer = resolve }) } })
    vi.mocked(listAgentIntegrations).mockResolvedValue([waiting])
    getIntegrationMock.mockResolvedValue(waiting)
    const resume = vi.spyOn(agentIntegrationManager, 'resumeIntegration').mockResolvedValue()

    await mgr.runHealthChecks()
    void mgr.pauseIntegration(INT)
    answer('finished')
    await flush()
    expect(resume).not.toHaveBeenCalled()
  })

  it('a check that keeps failing reports once until one succeeds, whether the pass or a click met it', async () => {
    const finish = vi.fn().mockRejectedValueOnce(new Error('down')).mockRejectedValueOnce(new Error('down'))
      .mockResolvedValueOnce('waiting').mockRejectedValueOnce(new Error('down'))
    const waiting = integrationRow({ status: 'disconnected' } as Partial<ChatIntegration>)
    vi.spyOn(mgr.registry, 'getDefinition').mockReturnValue({ capabilities: [] })
    vi.spyOn(mgr.registry, 'getProvider').mockReturnValue({ setup: { finish } })
    vi.mocked(listAgentIntegrations).mockResolvedValue([waiting])
    getIntegrationMock.mockResolvedValue(waiting)
    const click = () => agentIntegrationManager.finishWaitingSetup(INT).catch(() => {})

    for (const [check, reports] of [[() => mgr.runHealthChecks(), 1], [click, 1], [click, 1], [() => mgr.runHealthChecks(), 2]] as const) {
      await check()
      await flush()
      expect(captureException).toHaveBeenCalledTimes(reports)
    }
  })

  it('a reconnect that ends waiting on an owner lifts its pause, so the approval connects it', async () => {
    const waiting = integrationRow({ status: 'disconnected' } as Partial<ChatIntegration>)
    vi.spyOn(mgr.registry, 'getDefinition').mockReturnValue({ capabilities: [] })
    vi.spyOn(mgr.registry, 'getProvider').mockReturnValue({ setup: { finish: async () => 'finished' } })
    getIntegrationMock.mockResolvedValue(waiting)
    const resume = vi.spyOn(agentIntegrationManager, 'resumeIntegration').mockResolvedValue()

    await mgr.pauseIntegration(INT)
    await agentIntegrationManager.awaitSetup(INT)
    expect(updateStatusMock).toHaveBeenLastCalledWith(INT, 'disconnected', undefined)
    await agentIntegrationManager.finishWaitingSetup(INT)
    expect(resume).toHaveBeenCalledWith(INT)
  })

  it('asks every waiting setup at start, a full pass interval before the first tick', async () => {
    const waiting = integrationRow({ status: 'disconnected' } as Partial<ChatIntegration>)
    const finish = vi.fn(async () => 'waiting' as const)
    vi.spyOn(mgr.registry, 'getDefinition').mockReturnValue({ capabilities: [] })
    vi.spyOn(mgr.registry, 'getProvider').mockReturnValue({ setup: { finish } })
    vi.mocked(listAgentIntegrations).mockResolvedValue([waiting])
    mgr.isRunning = false

    await agentIntegrationManager.start()
    await flush()
    expect(finish).toHaveBeenCalledWith(waiting)
  })

  it('a stop during the check still resumes the saved install for the next start', async () => {
    const waiting = integrationRow({ status: 'disconnected' } as Partial<ChatIntegration>)
    let answer!: (result: 'finished' | 'waiting') => void
    vi.spyOn(mgr.registry, 'getDefinition').mockReturnValue({ capabilities: [] })
    vi.spyOn(mgr.registry, 'getProvider').mockReturnValue({ setup: { finish: () => new Promise(resolve => { answer = resolve }) } })
    vi.mocked(listAgentIntegrations).mockResolvedValue([waiting])
    getIntegrationMock.mockResolvedValue(waiting)
    const resume = vi.spyOn(agentIntegrationManager, 'resumeIntegration').mockResolvedValue()
    mgr.generations!.set(INT, 1)

    await mgr.runHealthChecks()
    mgr.stop()
    answer('finished')
    await flush()
    expect(resume).toHaveBeenCalledWith(INT)
  })
})
