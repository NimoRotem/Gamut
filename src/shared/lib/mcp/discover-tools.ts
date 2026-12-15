import type { McpToolInfo } from './types'
import { mcpSafeFetch } from '@shared/lib/mcp/mcp-safe-fetch'

export class McpDiscoveryError extends Error {
  constructor(message: string, readonly status: number) { super(message); this.name = 'McpDiscoveryError' }
}

const STATELESS_PROTOCOL_VERSION = '2026-07-28'
const CLIENT_INFO = { name: 'Gamut', version: '1.0.0' }
/** UnsupportedProtocolVersionError: a 2026-07-28-era server naming, in `data.supported`, the versions it speaks. */
const UNSUPPORTED_PROTOCOL_VERSION = -32022

interface JsonRpcError { code?: number; message?: string; data?: unknown }
interface JsonRpcReply<T = unknown> { result?: T; error?: JsonRpcError }

/**
 * Parse an MCP response that may be JSON or SSE (text/event-stream). A stream
 * is read only until its first JSON-RPC response (a message with `result` or
 * `error`): a server may send notifications or requests before it, and may
 * keep the stream open after it, so reading to the end could wait forever.
 */
export async function parseMcpResponse(res: Response): Promise<unknown> {
  const contentType = (res.headers.get('content-type') || '').toLowerCase()
  if (!contentType.includes('text/event-stream')) return res.json()
  const reader = res.body?.getReader()
  if (!reader) throw new Error('No valid JSON-RPC response found in SSE stream')
  const decoder = new TextDecoder()
  let pending = ''
  let afterCr = false
  let data: string[] = []
  try {
    for (;;) {
      const { done, value } = await reader.read()
      let chunk = done ? decoder.decode() : decoder.decode(value, { stream: true })
      if (!done && !chunk) continue
      // CR ends a line immediately, even if the stream stays open. Ignore
      // the second half of a CRLF split across chunks.
      if (afterCr && chunk.startsWith('\n')) chunk = chunk.slice(1)
      afterCr = chunk.endsWith('\r')
      const lines = (pending + chunk + (done ? '\n\n' : '')).split(/\r\n|\r|\n/)
      pending = lines.pop() ?? ''
      for (const line of lines) {
        if (line.startsWith('data:')) {
          data.push(line.slice(line.startsWith('data: ') ? 6 : 5))
        } else if (line === '') {
          const message = data.length > 0 ? jsonRpcResponseIn(data.join('\n')) : null
          if (message) return message
          data = []
        }
      }
      if (done) throw new Error('No valid JSON-RPC response found in SSE stream')
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

function jsonRpcResponseIn(json: string): Record<string, unknown> | null {
  try {
    const message = JSON.parse(json)
    return message && typeof message === 'object' && ('result' in message || 'error' in message) ? message : null
  } catch {
    return null
  }
}

/** tools/list pages followed before giving up on a server that never stops paging. */
const MAX_TOOL_PAGES = 100

/**
 * Connect to an MCP server, initialize, and discover available tools.
 * Throws on failure.
 *
 * This is the canonical Streamable-HTTP MCP handshake used both by the
 * /api/remote-mcps connect route and by tooling that needs to verify a server
 * speaks MCP. Kept in @shared so the two cannot drift.
 */
export async function discoverTools(url: string, accessToken?: string | null, signal?: AbortSignal): Promise<McpToolInfo[]> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream',
  }
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`
  }

  if (await supportsStatelessProtocol(url, headers, signal)) {
    return listAllTools((cursor, id) => mcpSafeFetch(url, statelessRequest('tools/list', id, headers, signal, cursor !== undefined ? { cursor } : undefined)))
  }

  const initRes = await mcpSafeFetch(url, {
    method: 'POST',
    signal,
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'Gamut', version: '1.0.0' },
      },
      id: 1,
    }),
  })

  if (!initRes.ok) {
    await initRes.body?.cancel().catch(() => undefined)
    throw new McpDiscoveryError(`Initialize failed: ${initRes.status}`, initRes.status)
  }

  const initBody = await parseMcpResponse(initRes) as JsonRpcReply
  if (initBody.error) {
    throw new McpDiscoveryError(`Initialize failed: ${describeRpcError(initBody.error)}`, initRes.status)
  }
  const mcpSessionId = initRes.headers.get('Mcp-Session-Id')
  const negotiated = (initBody.result as { protocolVersion?: unknown } | undefined)?.protocolVersion

  const toolHeaders: Record<string, string> = { ...headers }
  if (mcpSessionId) {
    toolHeaders['Mcp-Session-Id'] = mcpSessionId
  }
  // Every request after initialize names the negotiated version (MCP 2025-06-18, Streamable HTTP).
  if (typeof negotiated === 'string' && negotiated) {
    toolHeaders['MCP-Protocol-Version'] = negotiated
  }

  try {
    const initialized = await mcpSafeFetch(url, {
      method: 'POST',
      signal,
      headers: toolHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      }),
    })
    await initialized.body?.cancel().catch(() => undefined)

    return await listAllTools((cursor, id) => mcpSafeFetch(url, {
      method: 'POST',
      signal,
      headers: toolHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'tools/list',
        id,
        ...(cursor !== undefined ? { params: { cursor } } : {}),
      }),
    }))
  } finally {
    // Discovery's session is done with: let the server free it rather than wait for it to expire.
    if (mcpSessionId) {
      await mcpSafeFetch(url, { method: 'DELETE', headers: toolHeaders, signal: AbortSignal.timeout(5_000) })
        .then((res) => res.body?.cancel())
        .catch(() => undefined)
    }
  }
}

/**
 * Follows `nextCursor` (an empty string is a cursor too) until the server
 * stops paging. A page repeating the previous one under the same cursor ends
 * the walk, as in the MCP TypeScript SDK; running past the page cap throws, so
 * a partial list never replaces a complete one.
 */
async function listAllTools(requestPage: (cursor: string | undefined, id: number) => Promise<Response>): Promise<McpToolInfo[]> {
  let previous = await readToolsPage(await requestPage(undefined, 2))
  const tools = [...previous.tools]
  let cursor = previous.nextCursor
  for (let pages = 1; cursor !== undefined; pages++) {
    if (pages >= MAX_TOOL_PAGES) {
      throw new McpDiscoveryError(`Tools list was still paging after ${MAX_TOOL_PAGES} pages`, 502)
    }
    const page = await readToolsPage(await requestPage(cursor, pages + 2))
    if (page.nextCursor === cursor && JSON.stringify(page.tools) === JSON.stringify(previous.tools)) break
    tools.push(...page.tools)
    previous = page
    cursor = page.nextCursor
  }
  return tools
}

/**
 * MCP 2026-07-28 has no `initialize`: every request names its method in the
 * `Mcp-Method` header and carries the protocol version in `_meta`. Every
 * 2026-07-28 server answers `server/discover` with the versions it supports.
 * Older servers predate it and refuse it (an HTTP 4xx or a JSON-RPC error);
 * those, and a 401, get the classic `initialize` handshake.
 *
 * A server of this era that speaks only revisions later than ours says so, in
 * its `server/discover` result or in an UnsupportedProtocolVersionError. It
 * has no `initialize` either, so that is reported as what it is.
 */
async function supportsStatelessProtocol(url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<boolean> {
  const res = await mcpSafeFetch(url, statelessRequest('server/discover', 1, headers, signal))
  // A refusal is read only when it is JSON: nothing says another body ends.
  if (!res.ok && !(res.headers.get('content-type') || '').includes('application/json')) {
    await res.body?.cancel().catch(() => undefined)
    return false
  }
  const reply = await parseMcpResponse(res).catch(() => null) as JsonRpcReply<{ supportedVersions?: unknown }> | null
  const offered = res.ok ? reply?.result?.supportedVersions : undefined
  if (Array.isArray(offered) && offered.includes(STATELESS_PROTOCOL_VERSION)) return true

  const refusal = reply?.error?.code === UNSUPPORTED_PROTOCOL_VERSION
    ? (reply.error.data as { supported?: unknown } | null | undefined)?.supported
    : undefined
  const later = [offered, refusal].find(onlyLaterVersions)
  if (later) {
    throw new McpDiscoveryError(
      `This server only speaks MCP protocol ${later.join(', ')}, which is newer than this app supports (${STATELESS_PROTOCOL_VERSION})`,
      res.status,
    )
  }
  return false
}

/** Revisions are dates, so they order as text. */
function onlyLaterVersions(versions: unknown): versions is string[] {
  return Array.isArray(versions) && versions.length > 0
    && versions.every((version) => typeof version === 'string' && version > STATELESS_PROTOCOL_VERSION)
}

/** A request in the MCP 2026-07-28 form: it stands alone, with no session before it. */
export function statelessRequest(
  method: string,
  id: number,
  headers: Record<string, string>,
  signal?: AbortSignal,
  params?: Record<string, unknown>,
): RequestInit {
  return {
    method: 'POST',
    signal,
    headers: { ...headers, 'MCP-Protocol-Version': STATELESS_PROTOCOL_VERSION, 'Mcp-Method': method },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': STATELESS_PROTOCOL_VERSION,
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
        },
      },
    }),
  }
}

async function readToolsPage(res: Response): Promise<{ tools: McpToolInfo[]; nextCursor?: string }> {
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined)
    throw new McpDiscoveryError(`Tools list failed: ${res.status}`, res.status)
  }
  const body = await parseMcpResponse(res) as JsonRpcReply<{ tools?: unknown; nextCursor?: unknown }>
  if (body.error) {
    throw new McpDiscoveryError(`Tools list failed: ${describeRpcError(body.error)}`, res.status)
  }
  const { tools, nextCursor } = body.result ?? {}
  return {
    tools: Array.isArray(tools) ? tools as McpToolInfo[] : [],
    nextCursor: typeof nextCursor === 'string' ? nextCursor : undefined,
  }
}

function describeRpcError(error: JsonRpcError): string {
  return `${error.message || 'JSON-RPC error'} (${error.code})`
}
