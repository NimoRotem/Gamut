// @libsql-must-pass
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../../db/testing/create-test-database'
import type { AppDatabase } from '../../db/drivers/types'
let handle: TestDatabase
let testDb: AppDatabase
vi.mock('../../db', () => ({ get db() { return testDb } }))
vi.mock('../../error-reporting', () => ({ captureException: vi.fn() }))
vi.mock('../../mcp/discover-tools', async original => ({ ...await original<object>(), discoverTools: vi.fn() }))
vi.mock('../../services/connection-sync-service', () => ({ syncRemoteMcpAgents: vi.fn() }))
import { createAgentIntegration, getAgentIntegration, updateAgentIntegration } from '../../services/agent-integration-service'
import { discoverTools, McpDiscoveryError } from '../../mcp/discover-tools'
import { syncRemoteMcpAgents } from '../../services/connection-sync-service'
import { atlassianMcpConnection, checkAtlassianMcp } from './mcp'
import { updateAtlassianConfig, readAtlassianIntegration } from './store'
import { configured } from './test-fixtures'
let id: string
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>
beforeEach(async () => {
  handle = await createTestDatabase(); testDb = handle.db
  id = await createAgentIntegration({ agentSlug: 'agent', provider: 'atlassian', config: configured })
  fetchMock = vi.fn<typeof fetch>(async () => Response.json({ access_token: 'access', expires_in: 3600 })); vi.stubGlobal('fetch', fetchMock)
})
afterEach(async () => { await handle.close(); vi.unstubAllGlobals() })
it('projects discovered tools with the service identity and renews rejected tokens', async () => {
  const connection = atlassianMcpConnection((await getAgentIntegration(id))!)
  expect(connection).toMatchObject({ url: 'https://mcp.atlassian.com/v2/mcp', identity: { name: 'Agent', workspace: configured.site }, tools: configured.mcp.tools })
  expect(await connection.authorization()).toBe('access')
  await connection.authRequired()
  expect(fetchMock).toHaveBeenCalledTimes(2)
  await connection.reportHealth(false)
  expect((await readAtlassianIntegration(id)).config.mcp.available).toBe(false)
  expect((await readAtlassianIntegration(id)).row.status).toBe('active')
})
it('closes stale or paused MCP projections and ignores stale health reports', async () => {
  const connection = atlassianMcpConnection((await getAgentIntegration(id))!)
  await updateAgentIntegration(id, { status: 'paused' })
  await expect(connection.authorization()).rejects.toThrow('not active')
  await updateAtlassianConfig(id, config => ({ ...config, authorizationVersion: 'v2' }))
  await expect(connection.authorization()).rejects.toThrow('changed')
  await connection.reportHealth(false)
  expect((await readAtlassianIntegration(id)).config.mcp.available).toBe(true)
  expect(fetchMock).not.toHaveBeenCalled()
})
it('rediscovers stale tools on connect and marks MCP unavailable when discovery fails', async () => {
  await checkAtlassianMcp(id)
  expect(discoverTools).not.toHaveBeenCalled()
  await updateAtlassianConfig(id, config => ({ ...config, mcp: { ...config.mcp, checkedAt: 0 } }))
  vi.mocked(discoverTools).mockResolvedValueOnce([{ name: 'getJiraIssue' }, { name: 'createConfluencePage' }])
  await checkAtlassianMcp(id)
  expect((await readAtlassianIntegration(id)).config.mcp.tools.map(tool => tool.name)).toEqual(['getJiraIssue', 'createConfluencePage'])
  expect(syncRemoteMcpAgents).toHaveBeenCalledExactlyOnceWith(['agent'])
  await updateAtlassianConfig(id, config => ({ ...config, mcp: { ...config.mcp, checkedAt: 0 } }))
  vi.mocked(discoverTools).mockRejectedValueOnce(new McpDiscoveryError('Tools list failed: 503', 503))
  await expect(checkAtlassianMcp(id)).resolves.toBe(false)
  expect((await readAtlassianIntegration(id)).config.mcp.available).toBe(false)
  await updateAtlassianConfig(id, config => ({ ...config, mcp: { ...config.mcp, checkedAt: 0 } }))
  vi.mocked(discoverTools).mockRejectedValueOnce(new McpDiscoveryError('Tools list failed: 401', 401))
  await updateAtlassianConfig(id, config => ({ ...config, mcp: { ...config.mcp, available: true, checkedAt: 0 } }))
  fetchMock.mockResolvedValueOnce(new Response('', { status: 503 }))
  await expect(checkAtlassianMcp(id)).rejects.toThrow()
  await updateAtlassianConfig(id, config => ({ ...config, mcp: { ...config.mcp, checkedAt: 0 } }))
  vi.mocked(discoverTools).mockResolvedValueOnce([])
  await expect(checkAtlassianMcp(id)).resolves.toBe(false)
  expect((await readAtlassianIntegration(id)).config.mcp.tools).toHaveLength(2)
})
it('reports the tools unavailable while Rovo withholds the Jira reply tool', async () => {
  await updateAtlassianConfig(id, config => ({ ...config, mcp: { ...config.mcp, checkedAt: 0 } }))
  vi.mocked(discoverTools).mockResolvedValueOnce([{ name: 'getJiraIssue' }, { name: 'getConfluenceContent' }])
  await expect(checkAtlassianMcp(id)).resolves.toBe(false)
  expect((await readAtlassianIntegration(id)).config.mcp.available).toBe(false)
  // Another MCP call succeeding does not bring the missing reply tool back.
  const { row } = await readAtlassianIntegration(id)
  await atlassianMcpConnection(row).reportHealth(true)
  expect((await readAtlassianIntegration(id)).config.mcp.available).toBe(false)
  vi.mocked(discoverTools).mockResolvedValueOnce(configured.mcp.tools)
  await expect(checkAtlassianMcp(id)).resolves.toBe(true)
})
