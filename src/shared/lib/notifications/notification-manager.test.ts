import { describe, it, expect, beforeEach, vi } from 'vitest'

// vi.mock is hoisted above all top-level locals, so any mock factory that
// references a `vi.fn()` must define it inside `vi.hoisted` to be available.
vi.mock('@shared/lib/agent-actor/agent-catalog', async () =>
  (await import('@shared/lib/agent-actor/testing/agent-fixture')).catalogFixture('agent-x', 'caller-agent'))

const mocks = vi.hoisted(() => ({
  createNotification: vi.fn(async (_params: Record<string, unknown>) => 'notif-id'),
  deleteMessageNotifications: vi.fn(async (_messageUuid: string): Promise<Array<{ recipientUserId: string; agentSlug: string; sessionId: string }>> => []),
  getAgentAccessUserIds: vi.fn(async (_agentSlug: string) => ['user-a']),
  getSessionMetadata: vi.fn(),
  findLastSessionEntry: vi.fn(async () => null),
  getConfiguredLlmClient: vi.fn(() => ({ messages: {} })),
  createSummarizerText: vi.fn(),
  getAgentRecord: vi.fn(async () => ({ name: 'Demo Agent' })),
  getUserSettings: vi.fn((_userId: string) => ({
    notifications: {
      enabled: true,
      sessionComplete: true,
      sessionWaiting: true,
    },
  })),
  publishGlobal: vi.fn(),
  promoteAutomated: vi.fn(async (_agentSlug: string, _sessionId: string) => null),
  isAuthMode: vi.fn(() => false),
  captureException: vi.fn(),
  getAgentOwnerUserId: vi.fn((_agentSlug: string): string | null => null),
  getSessionNotificationRecipientIds: vi.fn(async (_agentSlug: string, _sessionId: string): Promise<string[]> => []),
  apnsSignal: vi.fn(async (_signal: unknown) => {}),
}))

const notifyInvitedUser = vi.hoisted(() => vi.fn(async () => 'not-invited'))
vi.mock('@shared/lib/team-directory/invited-users', () => ({ notifyInvitedUser }))
vi.mock('@shared/lib/services/notification-service', () => ({
  createNotification: mocks.createNotification,
  deleteMessageNotifications: mocks.deleteMessageNotifications,
  getAgentAccessUserIds: mocks.getAgentAccessUserIds,
  getSessionNotificationRecipientIds: mocks.getSessionNotificationRecipientIds,
}))
vi.mock('@shared/lib/services/session-service', () => ({
  getSessionMetadata: mocks.getSessionMetadata,
  findLastSessionEntry: mocks.findLastSessionEntry,
}))
// The client and the summarizer model come from one helper setup.
vi.mock('@shared/lib/llm-provider/helpers', () => ({
  getConfiguredLlmClientAndModel: async () => ({ client: mocks.getConfiguredLlmClient(), model: 'resolved-summarizer' }),
  createSummarizerText: mocks.createSummarizerText,
}))
vi.mock('@shared/lib/services/agent-service', () => ({
  getAgentRecord: mocks.getAgentRecord,
}))
// The batched read answers from the same per-user mock, so a test sets one.
const getUserSettingsForUsers = vi.hoisted(() =>
  vi.fn(async (userIds: readonly string[]) =>
    new Map(userIds.map((userId) => [userId, mocks.getUserSettings(userId)])))
)
vi.mock('@shared/lib/services/user-settings-service', () => ({
  getUserSettings: mocks.getUserSettings,
  getUserSettingsForUsers,
}))
vi.mock('@shared/lib/auth/mode', () => ({
  isAuthMode: mocks.isAuthMode,
}))
vi.mock('@shared/lib/error-reporting', () => ({
  captureException: mocks.captureException,
}))
vi.mock('@shared/lib/services/agent-owner', () => ({
  getAgentOwnerUserId: mocks.getAgentOwnerUserId,
}))
vi.mock('@shared/lib/notifications/global-feed', () => ({
  globalFeed: { publish: mocks.publishGlobal, subscribe: () => () => {} },
}))

