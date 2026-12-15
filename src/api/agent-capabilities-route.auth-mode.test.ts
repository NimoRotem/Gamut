import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { backgroundSettled } from '@shared/lib/background'

// src/api/index.ts reads the mode once, when it is imported.
vi.hoisted(() => { process.env.AUTH_MODE = 'true' })

let handle: TestDatabase
vi.mock('@shared/lib/db', () => ({ get db() { return handle.db } }))

import app from './index'

beforeAll(async () => {
  handle = await createTestDatabase()
})

afterAll(async () => {
  await backgroundSettled()
  await handle.close()
  delete process.env.AUTH_MODE
})

describe('/api/agents/:id/capabilities in auth mode', () => {
  it('is behind the session, like the rest of the agent router', async () => {
    expect((await app.request('/api/agents/helper/capabilities')).status).toBe(401)
    const res = await app.request('/api/agents/helper/capabilities', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workflows: 'allow' }),
    })
    expect(res.status).toBe(401)
  })
})
