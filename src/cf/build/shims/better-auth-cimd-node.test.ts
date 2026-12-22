import { afterEach, describe, expect, it, vi } from 'vitest'
import * as nodeModule from '@better-auth/cimd/node'
import { workerFetch } from '../../lib/worker-fetch'
import * as shim from './better-auth-cimd-node'
import { fetchClientMetadataResource } from './better-auth-cimd-node'

const DOCUMENT_URL = 'https://client.example.com/oauth/client.json'

afterEach(() => {
  vi.unstubAllGlobals()
})

function stubFetch(respond: (request: Request) => Response | Promise<Response>) {
  const calls: Request[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    calls.push(request)
    return respond(request)
  }))
  return calls
}

describe('the @better-auth/cimd/node shim', () => {
  it('exports what the module it replaces exports', () => {
    expect(Object.keys(shim).sort()).toEqual(Object.keys(nodeModule).sort())
  })

  it('fetches a public https document with the caller\'s headers', async () => {
    const calls = stubFetch(() => Response.json({ client_id: DOCUMENT_URL }))
    const response = await fetchClientMetadataResource(DOCUMENT_URL, { headers: { Accept: 'application/json', 'If-None-Match': '"v1"' } })
    expect(await response.json()).toEqual({ client_id: DOCUMENT_URL })
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(DOCUMENT_URL)
    expect(calls[0].method).toBe('GET')
    expect(calls[0].headers.get('accept')).toBe('application/json')
    expect(calls[0].headers.get('if-none-match')).toBe('"v1"')
  })

  it('never follows a redirect, whatever the caller asked for', async () => {
    const calls = stubFetch(() => new Response(null, { status: 302, headers: { location: 'https://10.0.0.5/client.json' } }))
    const response = await fetchClientMetadataResource(DOCUMENT_URL, { redirect: 'follow' })
    expect(calls).toHaveLength(1)
    expect(calls[0].redirect).toBe('manual')
    expect(response.status).toBe(302)
  })

  it('refuses http and any host that is not public, without a request', async () => {
    const calls = stubFetch(() => Response.json({}))
    for (const url of [
      'http://client.example.com/client.json',
      'https://127.0.0.1/client.json',
      'https://10.0.0.5/client.json',
      'https://192.168.1.1/client.json',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/client.json',
      'https://[fd00::1]/client.json',
      'https://[::ffff:127.0.0.1]/client.json',
      'https://localhost/client.json',
      'https://tenant.localhost/client.json',
      'https://metadata.google.internal/client.json',
    ]) {
      await expect(fetchClientMetadataResource(url), url).rejects.toThrow(TypeError)
    }
    expect(calls).toHaveLength(0)
  })

  it('refuses a URL with credentials, without a request', async () => {
    const calls = stubFetch(() => Response.json({}))
    // Built here, not written out: a literal URL with a password in it trips the repository's secret scan.
    const withCredentials = (username: string, password: string) => Object.assign(new URL(DOCUMENT_URL), { username, password }).href
    await expect(fetchClientMetadataResource(withCredentials('someone', 'example'))).rejects.toThrow(TypeError)
    await expect(fetchClientMetadataResource(withCredentials('someone', ''))).rejects.toThrow(TypeError)
    expect(calls).toHaveLength(0)
  })

  it('sends only the caller\'s headers and a user agent that does not name the release', async () => {
    const sent: Headers[] = []
    // As on a deployment: the Worker's fetch adds `Gamut/<version>` to a request without a user agent.
    vi.stubGlobal('fetch', workerFetch(async (input, init) => {
      sent.push(new Request(input, init).headers)
      return Response.json({})
    }))
    await fetchClientMetadataResource(DOCUMENT_URL, { headers: { Accept: 'application/json' } })
    expect(Object.fromEntries(sent[0])).toEqual({ accept: 'application/json', 'user-agent': 'Gamut' })
  })

  it('refuses any method but GET and HEAD', async () => {
    const calls = stubFetch(() => Response.json({}))
    await expect(fetchClientMetadataResource(DOCUMENT_URL, { method: 'POST', body: '{}' })).rejects.toThrow(TypeError)
    expect(calls).toHaveLength(0)
  })

  it('passes the caller\'s abort signal on, so the plugin\'s timeout ends the request', async () => {
    const calls = stubFetch(() => Response.json({}))
    const controller = new AbortController()
    await fetchClientMetadataResource(DOCUMENT_URL, { signal: controller.signal })
    expect(calls[0].signal.aborted).toBe(false)
    controller.abort()
    expect(calls[0].signal.aborted).toBe(true)
  })

  it('lets a failed request reject, for the plugin to report as a fetch failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('network connection lost') }))
    await expect(fetchClientMetadataResource(DOCUMENT_URL)).rejects.toThrow('network connection lost')
  })
})