vi.mock('@shared/lib/agent-actor/live/live-sessions', async () => ({
  LiveSessions: (await import('@shared/lib/agent-actor/testing/live-sessions-double')).liveSessionsDouble({
    promoteAutomated: (agentSlug, sessionId) => mocks.promoteAutomated(agentSlug, sessionId),
  }),
}))
// The web-push channel reads real push-subscription rows on deliver; stub it
// so these tests never open a database. The client-broadcast channel stays
// real — the global-feed publish assertions below are its contract.
vi.mock('./channels/web-push-channel', () => ({
  WebPushChannel: class {
    id = 'web_push'
    async deliver() {}
  },
}))
// The APNs channel stands in for every channel with a silent form.
vi.mock('./channels/apns-relay-channel', () => ({
  ApnsRelayChannel: class {
    id = 'apns_relay'
    async deliver() {}
    signal = mocks.apnsSignal
  },
}))

const mockCreateNotification = mocks.createNotification
const mockGetSessionMetadata = mocks.getSessionMetadata
const mockPublishGlobal = mocks.publishGlobal
const mockPromoteAutomated = mocks.promoteAutomated

import { notificationManager } from './notification-manager'
import { getRequestUserId } from '@shared/lib/platform-attribution/request-context'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.isAuthMode.mockReturnValue(false)
  mocks.getAgentOwnerUserId.mockReturnValue(null)
  mocks.getAgentAccessUserIds.mockResolvedValue(['user-a'])
  mocks.getSessionNotificationRecipientIds.mockResolvedValue([])
  mocks.getUserSettings.mockReturnValue({
    notifications: {
      enabled: true,
      sessionComplete: true,
      sessionWaiting: true,
    },
  })
  mockGetSessionMetadata.mockResolvedValue(null)
  mocks.createSummarizerText.mockResolvedValue('A concise completion summary.')
})

