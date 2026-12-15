import { Hono } from 'hono'
import { Authenticated, IsAdmin } from '../middleware/auth'
import { isAuthMode } from '@shared/lib/auth/mode'
import { listAgents } from '@shared/lib/services/agent-service'

const adminAgentsRouter = new Hono()
adminAgentsRouter.use('*', Authenticated(), IsAdmin())

// GET /api/admin/agents - Every agent in the workspace.
adminAgentsRouter.get('/', async (c) => {
  if (!isAuthMode()) return c.notFound()
  return c.json((await listAgents()).map(({ slug, name, avatar }) => ({ slug, name, avatar })))
})

export default adminAgentsRouter
