// @libsql-must-pass
import { IMessageConnector } from './imessage-connector'
import { MockChatAgentIntegration } from './mock-connector'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { eq } from 'drizzle-orm'
import { chatIntegrations } from '@shared/lib/db/schema'
import { IMESSAGE_GATEWAY_URL, imessageConfigSchema } from './config-schema'

// ---------------------------------------------------------------------------
// `integrationCreated` is fire-and-forget from two create routes, so its guarantees
// are the ones nothing else can assert: it sends for iMessage only, it returns
// quietly when the integration/connector/agent is missing and never throws.
// The gateway creates the chat when setup sends without a chatId.
// ---------------------------------------------------------------------------

let handle: TestDatabase
let testDb: TestDatabase['db']
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))

vi.mock('@shared/lib/services/agent-integration-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@shared/lib/services/agent-integration-service')>()),
  getAgentIntegration: vi.fn(),
}))

vi.mock('@shared/lib/services/agent-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@shared/lib/services/agent-service')>()),
  getAgentRecord: vi.fn(),
}))

vi.mock('@shared/lib/error-reporting', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@shared/lib/error-reporting')>()),
  captureException: vi.fn(),
}))

import { getAgentIntegration } from '@shared/lib/services/agent-integration-service'
import { getAgentRecord } from '@shared/lib/services/agent-service'
import { agentIntegrationManager } from '../agent-integrations/agent-integration-manager'
import { registerTasks } from '@shared/lib/background-work/testing/register-tasks'

beforeEach(() => registerTasks(agentIntegrationManager))

const INT = 'int-contact-card'
const MINTED_ID = 'k7x9m2ab3c'
const gatewayConfig = imessageConfigSchema.parse({ gatewayUrl: IMESSAGE_GATEWAY_URL, phoneNumber: '+15551234567', token: 'test' })
const originalHostPublicUrl = process.env.HOST_PUBLIC_URL

interface ManagerInternals {
  connections: Map<string, { connector: unknown }>
}
const mgr = agentIntegrationManager as unknown as ManagerInternals

const sendFile = vi.fn<(...args: unknown[]) => Promise<string>>()

async function registerConnector(): Promise<void> {
  const connector = (await getAgentIntegration(INT))?.provider === 'telegram' ? new MockChatAgentIntegration() : new IMessageConnector({ gatewayUrl: 'https://example.com', phoneNumber: '+15551234567', token: 'test' })
  connector.sendFile = sendFile
  mgr.connections.set(INT, { connector })
}

function mockIntegration(provider: string, name?: string | null): void {
  vi.mocked(getAgentIntegration).mockReturnValue({ provider, agentSlug: 'ada', name: name ?? null } as never)
}

function mockAgent(): void {
  vi.mocked(getAgentRecord).mockResolvedValue({ name: 'Ada', description: 'Triages inbox' } as never)
}

async function storedIntegration() {
  return (await testDb.select().from(chatIntegrations).where(eq(chatIntegrations.id, INT)).get())!
}

async function registerGatewayConnector() {
  const now = new Date()
  await testDb.insert(chatIntegrations).values({ id: INT, agentSlug: 'ada', provider: 'imessage', config: JSON.stringify(gatewayConfig), createdAt: now, updatedAt: now }).run()
  vi.mocked(getAgentIntegration).mockResolvedValue(await storedIntegration())
  const connector = new IMessageConnector(gatewayConfig)
  mgr.connections.set(INT, { connector })
  mockAgent()
  return connector
}

async function defaultDestination(connector: IMessageConnector) {
  const integration = await storedIntegration()
  return connector.getTools({ integration, externalId: '' }).find(tool => tool.name === 'default_destination')!.execute({})
}