describe('triggerSessionComplete — automated-session gating', () => {
  it('uses the final visible response as the canonical body on every channel', async () => {
    await notificationManager.triggerSessionComplete('sess-1', 'agent-x', {
      responseText: '**Done.** The report is ready.',
    })

    expect(mockCreateNotification).toHaveBeenCalledWith({
      type: 'session_complete',
      sessionId: 'sess-1',
      agentSlug: 'agent-x',
      title: 'Demo Agent finished',
      body: 'Done. The report is ready.',
    })
    expect(mockPublishGlobal).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'os_notification',
        title: 'Demo Agent finished',
        body: 'Done. The report is ready.',
      }),
    )
  })

  it('keeps the generic body when the final assistant item has no text', async () => {
    await notificationManager.triggerSessionComplete('sess-1', 'agent-x', {
      responseText: '',
    })

    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Demo Agent finished',
        body: 'Demo Agent has finished running',
      }),
    )
  })

  it('does not call the summarizer when completion notifications are disabled', async () => {
    mocks.getUserSettings.mockReturnValueOnce({
      notifications: {
        enabled: true,
        sessionComplete: false,
        sessionWaiting: true,
      },
    })

    await notificationManager.triggerSessionComplete('sess-1', 'agent-x', {
      responseText: 'x'.repeat(241),
    })

    expect(mocks.createSummarizerText).not.toHaveBeenCalled()
    expect(mockCreateNotification).not.toHaveBeenCalled()
  })

  it('does not call the summarizer in auth mode when every recipient disabled completion notifications', async () => {
    mocks.isAuthMode.mockReturnValue(true)
    mocks.getAgentAccessUserIds.mockResolvedValue(['user-a', 'user-b'])
    mocks.getUserSettings.mockImplementation(() => ({
      notifications: {
        enabled: true,
        sessionComplete: false,
        sessionWaiting: true,
      },
    }))

    await notificationManager.triggerSessionComplete('sess-1', 'agent-x', {
      responseText: 'x'.repeat(241),
    })

    expect(mocks.createSummarizerText).not.toHaveBeenCalled()
    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'session_complete',
        body: 'Demo Agent has finished running',
      }),
    )
  })

  it('summarizes in auth mode when at least one recipient enabled completion notifications', async () => {
    mocks.isAuthMode.mockReturnValue(true)
    mocks.getAgentAccessUserIds.mockResolvedValue(['user-off', 'user-on'])
    mocks.getUserSettings.mockImplementation((userId: string) => ({
      notifications: {
        enabled: true,
        sessionComplete: userId === 'user-on',
        sessionWaiting: true,
      },
    }))

    await notificationManager.triggerSessionComplete('sess-1', 'agent-x', {
      responseText: 'x'.repeat(241),
    })

    expect(mocks.createSummarizerText).toHaveBeenCalledTimes(1)
    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({ body: 'A concise completion summary.' }),
    )
  })

  it('reads every recipient’s preferences in one call, however many there are', async () => {
    mocks.isAuthMode.mockReturnValue(true)
    const members = Array.from({ length: 20 }, (_, i) => `user-${i}`)
    mocks.getAgentAccessUserIds.mockResolvedValue(members)
    mocks.getUserSettings.mockImplementation((userId: string) => ({
      notifications: {
        enabled: true,
        sessionComplete: userId === 'user-19',
        sessionWaiting: true,
      },
    }))

    await notificationManager.triggerSessionComplete('sess-1', 'agent-x', {
      responseText: 'x'.repeat(241),
    })

    expect(getUserSettingsForUsers).toHaveBeenCalledTimes(1)
    expect(getUserSettingsForUsers).toHaveBeenCalledWith(members)
    expect(mocks.createSummarizerText).toHaveBeenCalledTimes(1)
  })

  it('runs the summarizer under the agent owner request scope', async () => {
    mocks.getAgentOwnerUserId.mockReturnValue('owner-user')
    let scopeAtClientBuild: string | undefined
    let scopeAtSummarize: string | undefined
    mocks.getConfiguredLlmClient.mockImplementationOnce(() => {
      scopeAtClientBuild = getRequestUserId()
      return { messages: {} }
    })
    mocks.createSummarizerText.mockImplementationOnce(async () => {
      await Promise.resolve()
      scopeAtSummarize = getRequestUserId()
      return 'A concise completion summary.'
    })

    await notificationManager.triggerSessionComplete('sess-1', 'agent-x', {
      responseText: 'x'.repeat(241),
    })

    expect(mocks.getAgentOwnerUserId).toHaveBeenCalledWith('agent-x')
    expect(scopeAtClientBuild).toBe('owner-user')
    expect(scopeAtSummarize).toBe('owner-user')
    expect(getRequestUserId()).toBeUndefined()
  })

  it('runs the summarizer unscoped when the agent has no owner', async () => {
    let scopeAtSummarize: string | undefined = 'unset'
    mocks.createSummarizerText.mockImplementationOnce(async () => {
      scopeAtSummarize = getRequestUserId()
      return 'A concise completion summary.'
    })

    await notificationManager.triggerSessionComplete('sess-1', 'agent-x', {
      responseText: 'x'.repeat(241),
    })

    expect(mocks.createSummarizerText).toHaveBeenCalledTimes(1)
    expect(scopeAtSummarize).toBeUndefined()
  })

  it('falls back to the plain body when the owner lookup throws', async () => {
    mocks.getAgentOwnerUserId.mockImplementationOnce(() => {
      throw new Error('acl unavailable')
    })

    await notificationManager.triggerSessionComplete('sess-1', 'agent-x', {
      responseText: 'x'.repeat(241),
    })

    expect(mocks.createSummarizerText).not.toHaveBeenCalled()
    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'session_complete',
        body: 'Demo Agent has finished running',
      }),
    )
    expect(mocks.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: { area: 'notifications', op: 'session-complete-body' } }),
    )
  })

  it('preserves per-session notification order when an earlier summary is slow', async () => {
    let resolveFirstSummary: ((value: string) => void) | undefined
    mocks.createSummarizerText.mockImplementationOnce(
      () => new Promise<string>((resolve) => {
        resolveFirstSummary = resolve
      }),
    )

    const first = notificationManager.triggerSessionComplete('sess-1', 'agent-x', {
      responseText: 'x'.repeat(241),
    })
    await vi.waitFor(() => {
      expect(mocks.createSummarizerText).toHaveBeenCalledTimes(1)
    })

    const second = notificationManager.triggerSessionComplete('sess-1', 'agent-x', {
      responseText: 'Second response finished.',
    })
    expect(mockCreateNotification).not.toHaveBeenCalled()

    resolveFirstSummary?.('First response finished.')
    await Promise.all([first, second])

    const created = mockCreateNotification.mock.calls as unknown as Array<[
      { body: string },
    ]>
    expect(created.map(([notification]) => notification.body)).toEqual([
      'First response finished.',
      'Second response finished.',
    ])
  })

  it('creates a notification for a regular (non-automated) session', async () => {
    mockGetSessionMetadata.mockResolvedValue({
      isScheduledExecution: false,
      isWebhookExecution: false,
      isChatIntegrationSession: false,
    })

    await notificationManager.triggerSessionComplete('sess-1', 'agent-x')

    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'session_complete',
        sessionId: 'sess-1',
        agentSlug: 'agent-x',
      })
    )
    expect(mockPublishGlobal).toHaveBeenCalledTimes(1)
  })

  it('creates a notification when no metadata exists (treat as user session)', async () => {
    mockGetSessionMetadata.mockResolvedValue(null)
    await notificationManager.triggerSessionComplete('sess-1', 'agent-x')
    expect(mockCreateNotification).toHaveBeenCalledTimes(1)
  })

  it('skips creation for a scheduled-execution session', async () => {
    mockGetSessionMetadata.mockResolvedValue({ isScheduledExecution: true })
    await notificationManager.triggerSessionComplete('sess-1', 'agent-x')
    expect(mockCreateNotification).not.toHaveBeenCalled()
    expect(mockPublishGlobal).not.toHaveBeenCalled()
    expect(mocks.createSummarizerText).not.toHaveBeenCalled()
  })

  it('skips creation for a webhook-execution session', async () => {
    mockGetSessionMetadata.mockResolvedValue({ isWebhookExecution: true })
    await notificationManager.triggerSessionComplete('sess-1', 'agent-x')
    expect(mockCreateNotification).not.toHaveBeenCalled()
  })

  it('skips creation for a chat-integration session', async () => {
    mockGetSessionMetadata.mockResolvedValue({ isChatIntegrationSession: true })
    await notificationManager.triggerSessionComplete('sess-1', 'agent-x')
    expect(mockCreateNotification).not.toHaveBeenCalled()
  })

  it('skips creation for an x-agent session', async () => {
    mockGetSessionMetadata.mockResolvedValue({ invokedByAgentSlug: 'caller-agent' })
    await notificationManager.triggerSessionComplete('sess-1', 'agent-x')
    expect(mockCreateNotification).not.toHaveBeenCalled()
  })

  it('creates notification for a promoted scheduled session', async () => {
    mockGetSessionMetadata.mockResolvedValue({
      isScheduledExecution: true,
      scheduledTaskId: 'task-1',
      promotedToInteractive: true,
    })
    await notificationManager.triggerSessionComplete('sess-1', 'agent-x')
    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'session_complete', sessionId: 'sess-1' })
    )
  })

  it('creates notification for a promoted webhook session', async () => {
    mockGetSessionMetadata.mockResolvedValue({
      isWebhookExecution: true,
      webhookTriggerId: 'trigger-1',
      promotedToInteractive: true,
    })
    await notificationManager.triggerSessionComplete('sess-1', 'agent-x')
    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'session_complete', sessionId: 'sess-1' })
    )
  })

  it('creates notification for a promoted chat-integration session', async () => {
    mockGetSessionMetadata.mockResolvedValue({
      isChatIntegrationSession: true,
      chatIntegrationId: 'chat-1',
      promotedToInteractive: true,
    })
    await notificationManager.triggerSessionComplete('sess-1', 'agent-x')
    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'session_complete', sessionId: 'sess-1' })
    )
  })
})

