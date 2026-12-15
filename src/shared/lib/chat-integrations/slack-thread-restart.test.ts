import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SlackConnector, type SlackConfig } from './slack-connector'
import { AgentIntegrationRegistry } from '../agent-integrations/registry'
import type { AgentIntegration } from '../agent-integrations/agent-integration'
import type { AgentIntegrationRecord } from '../agent-integrations/types'
import { chatProviders } from './providers'
import * as threadState from './slack-thread-state'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { incomingMessageSchema } from './message-schema'
import { deliverMarkdown } from './chat-delivery'
import type { SlackThreadEntry } from './slack-thread-state-schema'

type SlackMessage = { text: string; ts: string; thread_ts?: string; channel?: string; channel_type?: string; attachments?: unknown[] }
type MessageListener = (event: { message: Record<string, unknown>; say: unknown }) => Promise<void>

const slack = vi.hoisted(() => ({
  listeners: [] as MessageListener[],
  onStart: undefined as (() => Promise<void>) | undefined,
  replies: vi.fn(async () => ({ ok: true, messages: [] as unknown[] })),
  postMessage: vi.fn(async (_message: unknown) => ({ ok: true, ts: '2000.001' })),
  info: vi.fn<() => Promise<{ channel: { name: string; is_channel?: boolean; is_group?: boolean; is_mpim?: boolean } }>>(async () => ({ channel: { name: 'test', is_channel: true } })),
}))

vi.mock('@slack/bolt', async () => {
  const { EventEmitter } = await import('node:events')
  return {
    SocketModeReceiver: class {
      client = new EventEmitter()
    },
    App: class {
      client = {
        auth: { test: async () => ({ ok: true, user_id: 'U_BOT' }) },
        users: { info: async () => ({ user: { real_name: 'Tester' } }) },
        conversations: { info: slack.info, replies: slack.replies },
        chat: { postMessage: slack.postMessage, update: vi.fn(async () => ({ ok: true })) },
      }
      event() {}
      action() {}
      message(listener: MessageListener) { slack.listeners.push(listener) }
      async init() {}
      async start() { await slack.onStart?.() }
      async stop() {}
    },
  }
})

vi.mock('@shared/lib/error-reporting', () => ({ captureException: vi.fn() }))

// Settings and host records are in the app database: a fresh test database per test.
let handle: TestDatabase
let testDb: TestDatabase['db']
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))

// Copy on load/save: a fresh connector cannot inherit the old one's Set by
// reference. The SQLite store has separate tests that close/reopen the DB.
function memoryStore() {
  let saved: SlackThreadEntry[] = []
  return {
    load: vi.fn(async (_botUserId: string) => [...saved]),
    save: vi.fn(async (_botUserId: string, threads: readonly SlackThreadEntry[]) => { saved = [...threads] }),
  }
}

const connectors: AgentIntegration[] = []
async function connect(config: Partial<SlackConfig>, store: ReturnType<typeof memoryStore>) {
  return observe(new SlackConnector({
    botToken: 'xoxb-test', appToken: 'xapp-test', onlyMentioned: true, ...config,
  }, undefined, store))
}

async function observe<T extends AgentIntegration>(connector: T) {
  connectors.push(connector)
  const received = vi.fn()
  connector.onEvent(event => { if (event.type === 'input') received(event.payload) })
  await connector.connect()
  const listener = slack.listeners.at(-1)!
  return {
    connector,
    received,
    async receive(message: SlackMessage) {
      await listener({ message: { channel: 'C123', channel_type: 'channel', user: 'U_PERSON', ...message }, say: undefined })
    },
  }
}

beforeEach(async () => {
  handle = await createTestDatabase()
  testDb = handle.db
  slack.listeners.length = 0
  slack.onStart = undefined
  vi.clearAllMocks()
})
afterEach(async () => {
  await Promise.all(connectors.splice(0).map(connector => connector.disconnect()))
  await handle.close()
})

