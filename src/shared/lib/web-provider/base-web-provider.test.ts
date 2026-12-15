import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, expect, it, vi } from 'vitest'
import { BaseWebProvider } from './base-web-provider'

class TestProvider extends BaseWebProvider {
  readonly id = 'exa' as const
  readonly name = 'Vendor'
  async validateKey() { return { valid: true } }
  get(url: string, deadline?: number) { return this.fetchJson(url, {}, undefined, deadline) }
}

let server: Server | undefined
afterEach(() => {
  server?.closeAllConnections()
  server?.close()
})

async function serve(listener: RequestListener) {
  const handler = vi.fn(listener)
  server = createServer(handler)
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  return { handler, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` }
}

it.each([
  ['never answers', () => {}],
  ['stalls in the middle of the body', (_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.write('{"a":') }],
] satisfies Array<[string, RequestListener]>)('ends at the deadline, with no retry, when the vendor %s', async (_name, listener) => {
  const { handler, url } = await serve(listener)
  const started = Date.now()
  await expect(new TestProvider().get(url, started + 200)).rejects.toThrow('Vendor did not answer in time')
  expect(Date.now() - started).toBeLessThan(2_000)
  expect(handler).toHaveBeenCalledTimes(1)
})

it('still retries a transient failure while there is time left', async () => {
  const { handler, url } = await serve((_req, res) => {
    res.writeHead(handler.mock.calls.length === 1 ? 503 : 200, { 'Content-Type': 'application/json' }).end('{"ok":true}')
  })
  expect(await new TestProvider().get(url, Date.now() + 10_000)).toEqual({ ok: true })
  expect(handler).toHaveBeenCalledTimes(2)
})
