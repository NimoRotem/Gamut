import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
const { token, proxy, tool, resolveAuth, AUTH } = vi.hoisted(() => ({
  token: vi.fn(), proxy: vi.fn(), tool: vi.fn(), resolveAuth: vi.fn(),
  /** What a settings read resolves the Composio credentials to. */
  AUTH: { localApiKey: 'local-key', platformToken: null, userId: 'user' },
}))
vi.mock('@shared/lib/composio/client', () => ({
  getConnectionToken: token, proxyExecute: proxy, driveDownloadLink: tool,
  resolveComposioAuth: resolveAuth,
  composioAuthFrom: () => ({ localApiKey: 'from-settings', platformToken: null, userId: null }),
  ComposioApiError: class extends Error {
    constructor(message: string, readonly statusCode: number) { super(message) }
  },
  ComposioRedactedTokenError: class extends Error {
    constructor(message: string, _details?: unknown, readonly userId?: string) { super(message) }
  },
}))
import { ComposioApiError, ComposioRedactedTokenError } from '@shared/lib/composio/client'
import { ComposioAccountProvider } from './composio-account-provider'

const base = {
  providerConnectionId: 'connection', toolkitSlug: 'dropbox',
  targetUrl: 'https://content.dropboxapi.com/2/files/upload', method: 'POST',
}

beforeEach(() => {
  vi.resetAllMocks()
  token.mockRejectedValue(new ComposioRedactedTokenError('Token is managed by Composio'))
  proxy.mockResolvedValue({ status: 200, data: { ok: true }, headers: {} })
  resolveAuth.mockResolvedValue(AUTH)
})
afterEach(() => { vi.unstubAllGlobals() })

