import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono, type MiddlewareHandler } from 'hono'

vi.mock('@shared/lib/services/agent-service', () => ({
  listAgents: async () => [{ slug: 'sales', name: 'Sales Ops', avatar: { color: 'tonal-blue', shape: 'circle' }, createdAt: new Date() }],
}))
vi.mock('../middleware/auth', () => ({
  Authenticated: (): MiddlewareHandler => async (c, next) =>
    c.req.header('Test-User') ? next() : c.json({ error: 'Unauthorized' }, 401),
  IsAdmin: (): MiddlewareHandler => async (c, next) =>
    c.req.header('Test-User') === 'admin' ? next() : c.json({ error: 'Forbidden' }, 403),
}))

import routes from './admin-agents'

const app = new Hono().route('/api/admin/agents', routes)
const list = (as?: string) => app.request('/api/admin/agents', { headers: as ? { 'Test-User': as } : {} })

beforeEach(() => vi.stubEnv('AUTH_MODE', 'true'))
afterEach(() => vi.unstubAllEnvs())

describe('GET /api/admin/agents', () => {
  it('lists every agent with only its name, id and avatar', async () => {
    expect(await (await list('admin')).json()).toEqual([{ slug: 'sales', name: 'Sales Ops', avatar: { color: 'tonal-blue', shape: 'circle' } }])
  })

  it('is for admins only', async () => {
    expect((await list()).status).toBe(401)
    expect((await list('dana')).status).toBe(403)
  })

  it('does not exist without auth mode', async () => {
    vi.stubEnv('AUTH_MODE', 'false')
    expect((await list('admin')).status).toBe(404)
  })
})
