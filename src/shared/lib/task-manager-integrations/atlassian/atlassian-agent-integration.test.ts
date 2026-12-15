// @libsql-must-pass
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { IntegrationInputContext, IntegrationSessionContext } from '../../agent-integrations/types'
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
import { createAgentIntegration, getAgentIntegration, updateAgentIntegration } from '../../services/agent-integration-service'
import { approveChatAccess, decideInboundAccess, denyChatAccess, listChatAccess, revokeChatAccess } from '../../services/chat-integration-access-service'
import { createAgentIntegrationSession } from '../../services/agent-integration-session-service'
import { AtlassianAgentIntegration } from './atlassian-agent-integration'
import { configured, body, comment, issue, assignment, creation, withdrawal, delivery, person } from './test-fixtures'
import { readAtlassianIntegration, updateAtlassianConfig } from './store'
import { jiraAction } from './relay-events'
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
it('holds only a bounded number of unverified deliveries, so one signed with the saved secret still arrives', async () => {
  const stale = Array.from({ length: 51 }, (_, index) => delivery(body, `stale-${index}`, 'old-secret'))
  const results = [...(await send(stale)).values()]
  expect(results.filter(result => result === 'retry')).toHaveLength(50)
  expect(results.at(-1)).toBe('discard')
  expect([...(await send([stale[0], delivery()])).values()]).toEqual(['retry', 'accepted'])
})
it('lets the first person in, holds anyone else until the owner approves them, and lets anyone in with approval off', async () => {
  expect([...(await send()).values()]).toEqual(['accepted'])
  const stranger = { ...person, accountId: 'stranger-id', displayName: 'Stranger' }
  const ask = (commentId: string) => {
    const asked = { ...comment, id: commentId, self: `${issue.self}/comment/${commentId}`, author: stranger }
    fetchMock.mockResolvedValueOnce(Response.json(issue)).mockResolvedValueOnce(Response.json(asked))
    return send([delivery({ ...body, comment: asked }, commentId)]).then(results => [...results.values()])
  }
  expect(await ask('201')).toEqual(['discard'])
  const [pending] = await listChatAccess(id, 'pending')
  expect(pending).toMatchObject({ externalChatId: 'stranger-id', firstUserName: 'Stranger', firstMessagePreview: '@Agent help' })
  expect(await ask('202')).toEqual(['discard'])
  await approveChatAccess(pending.id, 'owner')
  expect(await ask('203')).toEqual(['accepted'])
  const other = { ...stranger, accountId: 'other-id' }
  await updateAgentIntegration(id, { requireApproval: false })
  const asked = { ...comment, id: '204', self: `${issue.self}/comment/204`, author: other }
  fetchMock.mockResolvedValueOnce(Response.json(issue)).mockResolvedValueOnce(Response.json(asked))
  expect([...(await send([delivery({ ...body, comment: asked }, '204')])).values()]).toEqual(['accepted'])
  expect(events).toHaveLength(3)
})
const stranger = { ...person, accountId: 'stranger-id', displayName: 'Stranger' }
const strangerComment = (text: string) => ({ ...comment, id: '205', self: `${issue.self}/comment/205`, author: stranger, body: text })
const mentionedIssue = { ...issue, fields: { ...issue.fields, description: '[~accountid:agent-id] help' } }
it.each([
  ['assignment', { ...assignment, user: stranger }, [assignment.issue]],
  ['issue creation', { ...creation, user: stranger }, [assignment.issue]],
  ['description mention', { ...creation, user: stranger, issue: mentionedIssue, changelog: undefined }, [mentionedIssue]],
  ['comment mention', { ...body, comment: strangerComment('[~accountid:agent-id] help') }, [issue, strangerComment('[~accountid:agent-id] help')]],
])('holds a stranger’s %s for the owner, and keeps holding once they are denied', async (_, event, readBack) => {
  expect([...(await send()).values()]).toEqual(['accepted'])
  const ask = async (deliveryId: string) => {
    for (const item of readBack) fetchMock.mockResolvedValueOnce(Response.json(item))
    return [...(await send([delivery(event, deliveryId)])).values()]
  }
  expect(await ask('stranger-1')).toEqual(['discard'])
  const [pending] = await listChatAccess(id, 'pending')
  expect(pending).toMatchObject({ externalChatId: 'stranger-id' })
  await denyChatAccess(pending.id, 'owner')
  expect(await ask('stranger-2')).toEqual(['discard'])
  expect(events).toHaveLength(1)
})
it('ignores a plain comment from someone not yet approved without asking the owner', async () => {
  expect([...(await send()).values()]).toEqual(['accepted'])
  const chat = strangerComment('thanks')
  fetchMock.mockResolvedValueOnce(Response.json(assignment.issue)).mockResolvedValueOnce(Response.json(chat))
  expect([...(await send([delivery({ ...body, comment: chat }, 'plain')])).values()]).toEqual(['discard'])
  expect(await listChatAccess(id, 'pending')).toEqual([])
})
it('checks the person again when queued work starts', async () => {
  expect([...(await send()).values()]).toEqual(['accepted'])
  const context = { integration: (await getAgentIntegration(id))!, externalId: 'task' }
  expect(await integration.authorize(context, events[0])).toBe(true)
  const [owner] = await listChatAccess(id, 'allowed')
  await revokeChatAccess(owner.id, 'owner')
  expect(await integration.authorize(context, events[0])).toBe(false)
})
it('drops queued work when the person is blocked while the agent starts', async () => {
  expect([...(await send()).values()]).toEqual(['accepted'])
  const session: IntegrationSessionContext = { integration: (await getAgentIntegration(id))!, externalId: 'task' }
  const context = session as IntegrationInputContext
  const base = fetchMock.getMockImplementation()!
  fetchMock.mockImplementation(async (input, init) => String(input).includes('/comment?') ? Response.json({ comments: [], total: 0 }) : base(input, init))
  expect((await integration.prepareInput(events[0], context)).skip).toBeUndefined()
  const [owner] = await listChatAccess(id, 'allowed')
  await revokeChatAccess(owner.id, 'owner')
  expect((await integration.prepareInput(events[0], context)).skip).toBe(true)
})
it('keeps the editable Jira summary out of the system prompt', () => {
  const action = jiraAction(assignment, configured.site, configured.identity.accountId, false)
  if (action?.type !== 'event') throw new Error('Expected an event')
  expect(action.event.title).toContain(issue.fields.summary)
  expect(integration['taskGuidance'](action.event)).not.toContain(issue.fields.summary)
})
it.each(['session', 'queued first request'] as const)('continues human comments without a new mention when the issue has a %s', async followed => {
  if (followed === 'session') {
    await decideInboundAccess({ integrationId: id, externalChatId: person.accountId, chatType: 'private' })
    await createAgentIntegrationSession({ integrationId: id, externalChatId: 'acme.atlassian.net/100', sessionId: 'session' })
  } else {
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