describe('Composio binary transport', () => {
  it.each(['application/octet-stream', 'image/png'])('lets binary_body supply the only upstream Content-Type for %s', async contentType => {
    const provider = new ComposioAccountProvider()
    const bytes = new Uint8Array([0, 255, 128, 10]).buffer
    const headers = new Headers({ 'Content-Type': contentType, 'Dropbox-API-Arg': '{"path":"/test.bin","mode":"add"}' })
    for (let i = 0; i < 2; i++) {
      expect((await provider.makeApiCall({ ...base, headers, body: bytes })).status).toBe(200)
      expect(proxy).toHaveBeenLastCalledWith({
        endpoint: base.targetUrl, method: 'POST', connectedAccountId: 'connection',
        parameters: [{ name: 'dropbox-api-arg', value: headers.get('Dropbox-API-Arg'), type: 'header' }],
        binaryBody: { base64: Buffer.from(bytes).toString('base64'), content_type: contentType },
      }, AUTH)
    }
    // A retry must see the original headers and take the same binary path.
    expect(headers.get('Content-Type')).toBe(contentType)
    expect(token).toHaveBeenCalledOnce()
  })

  it('preserves explicit JSON headers and object bodies on RPC requests', async () => {
    await new ComposioAccountProvider().makeApiCall({ ...base,
      headers: new Headers({ 'Content-Type': 'application/json' }), body: new TextEncoder().encode('{"path":"/Team"}').buffer,
    })
    expect(proxy).toHaveBeenCalledWith(expect.objectContaining({
      body: { path: '/Team' }, parameters: [{ name: 'content-type', value: 'application/json', type: 'header' }],
    }), AUTH)
    expect(proxy.mock.calls[0][0].binaryBody).toBeUndefined()
  })

  it('retains the explicit content type for empty uploads and session commits without binary_body', async () => {
    await new ComposioAccountProvider().makeApiCall({ ...base,
      headers: new Headers({ 'Content-Type': 'application/octet-stream' }), body: new ArrayBuffer(0),
    })
    expect(proxy).toHaveBeenCalledWith(expect.objectContaining({
      parameters: [{ name: 'content-type', value: 'application/octet-stream', type: 'header' }],
    }), AUTH)
    expect(proxy.mock.calls[0][0].binaryBody).toBeUndefined()
  })

  it('sends a Drive upload session PUT straight to the link without credentials when the token is hidden', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('{"id":"f"}', { status: 200, headers: { 'Content-Encoding': 'gzip' } }))
    vi.stubGlobal('fetch', fetch)
    const link = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc'
    const bytes = new Uint8Array(1024 * 1024).buffer
    const call = { ...base, toolkitSlug: 'googledrive', method: 'PUT', body: bytes,
      headers: new Headers({ Authorization: 'Bearer agent-proxy-token', Cookie: 'a=b', Expect: '100-continue', 'Content-Type': 'application/octet-stream', 'Content-Range': 'bytes 0-1048575/1048576' }) }
    const response = await new ComposioAccountProvider().makeApiCall({ ...call, targetUrl: link })
    expect(proxy).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledWith(link, expect.objectContaining({ body: bytes, redirect: 'manual' }))
    expect(fetch.mock.calls[0][1]!.headers).toEqual(new Headers({ 'Content-Type': 'application/octet-stream', 'Content-Range': 'bytes 0-1048575/1048576' }))
    expect(response.headers.has('content-encoding')).toBe(false)
  })

  it.each([
    ['no upload_id', { targetUrl: 'https://www.googleapis.com/upload/drive/v3/files/x?uploadType=media' }],
    ['an empty upload_id', { targetUrl: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=' }],
    ['a POST', { method: 'POST' }],
    ['a path outside Drive uploads', { targetUrl: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=abc' }],
    ['another host', { targetUrl: 'https://drive.example.com/upload/drive/v3/files?upload_id=abc' }],
    ['another toolkit', { toolkitSlug: 'gmail' }],
  ])('keeps a hidden-token request with %s on the Composio proxy', async (_case, change) => {
    vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>())
    await new ComposioAccountProvider().makeApiCall({ ...base, toolkitSlug: 'googledrive', method: 'PUT',
      targetUrl: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc',
      headers: new Headers({ 'Content-Type': 'application/octet-stream' }), body: new Uint8Array(4).buffer, ...change })
    expect(proxy).toHaveBeenCalledOnce()
  })

  it('keeps Content-Type and raw bytes on the direct-token transport', async () => {
    token.mockResolvedValue({ accessToken: 'test-token' })
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('ok'))
    vi.stubGlobal('fetch', fetch)
    const bytes = new Uint8Array([0, 255, 128]).buffer
    await new ComposioAccountProvider().makeApiCall({ ...base, headers: new Headers({ 'Content-Type': 'application/octet-stream' }), body: bytes })
    expect(proxy).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledWith(base.targetUrl, expect.objectContaining({ body: bytes }))
    expect(fetch.mock.calls[0][1]!.headers).toEqual(new Headers({
      'Content-Type': 'application/octet-stream', Authorization: 'Bearer test-token',
    }))
  })

  it('keeps the token, cookies and redirects on a Drive upload session when the token is available', async () => {
    token.mockResolvedValue({ accessToken: 'test-token' })
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 308 }))
    vi.stubGlobal('fetch', fetch)
    await new ComposioAccountProvider().makeApiCall({ ...base, toolkitSlug: 'googledrive', method: 'PUT',
      targetUrl: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc',
      headers: new Headers({ Cookie: 'a=b' }), body: new Uint8Array(4).buffer })
    expect(fetch.mock.calls[0][1]).toMatchObject({ redirect: 'follow' })
    expect(fetch.mock.calls[0][1]!.headers).toEqual(new Headers({ Cookie: 'a=b', Authorization: 'Bearer test-token' }))
  })
})

describe('Composio credentials for one proxied request', () => {
  it('reads the credentials once for the token lookup and the forward', async () => {
    await new ComposioAccountProvider().makeApiCall({ ...base, headers: new Headers(), body: null })
    expect(resolveAuth).toHaveBeenCalledOnce()
    expect(token).toHaveBeenCalledWith('connection', AUTH)
    expect(proxy).toHaveBeenCalledWith(expect.anything(), AUTH)
  })

  it('reads nothing when the token it cached goes straight to the upstream', async () => {
    token.mockResolvedValue({ accessToken: 'test-token' })
    vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('ok')))
    const provider = new ComposioAccountProvider()
    await provider.makeApiCall({ ...base, headers: new Headers(), body: null })
    resolveAuth.mockClear()
    await provider.makeApiCall({ ...base, headers: new Headers(), body: null })
    expect(resolveAuth).not.toHaveBeenCalled()
  })

  it('uses the credentials the request took instead of reading settings', async () => {
    const provider = new ComposioAccountProvider()
    const credentials = provider.credentialsFrom({})
    await provider.getConnection('connection', 'dropbox', credentials).catch(() => undefined)
    await provider.makeApiCall({ ...base, headers: new Headers(), body: null, credentials })
    expect(resolveAuth).not.toHaveBeenCalled()
    const taken = { localApiKey: 'from-settings', platformToken: null, userId: null }
    expect(token).toHaveBeenCalledWith('connection', taken)
    expect(proxy).toHaveBeenCalledWith(expect.anything(), taken)
  })
})

