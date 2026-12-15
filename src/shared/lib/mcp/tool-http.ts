/**
 * MCP answers as plain HTTP ones, for callers that speak no MCP: the scripts,
 * dashboards and widgets behind `src/api/routes/mcp-tools.ts`.
 */
import { z } from 'zod'

const jsonRpcResponseSchema = z.object({
  id: z.union([z.string(), z.number()]),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string(), data: z.unknown().optional() }).optional(),
})
export type JsonRpcResponse = z.infer<typeof jsonRpcResponseSchema>

const toolResultSchema = z.object({
  content: z.array(z.looseObject({ type: z.string() })).default([]),
  structuredContent: z.unknown().optional(),
  isError: z.boolean().optional(),
})
type ToolContent = z.infer<typeof toolResultSchema>['content']

const INVALID_PARAMS = -32602

// In every runtime the host has (Node 22, Electron, Workers); not in TypeScript's types yet.
const exactJson = JSON as unknown as {
  parse(text: string, reviver: (key: string, value: unknown, context: { source: string }) => unknown): unknown
  rawJSON(text: string): object
  isRawJSON(value: unknown): boolean
}

/**
 * JSON.parse for values that are only passed on: an integer too large for a
 * JavaScript number, as many services' record ids are, is kept as written and
 * JSON.stringify writes it back unchanged instead of rounded.
 */
export function parseExactJson(text: string): unknown {
  // eslint-disable-next-line local-rules/no-unhandled-throwing-builtins -- throws as JSON.parse does; every caller catches
  if (!/\d{16}/.test(text)) return JSON.parse(text)
  return exactJson.parse(text, (_key, value, { source }) =>
    typeof value === 'number' && !Number.isSafeInteger(value) && /^-?\d+$/.test(source) ? exactJson.rawJSON(source) : value)
}

/** Whether a parsed value is a JSON object or array, not a scalar (a large integer is one too). */
function isContainer(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !exactJson.isRawJSON(value)
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return isContainer(value) && !Array.isArray(value)
}

function responseTo(id: string, json: string): JsonRpcResponse | null {
  try {
    const parsed = jsonRpcResponseSchema.safeParse(parseExactJson(json))
    return parsed.success && parsed.data.id === id ? parsed.data : null
  } catch {
    return null
  }
}

/**
 * The answer to request `id`, from a JSON body or an event stream. A stream is
 * read only as far as the answer: a server may send progress before it and
 * keep the stream open after it. Null when the body holds no such answer.
 */
export async function readJsonRpcResponse(response: Response, id: string): Promise<JsonRpcResponse | null> {
  if (!(response.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream')) {
    return responseTo(id, await response.text())
  }
  const reader = response.body?.getReader()
  if (!reader) return null
  const decoder = new TextDecoder()
  let pending = ''
  let data: string[] = []
  try {
    for (;;) {
      const { done, value } = await reader.read()
      // A last event the server did not end with a blank line still counts.
      pending += done ? `${decoder.decode()}\n\n` : decoder.decode(value, { stream: true })
      const lines = pending.split('\n')
      pending = lines.pop() ?? ''
      for (const raw of lines) {
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
        if (line.startsWith('data:')) {
          data.push(line.slice(line.startsWith('data: ') ? 6 : 5))
        } else if (line === '') {
          const answer = data.length > 0 ? responseTo(id, data.join('\n')) : null
          if (answer) return answer
          data = []
        }
      }
      if (done) return null
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

function textOf(content: ToolContent): string[] {
  return content.flatMap((block) => (block.type === 'text' && typeof block.text === 'string' ? [block.text] : []))
}

/**
 * The value a script works with: the structured result, or the only content
 * block's text, parsed when it holds a JSON object or array. Null when there
 * is no single value; the caller then reads `content`.
 */
function dataOf(content: ToolContent, structuredContent: unknown): unknown {
  if (structuredContent !== undefined) return structuredContent
  const texts = textOf(content)
  if (content.length !== 1 || texts.length !== 1) return null
  try {
    const parsed = parseExactJson(texts[0])
    // A bare number or boolean stays text, so "12" and "0012" have one type.
    return isContainer(parsed) ? parsed : texts[0]
  } catch {
    return texts[0]
  }
}

export interface ToolHttpResult {
  status: 200 | 400 | 422 | 502
  body: Record<string, unknown>
}

/** A JSON-RPC error as an HTTP one. */
export function rpcErrorToHttp(error: NonNullable<JsonRpcResponse['error']>): ToolHttpResult {
  return {
    status: error.code === INVALID_PARAMS ? 400 : 502,
    body: {
      error: error.code === INVALID_PARAMS ? 'invalid_params' : 'mcp_error',
      message: error.message,
      code: error.code,
      ...(error.data !== undefined ? { details: error.data } : {}),
    },
  }
}

/**
 * A `tools/call` result as an HTTP response. MCP reports a failed tool inside
 * a successful answer; here it is a 422, so a script that checks the status
 * does not take the error text for data.
 */
export function toolResultToHttp(result: unknown): ToolHttpResult {
  const parsed = toolResultSchema.safeParse(result)
  if (!parsed.success) {
    return { status: 502, body: { error: 'mcp_error', message: 'The MCP server returned a tool result that could not be read.' } }
  }
  const { content, structuredContent, isError } = parsed.data
  if (isError) {
    return {
      status: 422,
      body: { error: 'tool_error', message: textOf(content).join('\n') || 'The tool reported an error.', content },
    }
  }
  return { status: 200, body: { data: dataOf(content, structuredContent), content } }
}