describe('Slack thread participation across connector recreation (SUP-861)', () => {
  it('restores installation-scoped state through the application provider registry', async () => {
    const stores = { first: memoryStore(), other: memoryStore() }
    const factory = vi.spyOn(threadState, 'createSlackThreadStateStore').mockImplementation(id => stores[id as keyof typeof stores])
    const registry = new AgentIntegrationRegistry(chatProviders)
    const record: AgentIntegrationRecord = {
      id: 'first', agentSlug: 'test-agent', provider: 'slack', name: null, status: 'active',
      config: JSON.stringify({ botToken: 'xoxb-test', appToken: 'xapp-test', onlyMentioned: true, answerInThread: true }),
      errorMessage: null, createdByUserId: null, model: null, llmProviderId: null, effort: null, speed: null,
      createdAt: new Date(), version: 0, updatedAt: new Date(),
    }
    try {
      const first = await observe(await registry.create(record))
      await first.receive({ text: '<@U_BOT> start a thread', ts: '1000.001' })
      await first.connector.disconnect()

      const restored = await observe(await registry.create(record))
      await restored.receive({ text: 'after registry recreation', ts: '1000.002', thread_ts: '1000.001' })
      expect(restored.received).toHaveBeenCalledWith(expect.objectContaining({ text: 'after registry recreation' }))

      const other = await observe(await registry.create({ ...record, id: 'other' }))
      await other.receive({ text: 'different installation', ts: '1000.003', thread_ts: '1000.001' })
      expect(other.received).not.toHaveBeenCalled()
    } finally {
      factory.mockRestore()
    }
  })

  it('restores participation before Socket Mode delivers its first event', async () => {
    const store = memoryStore()
    await store.save('U_BOT', ['C123|1000.001'])
    slack.onStart = async () => slack.listeners.at(-1)!({ message: {
      channel: 'C123', channel_type: 'channel', user: 'U_PERSON',
      text: 'first event during startup', ts: '1000.002', thread_ts: '1000.001',
    }, say: undefined })
    const first = await connect({ answerInThread: true }, store)
    expect(first.received).toHaveBeenCalledWith(expect.objectContaining({ text: 'first event during startup' }))
  })

  it.each([
    { answerInThread: true, newSessionPerThread: true, expectedChatId: 'C123|1000.001' },
    { answerInThread: true, newSessionPerThread: false, expectedChatId: 'C123' },
    { answerInThread: false, newSessionPerThread: false, expectedChatId: 'C123|1000.001' },
  ])('continues a joined thread after restart: %j', async ({ expectedChatId, ...config }) => {
    const store = memoryStore()
    const first = await connect(config, store)
    await first.receive({ text: '<@U_BOT> remember CEDAR', ts: '1000.002', thread_ts: '1000.001' })
    expect(first.received).toHaveBeenCalledOnce()
    await first.connector.disconnect()

    const restarted = await connect(config, store)
    slack.replies.mockClear()
    await restarted.receive({ text: 'what is the code?', ts: '1000.003', thread_ts: '1000.001' })
    expect(restarted.received).toHaveBeenCalledWith(expect.objectContaining({
      chatId: expectedChatId, text: 'what is the code?',
    }))
    expect(slack.replies).not.toHaveBeenCalled() // retained session already has history
    await restarted.connector.sendMessage(expectedChatId, { text: 'CEDAR' })
    expect(slack.postMessage).toHaveBeenCalledWith(expect.objectContaining({ channel: 'C123', thread_ts: '1000.001' }))

    restarted.received.mockClear()
    await restarted.receive({ text: 'unjoined thread', ts: '3000.002', thread_ts: '3000.001' })
    await restarted.receive({ text: 'different channel', ts: '1000.004', thread_ts: '1000.001', channel: 'C456' })
    await restarted.receive({ text: 'channel chatter', ts: '4000.001' })
    expect(restarted.received).not.toHaveBeenCalled()

    const otherIntegration = await connect(config, memoryStore())
    await otherIntegration.receive({ text: 'same thread, different integration', ts: '1000.005', thread_ts: '1000.001' })
    expect(otherIntegration.received).not.toHaveBeenCalled()
  })

  it.each([
    { answerInThread: true, newSessionPerThread: true, expectedChatId: 'C123|2000.001' },
    { answerInThread: true, newSessionPerThread: false, expectedChatId: 'C123' },
    { answerInThread: false, newSessionPerThread: false, expectedChatId: 'C123|2000.001' },
  ])('maps a reply to a proactive post to the receipt session: %j', async ({ expectedChatId, ...config }) => {
    const store = memoryStore()
    const first = await connect(config, store)
    const messageId = await first.connector.sendMessage('C123', { text: 'Hello from Gamut' })
    const sessionKey = await first.connector.outboundSessionDestination({ externalId: 'C123', integration: {} as AgentIntegrationRecord }, messageId)
    expect(sessionKey).toBe(expectedChatId)
    await first.connector.disconnect()

    const restarted = await connect(config, store)
    await restarted.receive({ text: 'Thanks!', ts: '2000.002', thread_ts: messageId })
    expect(restarted.received).toHaveBeenCalledWith(expect.objectContaining({ chatId: sessionKey, text: 'Thanks!' }))
  })

  it.each([
    { channelType: 'group', isMpim: false, expectedChatId: 'G123|2000.001' },
    { channelType: 'mpim', isMpim: true, expectedChatId: 'G123' },
  ])('matches the inbound route for a proactive post in a Slack $channelType', async ({ channelType, isMpim, expectedChatId }) => {
    slack.info.mockResolvedValueOnce({ channel: { name: 'test', is_group: true, is_mpim: isMpim } })
    const store = memoryStore()
    const { connector, receive, received } = await connect({ answerInThread: true, newSessionPerThread: true }, store)
    const messageId = await connector.sendMessage('G123', { text: 'Hello from Gamut' })
    const sessionKey = await connector.outboundSessionDestination({ externalId: 'G123', integration: {} as AgentIntegrationRecord }, messageId)
    expect(sessionKey).toBe(expectedChatId)
    expect(await store.load('U_BOT')).toEqual([`G123|${messageId}`])
    await receive({ text: 'Thanks!', ts: '2000.002', thread_ts: messageId, channel: 'G123', channel_type: channelType })
    expect(received).toHaveBeenCalledWith(expect.objectContaining({ chatId: sessionKey, text: 'Thanks!' }))
  })

  it.each(['group', 'mpim'])('retains the receipt thread after a failed lookup and a %s reply after restart', async channelType => {
    const store = memoryStore()
    const config = { answerInThread: true, newSessionPerThread: true }
    const first = await connect(config, store)
    slack.info.mockRejectedValueOnce(new Error('missing_scope'))
    const messageId = await first.connector.sendMessage('G123', { text: 'Hello from Gamut' })
    const sessionKey = await first.connector.outboundSessionDestination({ externalId: 'G123', integration: {} as AgentIntegrationRecord }, messageId)
    expect(sessionKey).toBe('G123|2000.001')
    await first.connector.disconnect()

    const restarted = await connect(config, store)
    await restarted.receive({ text: 'Thanks!', ts: '2000.002', thread_ts: messageId, channel: 'G123', channel_type: channelType })
    expect(restarted.received).toHaveBeenCalledWith(expect.objectContaining({ chatId: sessionKey, text: 'Thanks!' }))
    await restarted.connector.sendMessage(sessionKey, { text: 'You are welcome' })
    expect(slack.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ channel: 'G123', thread_ts: messageId }))
  })

  it('keeps the receipt in the thread and routes a top-level mention to the channel when answerInThread is off', async () => {
    const { connector, receive, received } = await connect({ answerInThread: false, newSessionPerThread: false }, memoryStore())
    const messageId = await connector.sendMessage('C123', { text: 'Hello from Gamut' })
    const sessionKey = await connector.outboundSessionDestination({ externalId: 'C123', integration: {} as AgentIntegrationRecord }, messageId)
    await receive({ text: 'Thread reply', ts: '2000.002', thread_ts: messageId })
    await receive({ text: '<@U_BOT> Channel question', ts: '2000.003' })
    expect(received.mock.calls.map(([message]) => message.chatId)).toEqual([sessionKey, 'C123'])
    expect(sessionKey).toBe(`C123|${messageId}`)
  })

  it('accepts the first reply while a fresh conversation lookup is still pending', async () => {
    const { connector, receive, received } = await connect({ answerInThread: true, newSessionPerThread: true }, memoryStore())
    const messageId = await connector.sendMessage('G123', { text: 'Hello from Gamut' })
    slack.info.mockImplementationOnce(() => new Promise(() => {}))
    vi.useFakeTimers()
    try {
      const route = connector.outboundSessionDestination({ externalId: 'G123', integration: {} as AgentIntegrationRecord }, messageId)
      await vi.advanceTimersByTimeAsync(0)
      expect(slack.info).toHaveBeenCalledOnce()
      const reply = receive({ text: 'Thanks!', ts: '2000.002', thread_ts: messageId, channel: 'G123', channel_type: 'mpim' })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(await route).toBe('G123')
      await reply
      expect(received).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'G123', text: 'Thanks!' }))
    } finally {
      vi.useRealTimers()
    }
  })

  it('retains the receipt route across a disconnect during lookup without overwriting new participation', async () => {
    const store = memoryStore()
    const { connector } = await connect({ answerInThread: true, newSessionPerThread: true }, store)
    let finishLookup!: (result: Awaited<ReturnType<typeof slack.info>>) => void
    slack.info.mockImplementationOnce(() => new Promise(resolve => { finishLookup = resolve }))
    const messageId = await connector.sendMessage('G123', { text: 'Hello from Gamut' })
    const route = connector.outboundSessionDestination({ externalId: 'G123', integration: {} as AgentIntegrationRecord }, messageId)
    await vi.waitFor(() => expect(finishLookup).toBeTypeOf('function'))
    const provisional = [{ threadKey: `G123|${messageId}`, receiptThread: true }] as const
    expect(await store.load('U_BOT')).toEqual(provisional)
    await connector.disconnect()
    await store.save('U_BOT', [...provisional, 'G123|2000.000'])
    finishLookup({ channel: { name: 'test', is_group: true } })
    expect(await route).toBe(`G123|${messageId}`)
    expect(await store.load('U_BOT')).toEqual([...provisional, 'G123|2000.000'])
    const restarted = await connect({ answerInThread: true, newSessionPerThread: true }, store)
    await restarted.receive({ text: 'Thanks!', ts: '2000.002', thread_ts: messageId, channel: 'G123', channel_type: 'mpim' })
    expect(restarted.received).toHaveBeenCalledWith(expect.objectContaining({ chatId: `G123|${messageId}`, text: 'Thanks!' }))
  })

  it.each([false, true])('anchors a split proactive post at its first fragment (converted: %s)', async converted => {
    const text = 'A long message. '.repeat(converted ? 250 : 850)
    if (converted) slack.postMessage.mockRejectedValueOnce({ code: 'slack_webapi_platform_error', data: { error: 'invalid_blocks' } })
    slack.postMessage.mockResolvedValueOnce({ ok: true, ts: '1000.001' }).mockResolvedValueOnce({ ok: true, ts: '1000.002' })
    const { connector, receive, received } = await connect({ answerInThread: true, newSessionPerThread: true }, memoryStore())
    const { messageId } = await deliverMarkdown(connector, 'agent', 'C123', text, { proactive: true })
    expect(messageId).toBe('1000.001')
    expect(slack.postMessage).toHaveBeenCalledTimes(converted ? 3 : 2)
    const sessionKey = await connector.outboundSessionDestination({ externalId: 'C123', integration: {} as AgentIntegrationRecord }, messageId)
    await receive({ text: 'Thanks!', ts: '1000.003', thread_ts: '1000.001' })
    expect(received).toHaveBeenCalledWith(expect.objectContaining({ chatId: sessionKey, text: 'Thanks!' }))
  })

  it('persists a newly started thread before shutdown, including shared-session mode', async () => {
    const store = memoryStore()
    const config = { answerInThread: true, newSessionPerThread: false }
    const first = await connect(config, store)
    await first.receive({ text: '<@U_BOT> start thread A', ts: '1000.001' })
    await first.receive({ text: '<@U_BOT> start thread B', ts: '2000.001' })

    // No disconnect/flush: model a process exit and a brand-new connector.
    const restarted = await connect(config, store)
    await restarted.receive({ text: 'continue A', ts: '1000.002', thread_ts: '1000.001' })
    await restarted.receive({ text: 'continue B', ts: '2000.002', thread_ts: '2000.001' })
    expect(restarted.received).toHaveBeenCalledTimes(2)
  })

  it('restores participation when the same connector disconnects and connects again', async () => {
    const first = await connect({ answerInThread: true }, memoryStore())
    await first.receive({ text: '<@U_BOT> start a thread', ts: '1000.001' })
    await first.connector.disconnect()
    await first.connector.connect()
    first.received.mockClear()
    await slack.listeners.at(-1)!({ message: {
      channel: 'C123', channel_type: 'group', user: 'U_PERSON',
      text: 'follow-up after reconnect', ts: '1000.002', thread_ts: '1000.001',
    }, say: undefined })
    expect(first.received).toHaveBeenCalledOnce()
  })

  it('ignores late events from a disconnected connector without overwriting saved participation', async () => {
    const store = memoryStore()
    const first = await connect({ answerInThread: true }, store)
    await first.receive({ text: '<@U_BOT> start a thread', ts: '1000.001' })
    await first.connector.disconnect()
    store.save.mockClear()
    first.received.mockClear()
    await first.receive({ text: '<@U_BOT> late event', ts: '2000.001' })
    expect(first.received).not.toHaveBeenCalled()
    expect(store.save).not.toHaveBeenCalled()
    expect((await store.load('U_BOT'))).toEqual(['C123|1000.001'])
  })

  it('keeps delivering if a state write fails, and retries persistence on the next message', async () => {
    const store = memoryStore()
    const first = await connect({ answerInThread: true }, store)
    store.save.mockImplementationOnce(() => { throw new Error('disk full') })
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await first.receive({ text: '<@U_BOT> start a thread', ts: '1000.001' })
      await first.receive({ text: 'follow-up', ts: '1000.002', thread_ts: '1000.001' })
      expect(first.received).toHaveBeenCalledTimes(2)
      expect((await store.load('U_BOT'))).toEqual(['C123|1000.001'])
    } finally {
      errorLog.mockRestore()
    }
  })
})