describe('triggerSessionWaitingInput — NOT gated by automated-session flag', () => {
  it('creates a notification for a regular session', async () => {
    mockGetSessionMetadata.mockResolvedValue(null)
    await notificationManager.triggerSessionWaitingInput('sess-1', 'agent-x', { kind: 'secret', payload: {} })
    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'session_waiting',
        sessionId: 'sess-1',
        agentSlug: 'agent-x',
      })
    )
  })

  it('still fires for a scheduled-execution session — automated agents that block on input must surface', async () => {
    mockGetSessionMetadata.mockResolvedValue({ isScheduledExecution: true })
    await notificationManager.triggerSessionWaitingInput('sess-1', 'agent-x', { kind: 'question', payload: {} })
    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'session_waiting' })
    )
  })

  it('still fires for a webhook session', async () => {
    mockGetSessionMetadata.mockResolvedValue({ isWebhookExecution: true })
    await notificationManager.triggerSessionWaitingInput('sess-1', 'agent-x', { kind: 'connected_account', payload: {} })
    expect(mockCreateNotification).toHaveBeenCalledTimes(1)
  })

  it('still fires for a chat-integration session', async () => {
    mockGetSessionMetadata.mockResolvedValue({ isChatIntegrationSession: true })
    await notificationManager.triggerSessionWaitingInput('sess-1', 'agent-x', { kind: 'file', payload: {} })
    expect(mockCreateNotification).toHaveBeenCalledTimes(1)
  })

  it('names the capability under review — a workflow launch is not "launch agents"', async () => {
    mockGetSessionMetadata.mockResolvedValue(null)
    await notificationManager.triggerSessionWaitingInput('sess-1', 'agent-x', { kind: 'capability_review', payload: { capability: 'workflows' } })
    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining('wants to run a workflow') })
    )

    await notificationManager.triggerSessionWaitingInput('sess-1', 'agent-x', { kind: 'capability_review', payload: { capability: 'subagents' } })
    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining('wants to launch a subagent') })
    )
  })
})