describe('Composio token reads', () => {
  const call = { ...base, method: 'GET', headers: new Headers(), body: null }

  it('shares one token fetch between calls that miss the cache together', async () => {
    token.mockResolvedValue({ accessToken: 'shared-token' })
    vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response('ok')))
    const provider = new ComposioAccountProvider()

    await Promise.all([provider.makeApiCall(call), provider.makeApiCall(call), provider.makeApiCall(call)])

    expect(token).toHaveBeenCalledOnce()
  })

  it('shares one redacted-token answer and uses the Composio proxy for all calls', async () => {
    const provider = new ComposioAccountProvider()

    await Promise.all([provider.makeApiCall(call), provider.makeApiCall(call)])

    expect(token).toHaveBeenCalledOnce()
    expect(proxy).toHaveBeenCalledTimes(2)
  })

  it('fetches again after a shared fetch fails', async () => {
    token.mockRejectedValueOnce(new Error('No access token: the connected account is EXPIRED'))
    token.mockResolvedValue({ accessToken: 'token-after-reconnect' })
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response('ok'))
    vi.stubGlobal('fetch', fetch)
    const provider = new ComposioAccountProvider()

    await expect(provider.makeApiCall(call)).rejects.toThrow('EXPIRED')
    expect(fetch).not.toHaveBeenCalled()
    expect((await provider.makeApiCall(call)).status).toBe(200)
    expect(token).toHaveBeenCalledTimes(2)
  })
})