describe('Slack inbound message and tool groups', () => {
  it('closes the open tool group before any await, so a tool sent meanwhile starts a new group below the message', async () => {
    let releaseSave = () => {}
    const store = { load: vi.fn(async () => []), save: vi.fn(() => new Promise<void>(resolve => { releaseSave = resolve })) }
    const slackChat = await connect({ answerInThread: true, onlyMentioned: false }, store)
    const tool = (id: string) => ({ toolUseId: id, toolName: 'Bash', summary: '' })

    await slackChat.connector.showToolStart('C123', tool('t1'))
    const inbound = slackChat.receive({ text: 'and one more thing', ts: '1000.002' })
    await slackChat.connector.showToolStart('C123', tool('t2'))
    releaseSave()
    await inbound

    const groupPosts = slack.postMessage.mock.calls.filter(([message]) => (message as { blocks?: unknown }).blocks)
    expect(groupPosts).toHaveLength(2)
  })
})

// Trimmed from a real forward: the forwarded text and files ride in an attachment, not in text/files.
const forwarded = {
  text: '<@U_BOT> can you publish this?',
  ts: '1000.002',
  attachments: [{
    is_share: true,
    author_name: 'Ada Author',
    from_url: 'https://example.slack.com/archives/D0SOURCE01/p1000001',
    text: 'Yes, right here, cc <@U0PERSON02>',
    files: [{ name: 'draft.md', mimetype: 'text/plain', url_private_download: 'https://files.slack.com/files-pri/T0-F01/download/draft.md' }],
  }],
}
const SHARED_QUOTE = '[Shared message from Ada Author: https://example.slack.com/archives/D0SOURCE01/p1000001]\n> Yes, right here, cc @Tester'

