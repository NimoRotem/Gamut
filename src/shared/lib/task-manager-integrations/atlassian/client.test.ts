// @libsql-must-pass
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createTestDatabase, type TestDatabase } from '../../db/testing/create-test-database'
import type { AppDatabase } from '../../db/drivers/types'
let handle: TestDatabase
let testDb: AppDatabase
vi.mock('../../db', () => ({ get db() { return testDb } }))
vi.mock('../../error-reporting', () => ({ captureException: vi.fn() }))
import { createAgentIntegration, updateAgentIntegration } from '../../services/agent-integration-service'
import { AtlassianClient } from './client'
import { configured } from './test-fixtures'
import { readAtlassianIntegration, updateAtlassianConfig } from './store'
let id: string
let client: AtlassianClient
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>
const token = (expires_in = 3600) => Response.json({ access_token: 'access', expires_in })
beforeEach(async () => {
  handle = await createTestDatabase(); testDb = handle.db
  id = await createAgentIntegration({ agentSlug: 'agent', provider: 'atlassian', config: configured })
  client = new AtlassianClient(id)
  fetchMock = vi.fn<typeof fetch>(async () => token()); vi.stubGlobal('fetch', fetchMock)
})
afterEach(async () => { await handle.close(); vi.unstubAllGlobals(); vi.restoreAllMocks() })
it('coalesces mints, sends JSON client credentials and reuses a valid token', async () => {
  expect(await Promise.all([client.authorization(), new AtlassianClient(id).authorization()])).toEqual(['access', 'access'])
  await client.authorization()
  expect(fetchMock).toHaveBeenCalledOnce()
  expect(fetchMock).toHaveBeenCalledWith('https://auth.atlassian.com/oauth/token', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ grant_type: 'client_credentials', client_id: 'client', client_secret: 'client-secret' }),
    headers: expect.objectContaining({ 'Content-Type': 'application/json' }),
  }))
})
it('re-mints before expiry', async () => {
  fetchMock.mockResolvedValueOnce(token(59))
  await client.authorization(); await client.authorization(); await client.authorization()
  expect(fetchMock).toHaveBeenCalledTimes(2)
})
it.each([401, 500])('requires a person only for a revoked mint (%s)', async status => {
  fetchMock.mockResolvedValueOnce(new Response('', { status }))
  await expect(client.authorization()).rejects.toThrow(`(${status})`)
  const latest = await readAtlassianIntegration(id)
  expect(latest.row.status).toBe(status === 401 ? 'disconnected' : 'active')
  expect(!!latest.config.authorizationError).toBe(status === 401)
})
it('does not pause when REST succeeds with the replacement token', async () => {
  await client.authorization()
  fetchMock.mockResolvedValueOnce(new Response('', { status: 401 })).mockResolvedValueOnce(token()).mockResolvedValueOnce(Response.json({ ok: true }))
  expect(await client.request('/2/issue/AT-1', z.object({ ok: z.boolean() }))).toEqual({ ok: true })
  expect((await readAtlassianIntegration(id)).row.status).toBe('active')
})
it.each(['paused', 'replaced'] as const)('rejects a mint completed after authorization was %s', async change => {
  let finish!: (response: Response) => void
  fetchMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const pending = client.authorization()
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
  if (change === 'paused') await updateAgentIntegration(id, { status: 'paused' })
  else await updateAtlassianConfig(id, config => ({ ...config, authorizationVersion: 'v2' }))
  finish(token())
  await expect(pending).rejects.toThrow('changed')
})
it('does not revoke new credentials when an old mint fails', async () => {
  let finish!: (response: Response) => void
  fetchMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const pending = client.authorization()
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
  await updateAtlassianConfig(id, config => ({ ...config, authorizationVersion: 'v2' }))
  finish(new Response('', { status: 401 }))
  await expect(pending).rejects.toThrow()
  expect((await readAtlassianIntegration(id)).config.authorizationError).toBeUndefined()
})
