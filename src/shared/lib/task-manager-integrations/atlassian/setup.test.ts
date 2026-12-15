// @libsql-must-pass
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../../db/testing/create-test-database'
import type { AppDatabase } from '../../db/drivers/types'
let handle: TestDatabase
let testDb: AppDatabase
vi.mock('../../db', () => ({ get db() { return testDb } }))
vi.mock('../../error-reporting', () => ({ captureException: vi.fn() }))
vi.mock('../../mcp/discover-tools', async original => ({ ...await original<object>(), discoverTools: vi.fn() }))
vi.mock('../../services/platform-auth-service', () => ({ getStoredPlatformMemberId: async () => 'member' }))
vi.mock('../../webhook-relay', async original => ({ ...await original<object>(), getWebhookRelay: () => relay }))
import { createFakeWebhookRelay } from '../../webhook-relay/testing/fake-webhook-relay'
import { discoverTools, McpDiscoveryError } from '../../mcp/discover-tools'
import { createAgentIntegration, getAgentIntegration, updateAgentIntegrationStatus } from '../../services/agent-integration-service'
import { prepareIntegrationSetup } from '../../agent-integrations/setup'
import { atlassianSetup, updateAtlassianSettings } from './setup'
import { atlassianProvider } from './provider'
import { readAtlassianIntegration, updateAtlassianConfig } from './store'
import { configured, credentials } from './test-fixtures'
import { ATLASSIAN_SCOPES } from './config-schema'
const relay = createFakeWebhookRelay()
const context = { agentSlug: 'agent', callbackUrl: 'https://host.test/callback' }
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>
const token = { access_token: 'access', expires_in: 3600, scope: ATLASSIAN_SCOPES.join(' ') }
beforeEach(async () => {
  handle = await createTestDatabase(); testDb = handle.db; vi.clearAllMocks(); relay.reset()
  vi.mocked(discoverTools).mockResolvedValue(configured.mcp.tools)
  vi.spyOn(relay, 'createEndpoint').mockResolvedValue({ id: 'endpoint', url: configured.relay!.url, name: 'Atlassian', status: 'active' })
  vi.spyOn(relay, 'disableEndpoint').mockResolvedValue(undefined)
  fetchMock = vi.fn<typeof fetch>(async input => {
    const url = String(input)
    if (url.endsWith('/oauth/token')) return Response.json(token)
    if (url.endsWith('/_edge/tenant_info')) return Response.json({ cloudId: configured.cloudId })
    if (url.endsWith('/myself')) return Response.json({ ...configured.identity, accountType: 'app' })
    throw new Error(`Unexpected ${url}`)
  }); vi.stubGlobal('fetch', fetchMock)
})
afterEach(async () => { await handle.close(); vi.unstubAllGlobals(); vi.restoreAllMocks() })
async function create() {
  const prepared = await atlassianSetup.prepare(credentials, context)
  const id = await createAgentIntegration({ agentSlug: 'agent', provider: 'atlassian', config: prepared.config })
  return (await getAgentIntegration(id))!
}
it('verifies token, site, service identity and MCP without requiring a relay', async () => {
  relay.setSnapshot({ ...relay.snapshot(), available: false })
  const prepared = await prepareIntegrationSetup('atlassian', credentials, context)
  expect(prepared.config).toMatchObject({ identity: configured.identity, cloudId: configured.cloudId })
  expect(prepared.config.relay).toBeUndefined()
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['https://auth.atlassian.com/oauth/token', 'https://acme.atlassian.net/_edge/tenant_info', `https://api.atlassian.com/ex/jira/${configured.cloudId}/rest/api/3/myself`])
  expect(discoverTools).toHaveBeenCalledExactlyOnceWith('https://mcp.atlassian.com/v2/mcp', 'access', expect.any(AbortSignal))
})
it.each([0, 1, 2, 3])('fails setup with a clear message at verification step %s', async step => {
  if (step === 3) vi.mocked(discoverTools).mockRejectedValueOnce(new Error('MCP failed'))
  else {
    const normal = fetchMock.getMockImplementation()!
    let call = 0
    fetchMock.mockImplementation((...args) => call++ === step ? Promise.resolve(new Response('', { status: 403 })) : normal(...args))
  }
  await expect(atlassianSetup.prepare(credentials, context)).rejects.toThrow(['mint a token', 'resolve the site', 'read the Jira identity', 'list Atlassian MCP tools'][step])
})
it('names missing scopes and tells an Atlassian outage apart from bad input', async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ ...token, scope: ATLASSIAN_SCOPES.slice(0, -1).join(' ') }))
  await expect(create()).rejects.toThrow(/scopes: search:rovo:agent-interface\.$/)
  for (const status of [503, 429]) {
    fetchMock.mockResolvedValueOnce(new Response('', { status }))
    await expect(create()).rejects.toThrow('Couldn’t reach Atlassian')
  }
  vi.mocked(discoverTools).mockRejectedValueOnce(new McpDiscoveryError('Initialize failed: 503', 503))
  await expect(create()).rejects.toThrow('Couldn’t reach Atlassian')
})
it('rejects personal identities and MCP discovery without the Jira reply or Confluence tools', async () => {
  fetchMock.mockResolvedValueOnce(Response.json(token))
    .mockResolvedValueOnce(Response.json({ cloudId: configured.cloudId })).mockResolvedValueOnce(Response.json({ accountId: 'person', accountType: 'atlassian' }))
  await expect(create()).rejects.toThrow('service account')
  vi.mocked(discoverTools).mockResolvedValueOnce([{ name: 'getJiraIssue' }, { name: 'atlassianUserInfo' }])
  await expect(create()).rejects.toThrow('doesn’t offer addOrEditJiraIssueComment, getConfluenceContent, updateConfluenceContent.')
})
it('pins the account across sites, rejects replacement identity and protects stored host fields', async () => {
  const row = await create()
  await expect(createAgentIntegration({ agentSlug: 'other', provider: 'atlassian', config: { ...configured, site: 'other.atlassian.net' } })).rejects.toThrow('already')
  await expect(updateAtlassianConfig(row.id, config => ({ ...config, identity: { ...config.identity, accountId: 'second' } }))).resolves.toBeDefined()
  await expect(updateAtlassianSettings((await getAgentIntegration(row.id))!, { settings: { credentials } })).rejects.toThrow('different service account')
  expect(() => atlassianProvider.configuration!.merge(row.config, { identity: { accountId: 'forged' } })).toThrow()
})
it('creates webhooks only on explicit request, verifies them with the secret pasted from Jira, keeps it out of public data, and removes them', async () => {
  const row = await create()
  await expect(updateAtlassianSettings(row, { settings: { webhookSecret: 'jira-secret' } })).rejects.toThrow('Set up webhooks first')
  expect(await updateAtlassianSettings(row, { settings: { webhooks: true } })).toEqual({ reconnect: true })
  expect((await readAtlassianIntegration(row.id)).config.webhookSecret).toBeUndefined()
  expect(await updateAtlassianSettings(row, { settings: { webhookSecret: 'jira-secret' } })).toEqual({ reconnect: true })
  const saved = await readAtlassianIntegration(row.id)
  expect(saved.config.webhookSecret).toBe('jira-secret')
  expect(atlassianProvider.serialize!(saved.row).refreshIntervalMs).toBe(5000)
  const publicRow = JSON.stringify(atlassianProvider.serialize!(saved.row))
  for (const secret of [credentials.clientSecret, 'jira-secret']) expect(publicRow).not.toContain(secret)
  await updateAtlassianSettings(saved.row, { settings: { webhooks: false } })
  const removed = (await readAtlassianIntegration(row.id)).config
  expect([removed.relay, removed.webhookSecret]).toEqual([undefined, undefined])
  expect(relay.disableEndpoint).toHaveBeenCalledOnce()
})
it('reconnects the same identity and clears its authorization error', async () => {
  const row = await create()
  await updateAtlassianConfig(row.id, config => ({ ...config, authorizationError: 'revoked' }))
  await updateAgentIntegrationStatus(row.id, 'disconnected')
  await updateAtlassianSettings(row, { settings: { credentials } })
  expect((await readAtlassianIntegration(row.id)).config.authorizationError).toBeUndefined()
  expect((await readAtlassianIntegration(row.id)).row.status).toBe('active')
})