describe('session_waiting promotes automated sessions to interactive', () => {
  // Session lists exclude non-promoted automated sessions, so a session_waiting
  // notification on one would raise unread indicators that point at nothing —
  // and could never be cleared. Every session_waiting must promote first.
  it('triggerSessionWaitingInput promotes before creating the notification', async () => {
    await notificationManager.triggerSessionWaitingInput('sess-1', 'agent-x', { kind: 'secret', payload: {} })

    expect(mockPromoteAutomated).toHaveBeenCalledWith('agent-x', 'sess-1')
    expect(mockCreateNotification).toHaveBeenCalledTimes(1)
    expect(mockPromoteAutomated.mock.invocationCallOrder[0]).toBeLessThan(
      mockCreateNotification.mock.invocationCallOrder[0],
    )
  })

  it('triggerSessionApiReviewWaiting promotes too — the proxy-review path was the original gap', async () => {
    await notificationManager.triggerSessionApiReviewWaiting('sess-1', 'agent-x', 'review-1', 'Allow?')

    expect(mockPromoteAutomated).toHaveBeenCalledWith('agent-x', 'sess-1')
    expect(mockCreateNotification).toHaveBeenCalledTimes(1)
  })

  it('triggerSessionComplete does not promote', async () => {
    await notificationManager.triggerSessionComplete('sess-1', 'agent-x')
    expect(mockPromoteAutomated).not.toHaveBeenCalled()
  })

  it('a promotion failure does not block the notification', async () => {
    mockPromoteAutomated.mockRejectedValueOnce(new Error('disk full'))
    await notificationManager.triggerSessionWaitingInput('sess-1', 'agent-x', { kind: 'question', payload: {} })
    expect(mockCreateNotification).toHaveBeenCalledTimes(1)
  })

  it('promotes even when session_waiting notifications are disabled in settings', async () => {
    mocks.getUserSettings.mockReturnValueOnce({
      notifications: {
        enabled: true,
        sessionComplete: true,
        sessionWaiting: false,
      },
    })
    await notificationManager.triggerSessionWaitingInput('sess-1', 'agent-x', { kind: 'secret', payload: {} })
    expect(mockPromoteAutomated).toHaveBeenCalledWith('agent-x', 'sess-1')
    expect(mockCreateNotification).not.toHaveBeenCalled()
  })
})

describe('triggerSessionApiReviewWaiting — broadcast payload contract', () => {
  it('broadcasts actions + actionContext with index-aligned decisions', async () => {
    await notificationManager.triggerSessionApiReviewWaiting(
      'sess-1',
      'agent-x',
      'review-1',
      'Allow GET request to Gmail?',
    )

    expect(mockPublishGlobal).toHaveBeenCalledTimes(1)
    const payload = mockPublishGlobal.mock.calls[0][0]
    expect(payload).toMatchObject({
      type: 'os_notification',
      notificationType: 'session_waiting',
      sessionId: 'sess-1',
      agentSlug: 'agent-x',
      actions: [{ text: 'Approve' }, { text: 'Deny' }],
      actionContext: {
        kind: 'proxy_review',
        reviewId: 'review-1',
        agentSlug: 'agent-x',
        sessionId: 'sess-1',
        decisions: ['allow', 'deny'],
      },
    })
  })

  // Action context must include notificationId so the renderer's dispatcher
  // can mark the DB notification as read when the user clicks Approve/Deny
  // on the OS notification — otherwise the in-app unread badge keeps
  // counting events the user has clearly seen and acted on.
  it('stamps notificationId from createNotification into the actionContext', async () => {
    mockCreateNotification.mockResolvedValueOnce('notif-abc')
    await notificationManager.triggerSessionApiReviewWaiting(
      'sess-1',
      'agent-x',
      'review-1',
      'Allow?',
    )
    const payload = mockPublishGlobal.mock.calls[0][0]
    expect(payload.actionContext.notificationId).toBe('notif-abc')
  })

  it('uses "API Request Review" title for default kind', async () => {
    await notificationManager.triggerSessionApiReviewWaiting(
      'sess-1',
      'agent-x',
      'review-1',
      'Allow?',
    )
    const payload = mockPublishGlobal.mock.calls[0][0]
    expect(payload.title).toContain('API Request Review')
  })

  // S7: x-agent reviews aren't HTTP API requests — calling them
  // "API Request Review" is misleading. The trigger lets review-manager
  // pass `kind: 'agent_action'` for those, swapping the title.
  it('uses "Agent Action Review" title when kind is agent_action', async () => {
    await notificationManager.triggerSessionApiReviewWaiting(
      'sess-1',
      'agent-x',
      'review-1',
      'Allow agent to invoke target?',
      undefined,
      'agent_action',
    )
    const payload = mockPublishGlobal.mock.calls[0][0]
    expect(payload.title).toContain('Agent Action Review')
    expect(payload.title).not.toContain('API Request Review')
  })
})

