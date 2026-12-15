import { describe, it, expect, vi, beforeEach } from 'vitest'

const safeFetch = vi.hoisted(() => vi.fn<(url: string, init: RequestInit) => Promise<Response>>())
vi.mock('@shared/lib/mcp/mcp-safe-fetch', () => ({ mcpSafeFetch: safeFetch }))

import { discoverTools, parseMcpResponse } from './discover-tools'
import { normalizeCachedMcpTools } from './connection-schema'

type Sent = { method: string; body: Record<string, any> | null; headers: Headers }
const sent: Sent[] = []

function rpcResult(id: unknown, result: unknown, headers: Record<string, string> = {}) {
  return Response.json({ jsonrpc: '2.0', id, result }, { headers })
}

type Page = { tools: unknown[]; nextCursor?: string }

/** A classic (initialize) server with one session and paged tools/list; an array is indexed by the cursor. */
function classicServer(pages: Page[] | ((cursor: string | undefined) => Page)) {
  safeFetch.mockImplementation(async (_url, init) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null
    sent.push({ method: init.method ?? 'GET', body, headers: new Headers(init.headers) })
    if (init.method === 'DELETE') return new Response(null, { status: 204 })
    if (body.method === 'server/discover') return Response.json({ error: 'not found' }, { status: 404 })
    if (body.method === 'initialize') return rpcResult(body.id, { protocolVersion: '2025-06-18' }, { 'Mcp-Session-Id': 'session-1' })
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
    const cursor: string | undefined = body.params?.cursor
    return rpcResult(body.id, typeof pages === 'function' ? pages(cursor) : pages[cursor ? Number(cursor) : 0])
  })
}

beforeEach(() => {
  safeFetch.mockReset()
  sent.length = 0
})

describe('discoverTools (SUP-2029)', () => {
  it('follows nextCursor until the last page', async () => {
    classicServer([
      { tools: [{ name: 'a' }], nextCursor: '1' },
      { tools: [{ name: 'b' }], nextCursor: '2' },
      { tools: [{ name: 'c' }] },
    ])
    expect((await discoverTools('https://mcp.example.com/mcp')).map((tool) => tool.name)).toEqual(['a', 'b', 'c'])
    const lists = sent.filter((request) => request.body?.method === 'tools/list')
    expect(lists.map((request) => request.body?.params?.cursor)).toEqual([undefined, '1', '2'])
  })

  it('names the negotiated protocol version and the session on every request after initialize, then closes the session', async () => {
    classicServer([{ tools: [] }])
    await discoverTools('https://mcp.example.com/mcp')
    const afterInit = sent.slice(sent.findIndex((request) => request.body?.method === 'initialize') + 1)
    expect(afterInit.map((request) => request.body?.method ?? request.method)).toEqual(['notifications/initialized', 'tools/list', 'DELETE'])
    for (const request of afterInit) {
      expect(request.headers.get('MCP-Protocol-Version')).toBe('2025-06-18')
      expect(request.headers.get('Mcp-Session-Id')).toBe('session-1')
    }
  })

  it('closes the session even when listing fails', async () => {
    classicServer([])
    safeFetch.mockImplementationOnce(async () => Response.json({ error: 'nope' }, { status: 404 }))
      .mockImplementationOnce(async (_url, init) => {
        sent.push({ method: 'POST', body: JSON.parse(init.body as string), headers: new Headers(init.headers) })
        return rpcResult(1, { protocolVersion: '2025-06-18' }, { 'Mcp-Session-Id': 'session-1' })
      })
      .mockImplementationOnce(async () => new Response(null, { status: 202 }))
      .mockImplementationOnce(async () => new Response(null, { status: 500 }))
    await expect(discoverTools('https://mcp.example.com/mcp')).rejects.toThrow('Tools list failed: 500')
    expect(safeFetch.mock.calls.at(-1)![1].method).toBe('DELETE')
  })

  it('pages a 2026-07-28 server too, with the cursor in params', async () => {
    safeFetch.mockImplementation(async (_url, init) => {
      const body = JSON.parse(init.body as string)
      sent.push({ method: 'POST', body, headers: new Headers(init.headers) })
      if (body.method === 'server/discover') return rpcResult(body.id, { supportedVersions: ['2026-07-28'] })
      return rpcResult(body.id, body.params.cursor ? { tools: [{ name: 'b' }] } : { tools: [{ name: 'a' }], nextCursor: 'next' })
    })
    expect((await discoverTools('https://mcp.example.com/mcp')).map((tool) => tool.name)).toEqual(['a', 'b'])
    expect(sent.at(-1)!.body!.params).toMatchObject({ cursor: 'next', _meta: expect.any(Object) })
  })

  it('forwards an empty-string cursor as a cursor', async () => {
    classicServer((cursor) => cursor === undefined ? { tools: [{ name: 'a' }], nextCursor: '' } : { tools: [{ name: 'b' }] })
    expect((await discoverTools('https://mcp.example.com/mcp')).map((tool) => tool.name)).toEqual(['a', 'b'])
    const lists = sent.filter((request) => request.body?.method === 'tools/list')
    expect(lists.map((request) => request.body?.params)).toEqual([undefined, { cursor: '' }])
  })

  it('forwards an empty-string cursor to a 2026-07-28 server', async () => {
    safeFetch.mockImplementation(async (_url, init) => {
      const body = JSON.parse(init.body as string)
      sent.push({ method: 'POST', body, headers: new Headers(init.headers) })
      if (body.method === 'server/discover') return rpcResult(body.id, { supportedVersions: ['2026-07-28'] })
      return rpcResult(body.id, 'cursor' in body.params ? { tools: [{ name: 'b' }] } : { tools: [{ name: 'a' }], nextCursor: '' })
    })
    expect((await discoverTools('https://mcp.example.com/mcp')).map((tool) => tool.name)).toEqual(['a', 'b'])
    expect(sent.at(-1)!.body!.params.cursor).toBe('')
  })

  it('stops when a page repeats the previous one under the same cursor', async () => {
    classicServer(() => ({ tools: [{ name: 'a' }], nextCursor: 'same' }))
    expect((await discoverTools('https://mcp.example.com/mcp')).map((tool) => tool.name)).toEqual(['a'])
    expect(sent.filter((request) => request.body?.method === 'tools/list')).toHaveLength(2)
  })

  it('fails rather than return a partial list when the server pages past the cap', async () => {
    classicServer((cursor) => {
      const page = cursor === undefined ? 0 : Number(cursor)
      return { tools: [{ name: `tool-${page}` }], nextCursor: String(page + 1) }
    })
    await expect(discoverTools('https://mcp.example.com/mcp')).rejects.toThrow('Tools list was still paging after 100 pages')
    expect(sent.filter((request) => request.body?.method === 'tools/list')).toHaveLength(100)
    expect(sent.at(-1)!.method).toBe('DELETE')
  })
})

