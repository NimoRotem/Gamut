import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  publish: vi.fn(),
  afterSessionSettled: vi.fn(),
  sessionStarted: vi.fn(),
  openWidgetRepairSession: vi.fn(async () => ({ started: true, sessionId: 'repair-1' })),
  afterCalleeEvent: vi.fn(async () => {}),
  afterCalleeSettled: vi.fn(async () => {}),
}))

// The feed only hints to clients; here it reaches no one, so whatever the
// host does next cannot have come through it.
vi.mock('@shared/lib/notifications/global-feed', () => ({ globalFeed: { publish: mocks.publish } }))
vi.mock('@shared/lib/services/widget-refresh-service', () => ({
  widgetRefreshService: { afterSessionSettled: mocks.afterSessionSettled },
}))
vi.mock('@shared/lib/services/widget-repair-service', () => ({
  openWidgetRepairSession: mocks.openWidgetRepairSession,
}))
vi.mock('@shared/lib/agent-integrations/agent-integration-manager', () => ({
  agentIntegrationManager: { sessionStarted: mocks.sessionStarted },
}))
vi.mock('@shared/lib/services/x-agent/wait-notices', () => ({ afterCalleeEvent: mocks.afterCalleeEvent, afterCalleeSettled: mocks.afterCalleeSettled }))
vi.mock('@shared/lib/notifications/notification-manager', () => ({ notificationManager: {} }))
vi.mock('@shared/lib/analytics/server-analytics', () => ({ trackServerEvent: vi.fn() }))

import { localHostPort } from './local-host-port'

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  vi.clearAllMocks()
})

describe('the local host port: an actor\'s feed events', () => {
  it('hands the event to the feed before send returns', () => {
    const event = { type: 'session_active', agentSlug: 'a', sessionId: 's', isActive: true }

    localHostPort.send('global', event)

    expect(mocks.publish).toHaveBeenCalledWith(event)
  })

  it('runs the after-run widget sweep itself when a session settles', async () => {
    localHostPort.send('global', { type: 'session_idle', agentSlug: 'a', sessionId: 's', isActive: false })

    await vi.waitFor(() => expect(mocks.afterSessionSettled).toHaveBeenCalledWith('a'))
  })

  it('hands a session\'s settle, with its turn outcome, to the sessions waiting on it', async () => {
    const settle = { agentSlug: 'b', sessionId: 's9', outcome: { id: 't', status: 'failed' as const, responseText: '', error: 'boom' } }
    localHostPort.send('sessionSettled', settle)

    await vi.waitFor(() => expect(mocks.afterCalleeSettled).toHaveBeenCalledWith(settle))
  })

  it('has the sessions waiting on a session look at it when it goes idle, starts a turn, waits on a person, or has a held call decided', async () => {
    for (const [index, type] of ['session_idle', 'session_active', 'session_awaiting_input', 'session_input_provided'].entries()) {
      localHostPort.send('global', { type, agentSlug: 'b', sessionId: 's9' })
      await vi.waitFor(() => expect(mocks.afterCalleeEvent).toHaveBeenCalledTimes(index + 1))
      expect(mocks.afterCalleeEvent).toHaveBeenLastCalledWith({ type, agentSlug: 'b', sessionId: 's9' })
    }
  })

  it('asks the agent to fix its widget script itself when a refresh ends with a script failure, and not after a clean one', async () => {
    const snapshot = { type: 'widget_snapshot_ready', agentSlug: 'a', widgetSlug: 'macros', generatedAt: '2026-09-07T12:00:00Z', validUntil: null, htmlHash: 'def' }
    localHostPort.send('global', { ...snapshot, error: 'Refresh script failed (exit code 1): boom' })

    await vi.waitFor(() => expect(mocks.openWidgetRepairSession).toHaveBeenCalledWith('a', 'macros', 'Refresh script failed (exit code 1): boom'))

    mocks.openWidgetRepairSession.mockClear()
    localHostPort.send('global', { ...snapshot, error: null })
    await settle()
    await settle()
    expect(mocks.openWidgetRepairSession).not.toHaveBeenCalled()
  })

  it('tells the integration manager itself when a session starts a turn', async () => {
    localHostPort.send('global', { type: 'session_active', agentSlug: 'a', sessionId: 's', isActive: true })

    await vi.waitFor(() => expect(mocks.sessionStarted).toHaveBeenCalledWith('a', 's'))
    expect(mocks.afterSessionSettled).not.toHaveBeenCalled()
  })

  it('publishes agent-wide requests as feed hints only', async () => {
    const event = { type: 'user_request_created', agentSlug: 'a', request: { id: 'r', kind: 'proxy_review', scope: { agentSlug: 'a' } } }

    localHostPort.send('global', event)

    await settle()
    expect(mocks.publish).toHaveBeenCalledWith(event)
    expect(mocks.afterSessionSettled).not.toHaveBeenCalled()
  })

  it('does no host work for an event that is only a hint', async () => {
    for (const type of ['user_request_resolved', 'session_updated']) {
      localHostPort.send('global', { type, agentSlug: 'a', sessionId: 's' })
    }
    await settle()
    await settle()

    expect(mocks.publish).toHaveBeenCalledTimes(2)
    expect(mocks.afterSessionSettled).not.toHaveBeenCalled()
    expect(mocks.sessionStarted).not.toHaveBeenCalled()
  })
})

describe('the local host port: computer use under the mock E2E runtime', () => {
  beforeEach(() => {
    vi.stubEnv('E2E_MOCK', 'true')
  })

  it('places a call by the app its command line names, as the machine would', async () => {
    expect(await localHostPort.call('computerUseTargetApp', { method: 'snapshot', params: { argv: ['--app=Safari'] } })).toBe('Safari')
    expect(await localHostPort.call('computerUseTargetApp', { method: 'snapshot', params: { app: 'Notes' } })).toBe('Notes')
    expect(await localHostPort.call('computerUseTargetApp', { method: 'clipboard-get', params: { argv: [] } })).toBe('Clipboard')
    expect(await localHostPort.call('computerUseTargetApp', { method: 'click', params: { argv: ['--', '@s1:e1'] } })).toBeUndefined()
  })

  it('reports the app a mock run acted in: the one it was approved for, else the one it names', async () => {
    const caller = { sessionId: 's', agentSlug: 'a' }
    expect(await localHostPort.call('computerUse', { method: 'snapshot', params: { argv: ['--app=Safari'] }, caller }))
      .toEqual({ output: '[mock] snapshot executed successfully', app: 'Safari' })
    expect(await localHostPort.call('computerUse', { method: 'click', params: { argv: ['--', '@s1:e1'] }, caller, app: 'Notes' }))
      .toEqual({ output: '[mock] click executed successfully', app: 'Notes' })
  })
})