describe('triggerSessionMention', () => {
  it('writes a row for the person tagged and broadcasts it to them alone', async () => {
    mocks.isAuthMode.mockReturnValue(true)
    await notificationManager.triggerSessionMention({
      sessionId: 'sess-1',
      agentSlug: 'agent-x',
      messageUuid: 'msg-1',
      recipientUserId: 'user-b',
      senderName: 'Dana Lee',
      text: '@Mike Smith look at this',
    })

    expect(mockCreateNotification).toHaveBeenCalledWith({
      type: 'session_mention',
      sessionId: 'sess-1',
      agentSlug: 'agent-x',
      title: 'Dana Lee mentioned you',
      body: '@Mike Smith look at this',
      recipientUserId: 'user-b',
      messageUuid: 'msg-1',
    })
    expect(mockPublishGlobal).toHaveBeenCalledWith(expect.objectContaining({
      notificationType: 'session_mention',
      recipientUserId: 'user-b',
      messageUuid: 'msg-1',
    }))
  })

  it('cuts a long message to a preview', async () => {
    await notificationManager.triggerSessionMention({
      sessionId: 'sess-1',
      agentSlug: 'agent-x',
      messageUuid: 'msg-1',
      recipientUserId: 'user-b',
      senderName: 'Dana Lee',
      text: 'x'.repeat(1000),
    })
    const [{ body }] = mockCreateNotification.mock.calls[0] as unknown as [{ body: string }]
    expect(body).toHaveLength(280)
    expect(body.endsWith('…')).toBe(true)
  })

  it('tells someone not on Gamut yet through their team directory, with the whole message', async () => {
    const { backgroundSettled } = await import('@shared/lib/background')
    await notificationManager.triggerSessionMention({
      sessionId: 'sess-1',
      agentSlug: 'agent-x',
      messageUuid: 'msg-1',
      recipientUserId: 'invited-dana',
      senderName: 'Ada Admin',
      text: '@Dana can you take this one?',
      relayToInvited: true,
    })
    await backgroundSettled()
    expect(notifyInvitedUser).toHaveBeenCalledWith('invited-dana', expect.objectContaining({
      kind: 'mentioned', byName: 'Ada Admin', text: '@Dana can you take this one?',
    }))
  })
})

describe('triggerAgentMentions', () => {
  const tagged = { agentSlug: 'agent-x', sessionId: 'sess-1', messageUuid: 'msg-1', text: '@Mike Smith please decide' }
  beforeEach(() => mocks.getAgentAccessUserIds.mockResolvedValue(['user-b', 'user-c']))

  it("tells each member it tags once, under the agent's name, and nobody outside the app", async () => {
    mocks.isAuthMode.mockReturnValue(true)
    const { backgroundSettled } = await import('@shared/lib/background')
    await notificationManager.triggerAgentMentions({ ...tagged, userIds: ['user-b', 'outsider', 'user-b'] })
    await backgroundSettled()

    expect(mockCreateNotification).toHaveBeenCalledTimes(1)
    expect(mockCreateNotification).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Demo Agent mentioned you', recipientUserId: 'user-b', messageUuid: 'msg-1',
    }))
    expect(notifyInvitedUser).not.toHaveBeenCalled()
  })

  it('tells nobody without sign-in', async () => {
    await notificationManager.triggerAgentMentions({ ...tagged, userIds: ['user-b'] })
    expect(mockCreateNotification).not.toHaveBeenCalled()
  })

  it('shows a hidden run that tagged a member, keeping its own completion muted', async () => {
    mocks.isAuthMode.mockReturnValue(true)
    mockGetSessionMetadata.mockResolvedValue({ isScheduledExecution: true })
    await notificationManager.triggerSessionComplete('sess-1', 'agent-x', { responseText: 'Done.', taggedUserIds: ['user-b'] })

    expect(mockPromoteAutomated).toHaveBeenCalledWith('agent-x', 'sess-1')
    expect(mockCreateNotification).not.toHaveBeenCalled()
  })

  it('leaves a hidden run that tagged only outsiders hidden', async () => {
    mocks.isAuthMode.mockReturnValue(true)
    mockGetSessionMetadata.mockResolvedValue({ isScheduledExecution: true })
    await notificationManager.triggerSessionComplete('sess-1', 'agent-x', { responseText: 'Done.', taggedUserIds: ['outsider'] })
    expect(mockPromoteAutomated).not.toHaveBeenCalled()
  })

  it('still tells everyone a visible run that tagged a member finished', async () => {
    mocks.isAuthMode.mockReturnValue(true)
    await notificationManager.triggerSessionComplete('sess-1', 'agent-x', { responseText: 'Done.', taggedUserIds: ['user-b'] })
    expect(mockPromoteAutomated).not.toHaveBeenCalled()
    expect(mockCreateNotification).toHaveBeenCalledWith(expect.objectContaining({ type: 'session_complete' }))
  })
})

