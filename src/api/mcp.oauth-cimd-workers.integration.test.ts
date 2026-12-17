// @libsql-must-pass
/**
 * A Client ID Metadata Document client on a Cloudflare deployment. There the
 * build bundles a shim in place of `@better-auth/cimd/node` (wrangler `alias`,
 * src/cf/build/shims/better-auth-cimd-node.ts): Workers cannot run the Node
 * transport. This file swaps the module the same way and runs the whole
 * flow through the real plugin, with a stand-in for the Worker's `fetch`.
 * mcp.oauth-cimd.integration.test.ts is the same flow on the Node transport.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { decodeJwt } from 'jose'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { backgroundSettled } from '@shared/lib/background'

const BASE = 'http://localhost:47891'
const CLIENT_ID = 'https://workers-client.gamut-e2e.dev/client.json'
vi.hoisted(() => {
  process.env.AUTH_MODE = 'true'
  process.env.TRUSTED_ORIGINS = 'http://localhost:47891'
  process.env.BETTER_AUTH_SECRET = 'mcp-oauth-cimd-workers-secret-0123456789abcdef0123456789'
  process.env.AUTH_PROVIDERS_JSON = '[]'
})

let handle: TestDatabase
vi.mock('@shared/lib/db', () => ({ get db() { return handle.db } }))
vi.mock('@better-auth/cimd/node', () => import('@/cf/build/shims/better-auth-cimd-node'))

import app from './index'
import { setMcpServerEnabled } from '@shared/lib/mcp-server/mcp-server-settings'
import { mutateSettings } from '@shared/lib/config/settings'
import { resetAuth } from '@shared/lib/auth'
import * as flow from '@shared/lib/mcp-server/oauth/testing/oauth-flow'

const options: flow.FlowOptions = { base: BASE, fetch: async (path, init) => app.request(`${BASE}${path}`, init) }
const requests: Request[] = []
let answer: () => Response

beforeAll(async () => {
  const realFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    // eslint-disable-next-line local-rules/no-unhandled-throwing-builtins -- a Request's URL always parses
    if (new URL(request.url).host !== new URL(CLIENT_ID).host) return realFetch(input, init)
    requests.push(request)
    return answer()
  })
  handle = await createTestDatabase()
  resetAuth()
  await mutateSettings((draft) => { draft.auth = { ...draft.auth, signupMode: 'open', requireAdminApproval: false } })
  await setMcpServerEnabled(true)
})

afterAll(async () => {
  await backgroundSettled()
  await handle.close()
  resetAuth()
  vi.unstubAllGlobals()
})

describe('a client ID metadata document client, fetched by the Workers shim', () => {
  it('is fetched without following redirects, and connects', async () => {
    answer = () => Response.json({
      client_id: CLIENT_ID,
      client_name: 'Workers Document Client',
      redirect_uris: [flow.TEST_REDIRECT_URI],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    })
    const person = await flow.signUp(options, 'cimd-workers-person@example.com')
    const tokens = await flow.connectClient(options, person.cookie, CLIENT_ID)
    expect(decodeJwt(tokens.access_token).azp).toBe(CLIENT_ID)
    expect(requests.length).toBeGreaterThan(0)
    expect(requests.every((request) => request.redirect === 'manual' && request.method === 'GET')).toBe(true)
  })

  it('refuses a client whose document answers with a redirect or an error, as Cloudflare answers for a private address', async () => {
    const person = await flow.signIn(options, 'cimd-workers-person@example.com')
    for (const [path, response] of [
      ['/moved.json', () => new Response(null, { status: 302, headers: { location: 'https://10.0.0.5/client.json' } })],
      ['/private.json', () => new Response('error code: 1016', { status: 530 })],
    ] as const) {
      answer = response
      const before = requests.length
      const refused = await flow.authorize(options, person, { clientId: `https://workers-client.gamut-e2e.dev${path}` })
      // One request to the named URL and no other: the redirect was not followed.
      expect(requests.length, path).toBe(before + 1)
      expect(refused.headers.get('location') ?? '', path).not.toMatch(/^\/oauth\/consent/)
      expect(refused.headers.get('location') ?? '', path).not.toContain('code=')
    }
  })
})