describe('Slack forwarded messages', () => {
  it('gives the agent the forwarded text and files', async () => {
    const slackChat = await connect({}, memoryStore())
    await slackChat.receive({ ...forwarded, channel: 'D0DIRECT01', channel_type: 'im' })

    const payload = incomingMessageSchema.parse(slackChat.received.mock.calls[0][0])
    expect(payload.text).toBe(`<@U_BOT> can you publish this?\n\n${SHARED_QUOTE}`)
    expect(payload.files).toEqual([{ name: 'draft.md', url: 'https://files.slack.com/files-pri/T0-F01/download/draft.md', mimeType: 'text/plain' }])
  })

  it('does not wake on a mention that is only inside the forwarded text', async () => {
    const slackChat = await connect({}, memoryStore())
    await slackChat.receive({ ...forwarded, text: 'fyi', attachments: [{ ...forwarded.attachments[0], text: '<@U_BOT> please look' }] })

    expect(slackChat.received).not.toHaveBeenCalled()
  })

  it('includes a forward in the thread history it backfills', async () => {
    const slackChat = await connect({}, memoryStore())
    slack.replies.mockResolvedValueOnce({ ok: true, messages: [
      { ...forwarded, user: 'U0PERSON01', ts: '1000.001' },
      { user: 'U0PERSON01', ts: '1000.003', text: '<@U_BOT> what did they send?' },
    ] })
    await slackChat.receive({ text: '<@U_BOT> what did they send?', ts: '1000.003', thread_ts: '1000.001' })

    expect(slackChat.received.mock.calls[0][0].text).toContain(`Tester: <@U_BOT> can you publish this?\n\n${SHARED_QUOTE}`)
  })
})