describe('withdrawSessionMentions', () => {
  it('deletes the rows of a message and tells each recipient', async () => {
    mocks.deleteMessageNotifications.mockResolvedValueOnce([
      { recipientUserId: 'user-b', agentSlug: 'agent-x', sessionId: 'sess-1' },
    ])
    await notificationManager.withdrawSessionMentions('msg-1')

    expect(mocks.deleteMessageNotifications).toHaveBeenCalledWith('msg-1')
    expect(mockPublishGlobal).toHaveBeenCalledWith({
      type: 'session_mention_withdrawn',
      recipientUserId: 'user-b',
      agentSlug: 'agent-x',
      sessionId: 'sess-1',
    })
  })

  it('broadcasts nothing for a message that tagged no one', async () => {
    await notificationManager.withdrawSessionMentions('msg-2')
    expect(mockPublishGlobal).not.toHaveBeenCalled()
  })
})

describe('who a session notification is for (auth mode)', () => {
  beforeEach(() => {
    mocks.isAuthMode.mockReturnValue(true)
    mocks.getAgentAccessUserIds.mockResolvedValue(['user-a', 'user-b', 'user-c'])
  })

  it('writes one row for each member who wrote in the session, and tells each of them alone', async () => {
    mocks.getSessionNotificationRecipientIds.mockResolvedValue(['user-a', 'user-b'])
    const { backgroundSettled } = await import('@shared/lib/background')

    await notificationManager.triggerSessionComplete('sess-1', 'agent-x', { responseText: 'Done.' })
    await backgroundSettled()

    expect(mocks.getSessionNotificationRecipientIds).toHaveBeenCalledWith('agent-x', 'sess-1')
    expect(mocks.getAgentAccessUserIds).not.toHaveBeenCalled()
    expect(mockCreateNotification.mock.calls.map(([row]) => (row as { recipientUserId?: string }).recipientUserId)).toEqual(['user-a', 'user-b'])
    const frames = mockPublishGlobal.mock.calls.map(([frame]) => frame as { type: string; recipientUserId?: string })
    expect(frames.filter((frame) => frame.type === 'os_notification').map((frame) => frame.recipientUserId)).toEqual(['user-a', 'user-b'])
    // Everyone else's phone still refreshes, silently.
    expect(mocks.apnsSignal).toHaveBeenCalledWith({ type: 'session_complete', sessionId: 'sess-1', agentSlug: 'agent-x', exceptUserIds: ['user-a', 'user-b'] })
  })

  it('carries on past a participant whose row fails to write, and still tells the caller', async () => {
    mocks.getSessionNotificationRecipientIds.mockResolvedValue(['user-a', 'user-b'])
    mockCreateNotification.mockRejectedValueOnce(new Error('db hiccup'))
    const { backgroundSettled } = await import('@shared/lib/background')

    await expect(notificationManager.triggerSessionWaitingInput('sess-1', 'agent-x', { kind: 'secret', payload: {} })).rejects.toThrow('db hiccup')
    await backgroundSettled()

    expect(mockCreateNotification.mock.calls.map(([row]) => (row as { recipientUserId?: string }).recipientUserId)).toEqual(['user-a', 'user-b'])
    expect(mocks.apnsSignal).toHaveBeenCalledWith(expect.objectContaining({ type: 'session_waiting', exceptUserIds: ['user-a', 'user-b'] }))
  })

  it('addresses a wait to the participants too', async () => {
    mocks.getSessionNotificationRecipientIds.mockResolvedValue(['user-c'])
    await notificationManager.triggerSessionWaitingInput('sess-1', 'agent-x', { kind: 'secret', payload: {} })
    expect(mockCreateNotification).toHaveBeenCalledTimes(1)
    expect(mockCreateNotification).toHaveBeenCalledWith(expect.objectContaining({ type: 'session_waiting', recipientUserId: 'user-c' }))
  })

  it('tells everyone, in one shared row, when no member has written in the session', async () => {
    mocks.getSessionNotificationRecipientIds.mockResolvedValue([])
    await notificationManager.triggerSessionWaitingInput('sess-1', 'agent-x', { kind: 'secret', payload: {} })
    expect(mockCreateNotification).toHaveBeenCalledTimes(1)
    expect(mockCreateNotification.mock.calls[0][0]).not.toHaveProperty('recipientUserId')
    expect(mocks.apnsSignal).not.toHaveBeenCalled()
  })

  it('tells everyone when the participants cannot be read', async () => {
    mocks.getSessionNotificationRecipientIds.mockRejectedValue(new Error('db down'))
    await notificationManager.triggerSessionComplete('sess-1', 'agent-x', { responseText: 'Done.' })
    expect(mockCreateNotification).toHaveBeenCalledTimes(1)
    expect(mockCreateNotification.mock.calls[0][0]).not.toHaveProperty('recipientUserId')
  })

  it('summarizes only when a participant wants completions, not any member', async () => {
    mocks.getSessionNotificationRecipientIds.mockResolvedValue(['user-a'])
    mocks.getUserSettings.mockImplementation((userId: string) => ({
      notifications: { enabled: true, sessionComplete: userId !== 'user-a', sessionWaiting: true },
    }))
    await notificationManager.triggerSessionComplete('sess-1', 'agent-x', { responseText: 'x'.repeat(241) })
    expect(getUserSettingsForUsers).toHaveBeenCalledWith(['user-a'])
    expect(mocks.createSummarizerText).not.toHaveBeenCalled()
  })

  it('keeps chat-integration events for everyone', async () => {
    mocks.getSessionNotificationRecipientIds.mockResolvedValue(['user-a'])
    await notificationManager.triggerChatIntegrationEvent('integration-1', 'agent-x', 'Slack bot', 'connected')
    expect(mocks.getSessionNotificationRecipientIds).not.toHaveBeenCalled()
    expect(mockCreateNotification.mock.calls[0][0]).not.toHaveProperty('recipientUserId')
  })

  it('reads no participants without sign-in', async () => {
    mocks.isAuthMode.mockReturnValue(false)
    await notificationManager.triggerSessionComplete('sess-1', 'agent-x', { responseText: 'Done.' })
    expect(mocks.getSessionNotificationRecipientIds).not.toHaveBeenCalled()
    expect(mockCreateNotification).toHaveBeenCalledTimes(1)
  })
})

