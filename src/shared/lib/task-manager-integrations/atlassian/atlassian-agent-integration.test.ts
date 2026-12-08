// @libsql-must-pass
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../../db/testing/create-test-database'
import type { AppDatabase } from '../../db/drivers/types'
let handle: TestDatabase
let testDb: AppDatabase
vi.mock('../../db', () => ({ get db() { return testDb } }))
vi.mock('../../error-reporting', () => ({ captureException: vi.fn() }))
vi.mock('../../webhook-relay', async original => ({ ...await original<object>(), getWebhookRelay: () => relay }))
import { createFakeWebhookRelay } from '../../webhook-relay/testing/fake-webhook-relay'
import { captureException } from '../../error-reporting'
import { IntegrationRelays } from '../../agent-integrations/relay-transport'
import { deliveryStore } from '../../agent-integrations/delivery-store'
import type { IntegrationInputEvent } from '../../agent-integrations/types'
import { createAgentIntegration, getAgentIntegration } from '../../services/agent-integration-service'
import { createAgentIntegrationSession } from '../../services/agent-integration-session-service'
import { AtlassianAgentIntegration } from './atlassian-agent-integration'
import { configured, body, comment, issue, assignment, creation, withdrawal, delivery } from './test-fixtures'
import { readAtlassianIntegration, updateAtlassianConfig } from './store'
const relay = createFakeWebhookRelay()
let connections: IntegrationRelays
let integration: AtlassianAgentIntegration
let id: string
let events: IntegrationInputEvent[]
let cancels: string[]
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>
beforeEach(async () => {
  handle = await createTestDatabase(); testDb = handle.db; relay.reset(); vi.mocked(captureException).mockClear()
  connections = new IntegrationRelays(() => relay)
  id = await createAgentIntegration({ agentSlug: 'agent', provider: 'atlassian', config: configured })
  events = []; cancels = []
  fetchMock = vi.fn<typeof fetch>(async input => {
    const url = String(input)
    if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'access', expires_in: 3600 })
    if (url.includes('/comment/')) return Response.json(comment)
    if (url.endsWith('/issue/100')) return Response.json(issue)
    throw new Error(`Unexpected ${url}`)
  }); vi.stubGlobal('fetch', fetchMock)
  await connect()
})
async function connect() {
  integration = new AtlassianAgentIntegration((await getAgentIntegration(id))!)
  integration.bindHost({ session: async () => undefined, relay: connections.hostFor(id) })
  integration.onEvent(async event => {
    if (event.type === 'cancel') { cancels.push(event.externalId); return 'accepted' }
    if (event.type !== 'input') throw new Error('Unexpected event')
    const result = await deliveryStore.accept(id, event, integration.resolveRoute(event))
    if (result === 'accepted') events.push(event)
    return result
  })
  await integration.connect()
}
afterEach(async () => { await integration.disconnect(); connections.remove(id); await handle.close(); vi.unstubAllGlobals() })
const send = (items = [delivery()]) => relay.deliver(`integration:${id}`, items)
it('connects outbound without webhooks, waits for the secret, and stays disconnected until the relay can deliver', async () => {
  await integration.disconnect(); connections.remove(id)
  await updateAtlassianConfig(id, config => ({ ...config, relay: undefined, webhookSecret: undefined }))
  relay.setSnapshot({ ...relay.snapshot(), available: false })
  await connect()
  expect(integration.isConnected()).toBe(true)
  expect(integration.activeTransport()).toBeNull()
  await integration.disconnect(); connections.remove(id)
  relay.setSnapshot({ ...relay.snapshot(), available: true })
  await updateAtlassianConfig(id, config => ({ ...config, relay: configured.relay }))
  await connect()
  expect(integration.isConnected()).toBe(true)
  expect(integration.activeTransport()).toBeNull()
  await integration.disconnect(); connections.remove(id)
  relay.setSnapshot({ ...relay.snapshot(), available: false })
  await updateAtlassianConfig(id, config => ({ ...config, webhookSecret: configured.webhookSecret }))
  await connect()
  // Disconnected, so the manager rebuilds the connection and attaches once the relay is back.
  expect(integration.isConnected()).toBe(false)
  await integration.disconnect()
  relay.setSnapshot({ ...relay.snapshot(), available: true })
  await connect()
  expect(integration.isConnected()).toBe(true)
  expect([...(await send()).values()]).toEqual(['accepted'])
})
it('keeps input signed with another secret until one verifies, then discards forgeries', async () => {
  expect([...(await send([delivery(body, 'bad', 'wrong')])).values()]).toEqual(['retry'])
  await vi.waitFor(async () => expect((await readAtlassianIntegration(id)).config.webhookSecretStatus).toBe('rejected'))
  expect([...(await send([delivery(body, 'bad', 'wrong'), delivery()])).values()]).toEqual(['retry', 'accepted'])
  expect([...(await send()).values()]).toEqual(['duplicate'])
  expect(events).toHaveLength(1)
  await vi.waitFor(async () => expect((await readAtlassianIntegration(id)).config.webhookSecretStatus).toBe('verified'))
  expect([...(await send([delivery(body, 'forged', 'wrong')])).values()]).toEqual(['discard'])
  expect(fetchMock.mock.calls.map(([url]) => url)).toContain(`https://api.atlassian.com/ex/jira/${configured.cloudId}/rest/api/2/issue/100/comment/200`)
})
it.each(['session', 'queued first request'] as const)('continues human comments without a new mention when the issue has a %s', async followed => {
  if (followed === 'session') await createAgentIntegrationSession({ integrationId: id, externalChatId: 'acme.atlassian.net/100', sessionId: 'session' })
  else {
    fetchMock.mockResolvedValueOnce(Response.json(assignment.issue))
    expect([...(await send([delivery(assignment, 'assigned')])).values()]).toEqual(['accepted'])
  }
  const followup = { ...comment, body: 'Also include tests' }
  fetchMock.mockResolvedValueOnce(Response.json(issue)).mockResolvedValueOnce(Response.json(followup))
  const moved = { ...body.issue, key: 'NEW-7' }
  expect([...(await send([delivery({ ...body, issue: moved, comment: followup })])).values()]).toEqual(['accepted'])
  expect(events.at(-1)!.payload).toMatchObject({ trigger: 'comment' })
})
it.each([403, 404, 410, 429, 500, 'transport'] as const)('never stops on a failed read-back (%s)', async status => {
  if (status === 'transport') fetchMock.mockRejectedValueOnce(new Error('offline'))
  else fetchMock.mockResolvedValueOnce(new Response('', { status }))
  expect([...(await send([delivery(withdrawal)])).values()]).toEqual([[404, 410].includes(status as number) ? 'discard' : 'retry'])
  expect(events).toEqual([]); expect(cancels).toEqual([])
  expect(captureException).toHaveBeenCalledTimes(status === 500 || status === 'transport' ? 1 : 0)
})
it('retries work while the Atlassian tools are unavailable, and shows the mention by name', async () => {
  await updateAtlassianConfig(id, config => ({ ...config, mcp: { ...config.mcp, available: false, checkedAt: 0 } }))
  expect([...(await send()).values()]).toEqual(['retry'])
  expect(events).toEqual([])
  await updateAtlassianConfig(id, config => ({ ...config, mcp: { ...config.mcp, available: true, checkedAt: Date.now() } }))
  expect([...(await send()).values()]).toEqual(['accepted'])
  expect(events[0].payload).toMatchObject({ text: '@Agent help' })
})
it('re-mints once on a read-back 401 and keeps the credential when Jira rejects it again', async () => {
  fetchMock.mockResolvedValueOnce(new Response('', { status: 401 })).mockResolvedValueOnce(Response.json({ access_token: 'fresh', expires_in: 3600 })).mockResolvedValueOnce(new Response('', { status: 401 }))
  expect([...(await send()).values()]).toEqual(['retry'])
  expect((await readAtlassianIntegration(id)).config.authorizationError).toBeUndefined()
  expect(cancels).toEqual([])
})
it('stops on a signed deletion without reading the issue back', async () => {
  await createAgentIntegrationSession({ integrationId: id, externalChatId: 'acme.atlassian.net/100', sessionId: 'session' })
  const calls = fetchMock.mock.calls.length
  expect([...(await send([delivery({ ...withdrawal, webhookEvent: 'jira:issue_deleted' }, 'deleted')])).values()]).toEqual(['discard'])
  expect(cancels).toHaveLength(1)
  expect(fetchMock.mock.calls.length).toBe(calls)
})
it('starts from a signed issue_created delivery with the agent as assignee', async () => {
  fetchMock.mockResolvedValueOnce(Response.json(creation.issue))
  expect([...(await send([delivery(creation, 'created')])).values()]).toEqual(['accepted'])
  expect(events.at(-1)!.payload).toMatchObject({ trigger: 'assigned' })
})
it('ignores withdrawn mentions, reassigned starts, and automation starts', async () => {
  fetchMock.mockResolvedValueOnce(Response.json(issue)).mockResolvedValueOnce(Response.json({ ...comment, body: 'Never mind' }))
  expect([...(await send()).values()]).toEqual(['discard'])
  expect([...(await send([delivery(assignment)])).values()]).toEqual(['discard'])
  expect([...(await send([delivery({ ...assignment, user: { accountId: 'automation', accountType: 'app' } })])).values()]).toEqual(['discard'])
  expect(events).toEqual([])
})
it('stops only a current withdrawal, once, even when Automation unassigns', async () => {
  fetchMock.mockResolvedValueOnce(Response.json(assignment.issue))
  expect([...(await send([delivery(withdrawal)])).values()]).toEqual(['discard'])
  expect(cancels).toEqual([])
  const automation = { ...withdrawal, user: { accountId: 'automation', accountType: 'app' } }
  await send([delivery(automation, 'one'), delivery(automation, 'two')])
  expect(cancels).toEqual(['acme.atlassian.net/100'])
  await send([delivery({ ...withdrawal, changelog: { ...withdrawal.changelog, id: 'own' }, user: { accountId: 'agent-id' } })])
  expect(cancels).toHaveLength(1)
})
