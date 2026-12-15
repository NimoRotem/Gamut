// @libsql-must-pass
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../../db/testing/create-test-database'
import type { AppDatabase } from '../../db/drivers/types'
let handle: TestDatabase
let testDb: AppDatabase
vi.mock('../../db', () => ({ get db() { return testDb } }))
vi.mock('../../error-reporting', () => ({ captureException: vi.fn() }))
const relay = vi.hoisted(() => ({ updateEndpoint: vi.fn(async () => ({})), disableEndpoint: vi.fn(async () => ({})) }))
const audit = vi.hoisted(() => vi.fn())
vi.mock('../../services/audit-log-service', () => ({ logAuditEvent: audit }))
vi.mock('../../webhook-relay', () => ({ getWebhookRelay: () => relay }))
import { createAgentIntegration, getAgentIntegration, listAgentIntegrations, updateAgentIntegrationStatus } from '../../services/agent-integration-service'
import { githubSetup } from './setup'
import { readGitHubIntegration, updateGitHubConfig } from './store'
import { githubProvider } from './provider'
import { configured, appIdentity, privateKey } from './test-fixtures'

const context = { agentSlug: 'agent', callbackUrl: configured.redirectUri }
const installed = { id: 456, app_id: 123, account: { id: 2, login: 'team' }, suspended_at: null, permissions: { contents: 'write', issues: 'write', pull_requests: 'write' } }
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>
beforeEach(async () => {
  handle = await createTestDatabase(); testDb = handle.db; vi.clearAllMocks()
  fetchMock = vi.fn<typeof fetch>(async input => {
    const url = String(input)
    if (url.includes('/app-manifests/')) return Response.json({ id: 123, slug: 'release-helper', name: 'Release Helper', owner: { id: 2, login: 'team' }, pem: privateKey, webhook_secret: appIdentity.webhookSecret })
    if (url.endsWith('/app/installations/456')) return Response.json(installed)
    if (url.includes('/users/')) return Response.json({ id: 9, login: 'release-helper[bot]', type: 'Bot' })
    throw new Error(`Unexpected test request: ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(async () => { await handle.close(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers() })
async function start() {
  const prepared = await githubSetup.prepare({ organization: 'team' }, context)
  const id = await createAgentIntegration({ agentSlug: 'agent', provider: 'github', name: 'Helper', status: prepared.status, config: { ...prepared.config, relay: configured.relay } })
  const row = (await getAgentIntegration(id))!
  const { url } = await githubSetup.authorize!.run(row, {}, context)
  return { id, state: new URL(url).searchParams.get('state')! }
}
async function finish(id: string) { return githubSetup.finish!((await getAgentIntegration(id))!) }
async function manifest(state: string) { return githubSetup.callback!({ state, code: 'valid-code' }) }
async function install(state: string, id = '456') { return githubSetup.callback!({ state, parameters: { installation_id: id, setup_action: 'install' } }) }

it('creates a private manifest with this integration’s relay, then validates and installs its bot', async () => {
  const { id, state } = await start()
  const form = await githubSetup.launch!(state)
  expect(form.url).toContain('https://github.com/organizations/team/settings/apps/new')
  expect(JSON.parse(form.fields.manifest)).toMatchObject({ public: false, hook_attributes: { url: configured.relay!.url, active: true },
    default_permissions: { contents: 'write', issues: 'write', pull_requests: 'write' }, redirect_url: context.callbackUrl })
  expect(await manifest(state)).toEqual({ redirectUrl: `https://github.com/apps/release-helper/installations/new?state=${encodeURIComponent(state)}` })
  expect(await install(state)).toEqual({ integrationId: id })
  expect((await readGitHubIntegration(id)).config).toMatchObject({ app: appIdentity, installation: configured.installation })
  expect(relay.updateEndpoint).toHaveBeenCalledWith('member', 'endpoint', expect.objectContaining({ verification: expect.objectContaining({ header: 'x-hub-signature-256', secret: appIdentity.webhookSecret }) }))
  const serialized = githubProvider.serialize!((await getAgentIntegration(id))!)
  expect(serialized.hasCredentials).toBe(true)
  for (const secret of [privateKey, appIdentity.webhookSecret, state]) expect(JSON.stringify(serialized)).not.toContain(secret)
  await expect(install(state)).rejects.toThrow('already used')
})
it('rejects expired, replaced and simultaneously replayed attempts before another conversion', async () => {
  const { id, state } = await start()
  const results = await Promise.allSettled([manifest(state), manifest(state)])
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  expect(fetchMock).toHaveBeenCalledTimes(1)
  await updateGitHubConfig(id, config => ({ ...config, pending: { ...config.pending!, expiresAt: 1 } }))
  await expect(install(state)).rejects.toThrow('expired')
  await githubSetup.authorize!.run((await getAgentIntegration(id))!, {}, context)
  await expect(install(state)).rejects.toThrow('expired')
})
it('rejects an installation for another app or account', async () => {
  const { state } = await start(); await manifest(state)
  fetchMock.mockResolvedValueOnce(Response.json({ id: 456, app_id: 999, account: { id: 2, login: 'team' }, suspended_at: null, permissions: {} }))
  await expect(install(state)).rejects.toThrow('owns this GitHub App')
  expect(relay.updateEndpoint).not.toHaveBeenCalled()
})
it('requires write permissions', async () => {
  const { state } = await start(); await manifest(state)
  fetchMock.mockResolvedValueOnce(Response.json({ ...installed, permissions: { contents: 'read' } }))
  await expect(install(state)).rejects.toThrow('write permissions')
})
it('an install request waits for an owner, and the health check finishes it once approved', async () => {
  const { id, state } = await start(); await manifest(state)
  expect(await githubSetup.callback!({ state, parameters: { setup_action: 'request' } })).toEqual({ waiting: true, integrationId: id })
  const waiting = (await readGitHubIntegration(id)).config
  expect(waiting).toMatchObject({ app: appIdentity, installationRequested: true })
  expect([waiting.pending, waiting.authorizationError]).toEqual([undefined, undefined])
  expect(githubProvider.serialize!((await getAgentIntegration(id))!).refreshIntervalMs).toBe(30000)
  fetchMock.mockResolvedValueOnce(Response.json([]))
  expect(await finish(id)).toBe('waiting')
  // A Finish setup press that fails keeps waiting on the owner.
  const press = new URL((await githubSetup.authorize!.run((await getAgentIntegration(id))!, {}, context)).url).searchParams.get('state')!
  fetchMock.mockResolvedValueOnce(Response.json([{ ...installed, permissions: { contents: 'read' } }]))
  await expect(githubSetup.callback!({ state: press, parameters: {} })).rejects.toThrow('write permissions')
  expect((await readGitHubIntegration(id)).config.installationRequested).toBe(true)
  // A bot lookup GitHub cannot answer is not the app's key being rejected.
  fetchMock.mockResolvedValueOnce(Response.json([installed])).mockResolvedValueOnce(new Response(null, { status: 404 }))
  await expect(finish(id)).rejects.toThrow('404')
  // A person resumed it meanwhile: the row is in error, and still finishes, but never from a stale read.
  await updateAgentIntegrationStatus(id, 'active')
  await updateAgentIntegrationStatus(id, 'error', 'waiting on an owner')
  expect((await getAgentIntegration(id))!.status).toBe('error')
  const read = (await getAgentIntegration(id))!
  await updateGitHubConfig(id, config => ({ ...config, authorizationError: 'changed' }))
  fetchMock.mockResolvedValueOnce(Response.json([installed]))
  expect(await githubSetup.finish!(read)).toBe('waiting')
  fetchMock.mockResolvedValueOnce(Response.json([installed]))
  expect(await finish(id)).toBe('finished')
  expect(githubProvider.serialize!((await getAgentIntegration(id))!).refreshIntervalMs).toBeUndefined()
  const done = (await readGitHubIntegration(id)).config
  expect(done.installation).toEqual(configured.installation)
  expect([done.installationRequested, done.authorizationError, done.pending]).toEqual([undefined, undefined, undefined])
})
it('a paused wait asks GitHub nothing, and a deleted app ends the wait with the setup error', async () => {
  const { id, state } = await start(); await manifest(state)
  await githubSetup.callback!({ state, parameters: { setup_action: 'request' } })
  const calls = fetchMock.mock.calls.length
  await updateAgentIntegrationStatus(id, 'paused')
  expect(await finish(id)).toBe('waiting')
  expect(fetchMock).toHaveBeenCalledTimes(calls)
  await updateAgentIntegrationStatus(id, 'disconnected')
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
  expect(await finish(id)).toBe('waiting')
  const ended = (await readGitHubIntegration(id)).config
  expect([ended.installationRequested, ended.authorizationError]).toEqual([undefined, 'GitHub setup could not finish. Start again to retry app installation.'])
})
it('an install request after GitHub removed the installation never reads as connected', async () => {
  const { id, state } = await start(); await manifest(state); await install(state)
  // Made before connectedAt existed: the request keeps its connection history.
  await updateGitHubConfig(id, config => ({ ...config, connectedAt: undefined, authorizationError: 'GitHub access was removed or suspended. Reconnect this integration.' }))
  const { url } = await githubSetup.authorize!.run((await getAgentIntegration(id))!, {}, context)
  expect(await githubSetup.callback!({ state: new URL(url).searchParams.get('state')!, parameters: { setup_action: 'request' } })).toEqual({ waiting: true, integrationId: id })
  expect(githubProvider.serialize!((await getAgentIntegration(id))!)).toMatchObject({ hasCredentials: false, reconnectRequired: true })
})
it('hides an attempt until GitHub creates its app, and deletes it at the next setup once its link expired', async () => {
  const broken = await createAgentIntegration({ agentSlug: 'agent', provider: 'github', name: 'Broken', status: 'disconnected', config: {} })
  const empty = await start()
  const cancelled = await start()
  const converting = await start()
  const live = await start()
  expect((await listAgentIntegrations('agent')).map(row => row.id)).toEqual([broken])
  expect(await getAgentIntegration(empty.id)).not.toBeNull()
  await manifest(live.state)
  await updateGitHubConfig(empty.id, config => ({ ...config, relay: { ...config.relay!, endpointId: 'own' } }))
  await githubSetup.callback!({ state: cancelled.state, error: 'access_denied' })
  await updateGitHubConfig(converting.id, config => ({ ...config, pending: { ...config.pending!, claimed: true } }))
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.now() + 16 * 60 * 1000)
  await start()
  expect(relay.disableEndpoint).toHaveBeenCalledWith('member', 'own')
  expect(await getAgentIntegration(converting.id)).not.toBeNull()
  for (const gone of [empty, cancelled]) expect(await getAgentIntegration(gone.id)).toBeNull()
  expect((await listAgentIntegrations('agent')).map(row => row.id).sort()).toEqual([broken, live.id].sort())
  expect(audit).toHaveBeenCalledWith(expect.objectContaining({ objectId: empty.id, action: 'deleted', details: { reason: 'expired-setup-attempt' } }))
})
it('a failed first setup reads as unfinished, a failure after connecting as reconnect needed', async () => {
  const { id, state } = await start()
  await githubSetup.callback!({ state, error: 'access_denied' })
  expect(githubProvider.serialize!((await getAgentIntegration(id))!).reconnectRequired).toBe(false)
  const next = await start(); await manifest(next.state); await install(next.state)
  await updateGitHubConfig(next.id, config => ({ ...config, authorizationError: 'GitHub access was removed or suspended. Reconnect this integration.' }))
  expect(githubProvider.serialize!((await getAgentIntegration(next.id))!).reconnectRequired).toBe(true)
  // Reconnect after revocation started: the error clears, the integration is still disconnected.
  await githubSetup.authorize!.run((await getAgentIntegration(next.id))!, {}, context)
  expect(githubProvider.serialize!({ ...(await getAgentIntegration(next.id))!, status: 'disconnected' }).reconnectRequired).toBe(true)
})
it('does not put the same app identity on two agents', async () => {
  const first = await start(); await manifest(first.state)
  const second = await start()
  await expect(manifest(second.state)).rejects.toThrow('already belongs')
  expect((await readGitHubIntegration(second.id)).config.app).toBeUndefined()
})
it('keeps a newer attempt when an old conversion completes', async () => {
  const { id, state } = await start()
  let release!: (response: Response) => void
  fetchMock.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  const completion = manifest(state)
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled())
  const newer = await githubSetup.authorize!.run((await getAgentIntegration(id))!, {}, context)
  release(Response.json({ id: 123, slug: 'release-helper', name: 'Helper', owner: { id: 2, login: 'team' }, pem: privateKey, webhook_secret: appIdentity.webhookSecret }))
  await expect(completion).rejects.toThrow('expired')
  expect((await readGitHubIntegration(id)).config.app).toBeUndefined()
  expect(await githubSetup.launch!(new URL(newer.url).searchParams.get('state')!)).toHaveProperty('fields')
})
it('can reconnect after uninstall/reinstall changes the installation ID', async () => {
  const { id, state } = await start(); await manifest(state); await install(state)
  const { url } = await githubSetup.authorize!.run((await getAgentIntegration(id))!, {}, context)
  fetchMock.mockResolvedValueOnce(Response.json({ id: 789, app_id: 123, account: { id: 2, login: 'team' }, suspended_at: null, permissions: { contents: 'write', issues: 'write', pull_requests: 'write' } }))
  expect(await install(new URL(url).searchParams.get('state')!, '789')).toEqual({ integrationId: id })
  expect((await readGitHubIntegration(id)).config.installation?.id).toBe(789)
})
