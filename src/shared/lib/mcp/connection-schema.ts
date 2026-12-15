import { z } from 'zod'
import type { McpToolInfo } from './types'

export const mcpRefreshResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().nullish(),
  expires_in: z.coerce.number().positive().nullish().catch(undefined),
  scope: z.string().nullish().catch(undefined),
})

export const integrationMcpToolsSchema = z.array(z.object({ name: z.string(), description: z.string().optional(), inputSchema: z.record(z.string(), z.unknown()).optional() }))

const cachedToolSchema = z.object({
  name: z.string(),
  title: z.string().optional().catch(undefined),
  description: z.string().optional().catch(undefined),
  inputSchema: z.record(z.string(), z.unknown())
    .catch({ type: 'object', additionalProperties: true }),
  outputSchema: z.record(z.string(), z.unknown()).optional().catch(undefined),
  annotations: z.record(z.string(), z.unknown()).optional().catch(undefined),
})
const cachedToolsSchema = z.array(z.unknown())

/** A damaged entry must not hide the rest of a server's cached discovery. */
export function parseCachedMcpTools(json: string | null): McpToolInfo[] {
  if (!json) return []
  try {
    return normalizeCachedMcpTools(JSON.parse(json))
  } catch { return [] }
}

export function normalizeCachedMcpTools(value: unknown): McpToolInfo[] {
  const parsed = cachedToolsSchema.safeParse(value)
  if (!parsed.success) return []
  return parsed.data.flatMap(value => {
    const tool = cachedToolSchema.safeParse(value)
    return tool.success ? [tool.data] : []
  })
}

const isObject = (value: unknown) => value !== null && typeof value === 'object'
/** The object-rooted JSON Schema a pre-2026-07-28 Tool requires for `inputSchema` and `outputSchema`. */
const classicObjectSchema = z.looseObject({
  type: z.literal('object'),
  properties: z.record(z.string(), z.custom<object>(isObject)).optional(),
  required: z.array(z.string()).optional(),
})
const classicAnnotationsSchema = z.object({
  title: z.string().optional().catch(undefined),
  readOnlyHint: z.boolean().optional().catch(undefined),
  destructiveHint: z.boolean().optional().catch(undefined),
  idempotentHint: z.boolean().optional().catch(undefined),
  openWorldHint: z.boolean().optional().catch(undefined),
})

/**
 * Cached tools as a pre-2026-07-28 client accepts them. The cache keeps what
 * the server sent (a 2026-07-28 `outputSchema` may be an array schema, say),
 * but a classic client rejects a whole tools/list for one such field, so a
 * field it cannot take is dropped, or for `inputSchema` replaced by an open object.
 */
export function classicMcpTools(tools: McpToolInfo[]): McpToolInfo[] {
  return tools.map(({ name, title, description, inputSchema, outputSchema, annotations }) => ({
    name,
    ...(title !== undefined && { title }),
    ...(description !== undefined && { description }),
    inputSchema: classicObjectSchema.safeParse(inputSchema).success ? inputSchema : { type: 'object', additionalProperties: true },
    ...(classicObjectSchema.safeParse(outputSchema).success && { outputSchema }),
    ...(annotations && { annotations: classicAnnotationsSchema.parse(annotations) }),
  }))
}