describe('Composio Google Drive file downloads', () => {
  const download = { ...base, toolkitSlug: 'googledrive', method: 'GET', body: null,
    targetUrl: 'https://www.googleapis.com/drive/v3/files/file_1?alt=media&supportsAllDrives=true' }
  const decodedJson = { status: 206, data: { a: 1 }, headers: { 'content-type': 'application/json' } }
  const linked = 'https://r2.example/file_1'
  const rangeRead = (fetch = vi.fn<typeof globalThis.fetch>()) => {
    vi.stubGlobal('fetch', fetch)
    return new ComposioAccountProvider().makeApiCall({ ...download, headers: new Headers({ Range: 'bytes=0-9' }) })
  }

  it('fetches a decoded download again as the exact bytes of the requested range', async () => {
    token.mockRejectedValue(new ComposioRedactedTokenError('hidden', undefined, 'connection-user'))
    proxy.mockResolvedValue(decodedJson)
    tool.mockResolvedValue(linked)
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response('{ "a": 1 }', { status: 206, headers: { 'Content-Range': 'bytes 0-9/10', 'Content-Type': 'binary/octet-stream' } }))

    const response = await rangeRead(fetch)

    expect(tool).toHaveBeenCalledWith('connection', 'file_1', 'connection-user', AUTH)
    expect(fetch).toHaveBeenCalledWith('https://r2.example/file_1', { headers: { Range: 'bytes=0-9' } })
    expect(response.status).toBe(206)
    expect(response.headers.get('Content-Range')).toBe('bytes 0-9/10')
    expect(response.headers.get('Content-Type')).toBe('application/json')
    expect(await response.text()).toBe('{ "a": 1 }')
  })

  const proxyError = (slug: string) =>
    Object.assign(new ComposioApiError('refused', 400), { details: { error: { slug } } })

  it('fetches a text download Composio refused as too large from the tool', async () => {
    proxy.mockRejectedValue(proxyError('ExternalProxy_ResponseTooLarge'))
    tool.mockResolvedValue(linked)
    const response = await rangeRead(vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response('0123456789', { status: 206, headers: { 'Content-Range': 'bytes 0-9/20000000' } })))
    expect(response.status).toBe(206)
    expect(response.headers.get('Content-Type')).toBeNull()
    expect(await response.text()).toBe('0123456789')
  })

  it.each([
    ['a too-large refusal the tool cannot serve', 'ExternalProxy_ResponseTooLarge', 1],
    ['another proxy refusal', 'Other_Error', 0],
    ['the too-large marker on another status', 'ExternalProxy_ResponseTooLarge', 0, 403],
  ])('rethrows %s', async (_case, slug, calls, status = 400) => {
    const refused = Object.assign(proxyError(slug), { statusCode: status })
    proxy.mockRejectedValue(refused)
    tool.mockRejectedValue(new ComposioApiError('no', 404))
    await expect(rangeRead()).rejects.toBe(refused)
    expect(tool).toHaveBeenCalledTimes(calls)
  })

  it.each([
    ['text decoded without a change', 'h\u00e9llo', '6', 0],
    ['part of a JSON file', '{ "a"', '5', 0, 'application/json'],
    ['text with a replaced byte', 'caf\uFFFD', '6', 1],
    ['text missing its byte-order mark', 'a,b', '6', 1],
    ['text of unknown length', 'a,b', undefined, 1],
  ])('reads %s with the tool only when needed', async (_case, data, length, calls, type = 'text/plain') => {
    proxy.mockResolvedValue({ status: 206, data, headers: { 'content-type': type, ...(length && { 'content-length': length }) } })
    tool.mockResolvedValue(null)
    expect(await (await rangeRead()).text()).toBe(data)
    expect(tool).toHaveBeenCalledTimes(calls)
  })

  it('answers a passing tool failure after a too-large refusal with a retryable 503', async () => {
    proxy.mockRejectedValue(proxyError('ExternalProxy_ResponseTooLarge'))
    tool.mockRejectedValue(new ComposioApiError('down', 502))
    expect((await rangeRead()).status).toBe(503)
  })

  it('serves a binary reply as Composio linked it, without the tool', async () => {
    proxy.mockResolvedValue({ status: 200, data: null, headers: {}, binaryData: { url: 'https://r2.example/png', content_type: 'image/png', size: 3, expires_at: '' } })
    const response = await rangeRead(vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('png')))
    expect(await response.text()).toBe('png')
    expect(tool).not.toHaveBeenCalled()
  })

  it.each([
    ['a rate limit', () => tool.mockRejectedValue(new ComposioApiError('slow down', 429))],
    ['a timeout', () => tool.mockRejectedValue(new ComposioApiError('timed out', 408))],
    ['a Composio outage', () => tool.mockRejectedValue(new ComposioApiError('down', 502))],
    ['a network error', () => tool.mockRejectedValue(new TypeError('fetch failed'))],
    ['a failed link', () => tool.mockResolvedValue(linked)],
    ['an unreachable link', () => tool.mockResolvedValue(linked), new TypeError('fetch failed')],
  ])('answers %s with a retryable 503', async (_case, arrange, linkError?: Error) => {
    proxy.mockResolvedValue(decodedJson)
    arrange()
    const fetch = vi.fn<typeof globalThis.fetch>()
    if (linkError) fetch.mockRejectedValue(linkError)
    else fetch.mockResolvedValue(new Response('denied', { status: 403 }))
    const response = await rangeRead(fetch)
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBeNull()
  })

  it.each([
    ['a refusal', () => tool.mockRejectedValue(new ComposioApiError('no', 404))],
    ['a failure reported in a 2xx body', () => tool.mockResolvedValue(null)],
  ])('keeps the decoded reply on %s', async (_case, arrange) => {
    proxy.mockResolvedValue(decodedJson)
    arrange()
    const response = await rangeRead()
    expect(response.status).toBe(206)
    expect(await response.json()).toEqual({ a: 1 })
  })

  it.each([
    ['a listing', { targetUrl: 'https://www.googleapis.com/drive/v3/files?q=x' }],
    ['a metadata read', { targetUrl: 'https://www.googleapis.com/drive/v3/files/file_1?fields=size' }],
    ['a Docs export', { targetUrl: 'https://www.googleapis.com/drive/v3/files/file_1/export?mimeType=text/plain' }],
    ['another toolkit', { toolkitSlug: 'gmail' }],
  ])('leaves %s on the proxy reply', async (_case, change) => {
    proxy.mockResolvedValue(decodedJson)
    vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>())
    await new ComposioAccountProvider().makeApiCall({ ...download, headers: new Headers(), ...change })
    expect(tool).not.toHaveBeenCalled()
  })

  it('leaves a Drive error on the proxy reply', async () => {
    proxy.mockResolvedValue({ status: 404, data: { error: { code: 404 } }, headers: {} })
    expect((await rangeRead()).status).toBe(404)
    expect(tool).not.toHaveBeenCalled()
  })
})