describe('parseMcpResponse (SUP-2029)', () => {
  it('returns the first response from a stream the server keeps open, skipping notifications and requests', async () => {
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n'))
        controller.enqueue(encoder.encode('data: {"jsonrpc":"2.0","id":7,"method":"elicitation/create"}\n\n'))
        controller.enqueue(encoder.encode('data: {"jsonrpc":"2.0","id":1,\ndata: "result":{"ok":true}}\n\n'))
        // Never closed.
      },
    })
    const response = new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    expect(await parseMcpResponse(response)).toEqual({ jsonrpc: '2.0', id: 1, result: { ok: true } })
  })

  it.each([
    ['CR', '\r'],
    ['LF', '\n'],
    ['CRLF', '\r\n'],
  ])('reads %s line endings without waiting for the stream to close', async (_name, eol) => {
    const body = `data: {"jsonrpc":"2.0","method":"notifications/progress"}${eol}${eol}data: {"jsonrpc":"2.0","id":1,"result":{}}${eol}${eol}`
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(body)) },
    })
    const response = new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    expect(await parseMcpResponse(response)).toEqual({ jsonrpc: '2.0', id: 1, result: {} })
  })

  it('treats a CRLF split across chunks as one line ending, then returns early and cancels the stream', async () => {
    const encoder = new TextEncoder()
    const cancel = vi.fn()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"jsonrpc":"2.0","id":1,\r'))
        controller.enqueue(encoder.encode('\ndata: "result":{"ok":true}}\r'))
        controller.enqueue(encoder.encode('\n\r'))
        controller.enqueue(encoder.encode('\n'))
        // Never closed.
      },
      cancel,
    })
    const response = new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    expect(await parseMcpResponse(response)).toEqual({ jsonrpc: '2.0', id: 1, result: { ok: true } })
    expect(cancel).toHaveBeenCalled()
  })

  it('reads a response whose last event has no trailing blank line', async () => {
    const response = new Response('data: {"jsonrpc":"2.0","id":1,"error":{"code":-1}}', { headers: { 'content-type': 'text/event-stream' } })
    expect(await parseMcpResponse(response)).toEqual({ jsonrpc: '2.0', id: 1, error: { code: -1 } })
  })

  it('fails when a finished stream holds no response', async () => {
    const response = new Response('data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n', { headers: { 'content-type': 'text/event-stream' } })
    await expect(parseMcpResponse(response)).rejects.toThrow('No valid JSON-RPC response found in SSE stream')
  })
})

describe('cached tools (SUP-2029)', () => {
  it('keep title, outputSchema and annotations, and drop malformed ones', () => {
    expect(normalizeCachedMcpTools([
      { name: 'search', title: 'Search', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
      { name: 'broken', outputSchema: 'nope', annotations: 3 },
    ])).toEqual([
      { name: 'search', title: 'Search', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
      { name: 'broken', inputSchema: { type: 'object', additionalProperties: true } },
    ])
  })
})
