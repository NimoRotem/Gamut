/**
 * An agent import that outlives its request. A large import can run for
 * minutes, longer than the load balancer (60 s) or Cloudflare (100 s) holds a
 * request open. A client that can poll gets 202 and an import id instead, and
 * reads the result from `GET /api/agents/import-template/:importId`.
 */
import { randomUUID } from 'crypto'
import type { Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { z } from 'zod'
import { appState, defineNamespace, digestKeyPart, type StateKey } from '@shared/lib/app-state'
import { uploadIdSchema } from '@shared/lib/utils/chunked-upload-schema'
import { background } from '@shared/lib/background'

/** How long the request waits for the import before it answers 202. Under the load balancer's 60 s idle timeout. */
export const IMPORT_ANSWER_WITHIN_MS = 25_000
/** How long a finished import's result stays readable after its last write. */
const IMPORT_RESULT_TTL_MS = 60 * 60 * 1000

/** Import ids are UUIDs this host made, shaped like upload ids. */
const importIdSchema = uploadIdSchema

const importJobSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('running') }),
  z.object({ state: z.literal('finished'), status: z.number().int(), body: z.unknown() }),
])

const importJobs = defineNamespace({
  name: 'agent-import',
  consistency: 'strong',
  schema: importJobSchema,
  expiry: { ttlMs: IMPORT_RESULT_TTL_MS, onUpdate: 'reset' },
})

type ImportJobKey = StateKey<z.infer<typeof importJobSchema>, 'strong'>

/** The owner is part of the key, so one user cannot read another user's import. */
function importJobKey(userId: string, importId: string): ImportJobKey {
  return importJobs.key(digestKeyPart(userId), importId)
}

/** Resolves with the work's response, or with null when `ms` pass first. A rejection passes through. */
async function settleWithin(work: Promise<Response>, ms: number): Promise<Response | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms) })
  try {
    return await Promise.race([work, timeout])
  } finally {
    clearTimeout(timer)
  }
}

async function recordOutcome(key: ImportJobKey, work: Promise<Response>, failure: (error: unknown) => Response): Promise<void> {
  let response: Response
  try {
    response = await work
  } catch (error) {
    response = failure(error)
  }
  await appState().set(key, { state: 'finished', status: response.status, body: await response.json() })
}

export interface AnswerImportOptions {
  userId: string
  /** The import, from the moment the request starts reading the upload. */
  work: Promise<Response>
  /** Resolves when the import itself starts, after the last byte of the upload was read. */
  started: Promise<void>
  /** The client polls for the result, so the request may answer 202. */
  pollable: boolean
  /** The response for an import that threw. */
  failure: (error: unknown) => Response
}

/**
 * The response for an import request: the import's own response when it
 * finishes in time, else 202 with an id to poll. The wait starts only once the
 * upload is read, so the request never answers while its body is still coming.
 */
export async function answerImport(c: Context, options: AnswerImportOptions): Promise<Response> {
  const { userId, work, started, pollable, failure } = options
  const early = await Promise.race([work, started.then(() => null)])
  if (early) return early
  if (!pollable) return await work

  const settled = await settleWithin(work, IMPORT_ANSWER_WITHIN_MS)
  if (settled) return settled

  const importId = randomUUID()
  const key = importJobKey(userId, importId)
  await appState().set(key, { state: 'running' })
  background(recordOutcome(key, work, failure), { name: 'agent-import' })
  return c.json({ status: 'importing', importId }, 202)
}

/** GET /api/agents/import-template/:importId */
export async function readImport(c: Context, userId: string, importId: string): Promise<Response> {
  if (!importIdSchema.safeParse(importId).success) return c.json({ error: 'Invalid import id' }, 400)
  const job = (await appState().get(importJobKey(userId, importId)))?.value
  if (!job) {
    return c.json({ error: 'This import is no longer known. Check your agents before you import the file again.' }, 404)
  }
  if (job.state === 'running') return c.json({ status: 'importing', importId }, 202)
  return c.json(job.body as object, job.status as ContentfulStatusCode)
}
