import { afterEach, expect, it, vi } from 'vitest'
import { mcpProxyBaseUrl } from './mcp-proxy-env'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

it("is the agent's MCP proxy at the host address this container can reach", () => {
  // A cloud VM's address for the host, not the one the host knows itself by.
  expect(mcpProxyBaseUrl({ SUPERAGENT_HOST_API_URL: 'http://127.0.0.1:9412/api', SUPERAGENT_AGENT_SLUG: 'my-agent' }))
    .toBe('http://127.0.0.1:9412/api/mcp-proxy/my-agent')
  expect(mcpProxyBaseUrl({ SUPERAGENT_HOST_API_URL: 'http://host/api/', SUPERAGENT_AGENT_SLUG: 'a b' })).toBe('http://host/api/mcp-proxy/a%20b')
  expect(mcpProxyBaseUrl({ SUPERAGENT_AGENT_SLUG: 'my-agent' })).toBeUndefined()
  expect(mcpProxyBaseUrl({ SUPERAGENT_HOST_API_URL: 'http://host/api' })).toBeUndefined()
})

it('is set for the processes the server starts, over a value from elsewhere', async () => {
  vi.stubEnv('SUPERAGENT_HOST_API_URL', 'http://host/api')
  vi.stubEnv('SUPERAGENT_AGENT_SLUG', 'my-agent')
  vi.stubEnv('MCP_PROXY_BASE_URL', 'http://elsewhere')
  vi.resetModules()
  await import('./mcp-proxy-env')
  expect(process.env.MCP_PROXY_BASE_URL).toBe('http://host/api/mcp-proxy/my-agent')
})