describe('signalAutomationRun', () => {
  it.each(['session_scheduled', 'session_webhook'] as const)('%s only reaches channels with a silent form', async (type) => {
    const { backgroundSettled } = await import('@shared/lib/background')
    notificationManager.signalAutomationRun(type, 'sess-1', 'agent-x')
    await backgroundSettled()

    expect(mocks.apnsSignal).toHaveBeenCalledWith({ type, sessionId: 'sess-1', agentSlug: 'agent-x' })
    expect(mockCreateNotification).not.toHaveBeenCalled()
    expect(mockPublishGlobal).not.toHaveBeenCalled()
  })

  it('leaves the phones alone without sign-in when notifications are off', async () => {
    const { backgroundSettled } = await import('@shared/lib/background')
    mocks.getUserSettings.mockReturnValue({ notifications: { enabled: false, sessionComplete: true, sessionWaiting: true } })
    notificationManager.signalAutomationRun('session_webhook', 'sess-1', 'agent-x')
    await backgroundSettled()
    expect(mocks.apnsSignal).not.toHaveBeenCalled()
  })

  it("signals with sign-in, where each device's own settings govern what it shows", async () => {
    const { backgroundSettled } = await import('@shared/lib/background')
    mocks.isAuthMode.mockReturnValue(true)
    mocks.getUserSettings.mockReturnValue({ notifications: { enabled: false, sessionComplete: true, sessionWaiting: true } })
    notificationManager.signalAutomationRun('session_scheduled', 'sess-1', 'agent-x')
    await backgroundSettled()
    expect(mocks.apnsSignal).toHaveBeenCalledTimes(1)
  })
})