// Settings and host records are in the app database: a fresh test database per test.
describe('integrationCreated', () => {
  beforeEach(async () => {
    handle = await createTestDatabase()
    testDb = handle.db
    vi.clearAllMocks()
    mgr.connections.delete(INT)
    sendFile.mockResolvedValue('file-1')
    delete process.env.HOST_PUBLIC_URL
  })

  afterEach(async () => {
    await handle.close()
    vi.unstubAllGlobals()
    if (originalHostPublicUrl === undefined) delete process.env.HOST_PUBLIC_URL
    else process.env.HOST_PUBLIC_URL = originalHostPublicUrl
  })

  it('sends only for iMessage', async () => {
    mockIntegration('telegram')
    await registerConnector()
    mockAgent()

    await agentIntegrationManager.integrationCreated(INT)

    expect(sendFile).not.toHaveBeenCalled()
  })

  it('returns quietly when the integration has no live connector', async () => {
    mockIntegration('imessage')
    mockAgent()

    await agentIntegrationManager.integrationCreated(INT)

    expect(sendFile).not.toHaveBeenCalled()
  })

  it('returns quietly when the agent is gone', async () => {
    mockIntegration('imessage')
    await registerConnector()
    vi.mocked(getAgentRecord).mockResolvedValue(null as never)

    await agentIntegrationManager.integrationCreated(INT)

    expect(sendFile).not.toHaveBeenCalled()
  })

  it('uploads the vCard with an empty chatId so the gateway can create the chat', async () => {
    mockIntegration('imessage')
    await registerConnector()
    mockAgent()

    await agentIntegrationManager.integrationCreated(INT)

    expect(sendFile).toHaveBeenCalledTimes(1)
    const [chatId, data, filename, caption] = sendFile.mock.calls[0]
    expect(chatId).toBe('')
    expect((data as Buffer).toString('utf8')).toContain('BEGIN:VCARD')
    expect(filename).toBe('Ada.vcf')
    expect(caption).toBeTruthy()
  })

  it('uses the confirmed setup destination across reconnects without routing setup to the latest chat', async () => {
    const connector = await registerGatewayConnector()
    Object.assign(connector, { mode: 'socket', lastChatId: 'unrelated-chat' })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ attachmentId: 'card', uploadUrl: 'https://upload.example.com/card', downloadUrl: 'https://example.com/card', requiredHeaders: {} }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ messageId: 'setup-message', chatId: 'setup-chat' }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(defaultDestination(connector)).resolves.toBeNull()
    await agentIntegrationManager.integrationCreated(INT)

    const [url, request] = fetchMock.mock.calls[2]
    expect(url).toMatch(/\/messages$/)
    const body = JSON.parse(request.body)
    expect(body).not.toHaveProperty('chatId')
    expect(body.parts).toContainEqual({ type: 'media', attachmentId: 'card' })
    const reconnected = new IMessageConnector(gatewayConfig)
    await expect(defaultDestination(reconnected)).resolves.toBe('setup-chat')
    const prompt = reconnected.outboundSessionPrompt({ integration: await storedIntegration(), externalId: 'setup-chat' })
    expect(prompt).toContain('a live iMessage direct message conversation')
    expect(prompt).not.toContain('NO_REPLY')
  })

  it('does not keep a setup send confirmed for credentials replaced in flight', async () => {
    const connector = await registerGatewayConnector()
    const newConfig = imessageConfigSchema.parse({ ...gatewayConfig, token: 'replacement' })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 400 }))
      .mockImplementationOnce(async () => {
        await testDb.update(chatIntegrations).set({ config: JSON.stringify(newConfig) }).where(eq(chatIntegrations.id, INT)).run()
        return Response.json({ messageId: 'setup-message', chatId: 'old-chat' })
      })
    vi.stubGlobal('fetch', fetchMock)

    await agentIntegrationManager.integrationCreated(INT)

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect((await storedIntegration()).providerData).toBeNull()
    await expect(defaultDestination(connector)).resolves.toBeNull()
    await expect(defaultDestination(new IMessageConnector(newConfig))).resolves.toBeNull()
  })

  it('uses the Bot Name on the card when setup stored one, not the agent name', async () => {
    mockIntegration('imessage', 'Phone Ada')
    await registerConnector()
    mockAgent()

    await agentIntegrationManager.integrationCreated(INT)

    const [, data, filename] = sendFile.mock.calls[0]
    const vcf = (data as Buffer).toString('utf8')
    expect(vcf).toContain('FN:Phone Ada')
    expect(vcf).toContain('N:Phone Ada;;;;')
    expect(filename).toBe('Phone_Ada.vcf')
    expect(vcf).not.toMatch(/^FN:Ada\r?$/m)
  })

  it('strips path characters out of the agent name before it becomes a filename', async () => {
    mockIntegration('imessage')
    await registerConnector()
    vi.mocked(getAgentRecord).mockResolvedValue({ name: 'Sales/Support "bot"' } as never)

    await agentIntegrationManager.integrationCreated(INT)

    expect(sendFile.mock.calls[0][2]).toBe('Support__bot_.vcf')
  })

  it('links to the pretty display slug while the card UID keeps the minted id', async () => {
    process.env.HOST_PUBLIC_URL = 'https://app.example.com'
    vi.mocked(getAgentIntegration).mockReturnValue({ provider: 'imessage', agentSlug: MINTED_ID } as never)
    await registerConnector()
    mockAgent()

    await agentIntegrationManager.integrationCreated(INT)

    const vcf = (sendFile.mock.calls[0][1] as Buffer).toString('utf8')
    expect(vcf).toContain(`item1.URL:https://app.example.com/agents/ada-${MINTED_ID}`)
    expect(vcf).toContain(`UID:gamut-agent-${MINTED_ID}`)
  })

  it('never throws when the upload fails', async () => {
    mockIntegration('imessage')
    await registerConnector()
    mockAgent()
    sendFile.mockRejectedValue(new Error('gateway down'))

    await expect(agentIntegrationManager.integrationCreated(INT)).resolves.toBeUndefined()
  })
})
