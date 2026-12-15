import { z } from 'zod'
import { APP_VERSION } from '../config/version'
import { parseMcpResponse } from '../mcp/discover-tools'

const PROTOCOL_VERSION = '2025-03-26'
const CLOSE_BUDGET_MS = 1_000
const MAX_ERROR_DETAIL_CHARS = 300

// A page the vendor has to load live can take longer than the shared 15s request timeout, and in the
// cloud the agent's request to this host is cut at 30s. So such a call gets one budget for all of its
// requests, and closing the session gets a short one of its own after it.
export const TOOL_CALL_BUDGET_MS = 25_000

const RpcResponseSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.number().nullish(), // null on an error the server could not tie to a request
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
})
const InitializeSchema = z.object({ protocolVersion: z.string() })
const ToolsSchema = z.object({ tools: z.array(z.object({ name: z.string() })) })
const ToolResultSchema = z.object({
  isError: z.boolean().optional(),
  structuredContent: z.unknown().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  _meta: z.record(z.string(), z.unknown()).optional(),
})
export type McpToolResult = z.infer<typeof ToolResultSchema>

/** A JSON-RPC error, which arrives in an HTTP 200. `detail` is the server's own message. */
export class McpRpcError extends Error {
  constructor(vendor: string, code: number, readonly detail: string) {
    super(`${vendor} MCP error (${code})`)
    this.name = 'McpRpcError'
  }
}

export function mcpToolText(result: McpToolResult): string | undefined {
  return result.content.find((part) => part.type === 'text' && part.text)?.text
}

/** Add a server's own words to an error message, on one line and no longer than is useful. */
export function withDetail(message: string, detail: string | undefined): string {
  const line = detail?.replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR_DETAIL_CHARS)
  return line ? `${message}: ${line}` : message
}

/** A provider's `fetchJson`: its timeout, its retry and its name in the errors. */
type SendRequest = (
  url: string,
  init: RequestInit,
  parse: (response: Response) => Promise<unknown>,
  deadline?: number,
) => Promise<unknown>

interface McpToolCall {
  /** Names the vendor in errors. */
  vendor: string
  url: string
  tool: string
  args: Record<string, unknown>
  /** Bounds the whole call (see fetchJson); without one each request has the shared timeout. */
  deadline?: number
}

/**
 * Run one tool of a vendor's public MCP server, without credentials, in a session of its own:
 * handshake, check the server offers the tool, call it, close.
 */
export async function callMcpTool(send: SendRequest, { vendor, url, tool, args, deadline }: McpToolCall): Promise<McpToolResult> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'User-Agent': `Gamut/${APP_VERSION}`,
  }
  let sessionId: string | null = null
  const rpc = async (id: number, method: string, params?: Record<string, unknown>) => {
    const raw = await send(url, {
      method: 'POST', headers,
      body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }),
    }, async (res) => {
      if (method === 'initialize') {
        sessionId = res.headers.get('Mcp-Session-Id')
        if (sessionId) headers['Mcp-Session-Id'] = sessionId
      }
      return parseMcpResponse(res)
    }, deadline)
    const response = RpcResponseSchema.parse(raw)
    if (response.error) throw new McpRpcError(vendor, response.error.code, response.error.message)
    if (response.id !== id) throw new Error(`${vendor} returned a mismatched MCP response`)
    return response.result
  }

  try {
    InitializeSchema.parse(await rpc(1, 'initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {}, clientInfo: { name: 'Gamut', version: APP_VERSION },
    }))
    headers['MCP-Protocol-Version'] = PROTOCOL_VERSION
    await send(url, {
      method: 'POST', headers,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    }, async (res) => { await res.body?.cancel(); return undefined }, deadline)
    const { tools } = ToolsSchema.parse(await rpc(2, 'tools/list'))
    if (!tools.some(({ name }) => name === tool)) throw new Error(`${vendor} MCP did not advertise ${tool}`)
    return ToolResultSchema.parse(await rpc(3, 'tools/call', { name: tool, arguments: args }))
  } finally {
    // A fresh session per call avoids stale shared state and releases server-side resources.
    if (sessionId) {
      await send(url, { method: 'DELETE', headers }, async (res) => {
        await res.body?.cancel(); return undefined
      }, deadline === undefined ? undefined : Date.now() + CLOSE_BUDGET_MS).catch(() => undefined)
    }
  }
}
