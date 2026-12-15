import { describe, expect, it, vi } from 'vitest'
import { readJsonRpcResponse, rpcErrorToHttp, toolResultToHttp } from './tool-http'

const answer = (id: string) => JSON.stringify({ jsonrpc: '2.0', id, result: { ok: id } })

function stream(chunks: Array<string | Uint8Array>, { open = false, onCancel = () => {} } = {}): Response {
  const encoder = new TextEncoder()
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk)
      if (!open) controller.close()
    },
    cancel: onCancel,
  }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } })
}

describe('readJsonRpcResponse', () => {
  it('reads a JSON body, and only the answer to this request', async () => {
    expect((await readJsonRpcResponse(Response.json(JSON.parse(answer('a'))), 'a'))?.result).toEqual({ ok: 'a' })
    expect(await readJsonRpcResponse(Response.json(JSON.parse(answer('b'))), 'a')).toBeNull()
    expect(await readJsonRpcResponse(new Response('<html>'), 'a')).toBeNull()
  })

  it('stops at the answer when the server keeps the stream open', async () => {
    const onCancel = vi.fn()
    const progress = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} })
    const res = stream([`: ping\n\nevent: message\ndata: ${progress}\n\n`, `event: message\ndata: ${answer('a')}\n\n`], { open: true, onCancel })
    expect((await readJsonRpcResponse(res, 'a'))?.result).toEqual({ ok: 'a' })
    expect(onCancel).toHaveBeenCalled()
  })

  it.each([
    ['CRLF line ends', [`data: ${answer('a')}\r\n\r\n`]],
    ['no space after the colon', [`data:${answer('a')}\n\n`]],
    ['an answer over several data lines', ['data: {"jsonrpc":"2.0","id":"a",\ndata: "result":{"ok":"a"}}\n\n']],
    ['no blank line after the last event', [`data: ${answer('a')}`]],
    ['one byte at a time', [...new TextEncoder().encode(`data: ${answer('a')}\r\n\r\n`)].map((byte) => new Uint8Array([byte]))],
  ])('reads a stream with %s', async (_case, chunks) => {
    expect((await readJsonRpcResponse(stream(chunks), 'a'))?.result).toEqual({ ok: 'a' })
  })

  it('keeps a character split between two chunks', async () => {
    const bytes = new TextEncoder().encode(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 'a', result: '→' })}\n\n`)
    const middle = bytes.indexOf(0xe2) + 1
    expect((await readJsonRpcResponse(stream([bytes.slice(0, middle), bytes.slice(middle)]), 'a'))?.result).toBe('→')
  })

  it('is null when the stream ends without the answer', async () => {
    expect(await readJsonRpcResponse(stream([`data: ${answer('b')}\n\n`]), 'a')).toBeNull()
  })
})

describe('toolResultToHttp', () => {
  const text = (value: string) => ({ type: 'text', text: value })

  it.each([
    ['a structured result over its text', { content: [text('x')], structuredContent: { a: 1 } }, { a: 1 }],
    ['an empty structured result', { content: [], structuredContent: [] }, []],
    ['JSON text', { content: [text('[{"a":1}]')] }, [{ a: 1 }]],
    ['plain text', { content: [text('hello')] }, 'hello'],
    ['text that reads as a JSON scalar', { content: [text('true')] }, 'true'],
    ['text that is one large integer', { content: [text('12345678901234567890')] }, '12345678901234567890'],
    ['no content', { content: [] }, null],
    ['text next to an image', { content: [text('{"a":1}'), { type: 'image', data: 'AA==', mimeType: 'image/png' }] }, null],
  ])('data is the one value the tool returned: %s', (_case, result, data) => {
    expect(toolResultToHttp(result)).toEqual({ status: 200, body: { data, content: result.content } })
  })

  it('keeps a large integer in a structured result', async () => {
    const answer = await readJsonRpcResponse(new Response('{"jsonrpc":"2.0","id":"a","result":{"content":[],"structuredContent":{"id":-1234567890123456789,"n":0.1234567890123456}}}'), 'a')
    expect(JSON.stringify(toolResultToHttp(answer?.result).body.data)).toBe('{"id":-1234567890123456789,"n":0.1234567890123456}')
  })

  it('passes content blocks through whole', () => {
    const image = { type: 'image', data: 'AA==', mimeType: 'image/png', annotations: { audience: ['user'] } }
    expect(toolResultToHttp({ content: [image] }).body.content).toEqual([image])
  })

  it('a failed tool is a 422, and an unreadable result a 502', () => {
    expect(toolResultToHttp({ content: [text('a'), text('b')], isError: true })).toMatchObject({ status: 422, body: { error: 'tool_error', message: 'a\nb' } })
    expect(toolResultToHttp({ content: 'nope' }).status).toBe(502)
    expect(toolResultToHttp(undefined).status).toBe(502)
  })
})

it('rpcErrorToHttp: bad arguments are the caller’s error, the rest the server’s', () => {
  expect(rpcErrorToHttp({ code: -32602, message: 'id is required' })).toEqual({ status: 400, body: { error: 'invalid_params', message: 'id is required', code: -32602 } })
  expect(rpcErrorToHttp({ code: -32603, message: 'boom', data: { a: 1 } })).toMatchObject({ status: 502, body: { error: 'mcp_error', details: { a: 1 } } })
})
