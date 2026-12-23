/**
 * An agent import that outlives its request. A large import can run for
 * minutes, longer than the load balancer (60 s) or Cloudflare (100 s) holds a
 * request open. A client that sends an import id can get 202 instead, and
 * reads the result from `GET /api/agents/import-template/:importId`.
 *
 * The client makes the id, once for each import the user asks for, and sends it
 * again when it retries. The first request to claim the id runs the import; any
 * other gets that import's answer, so a lost response never imports twice.
 */
import type { Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { z } from 'zod'
import { appState, defineNamespace, digestKeyPart, type StateKey } from '@shared/lib/app-state'
import { background, backgroundOutlivesRequest } from '@shared/lib/background'
import { captureException } from '@shared/lib/error-reporting'
import { UploadOutcomeUnknownError } from '@shared/lib/utils/chunked-upload'
import { uploadIdSchema } from '@shared/lib/utils/chunked-upload-schema'

/** How long the request waits for the import before it answers 202. Under the load balancer's 60 s idle timeout. */
export const IMPORT_ANSWER_WITHIN_MS = 25_000
/** How long a finished import's result stays readable. */
const IMPORT_RESULT_TTL_MS = 60 * 60 * 1000
/** How long an import counts as running after its last sign of life, so one whose process died does not hold its id. */
const IMPORT_ALIVE_MS = 2 * 60 * 1000
const IMPORT_BEAT_MS = 30_000
/** The waits between tries at storing a result. */
const RESULT_RETRY_WAITS_MS = [500, 1_000, 2_000]

/** Import ids are client-made UUIDs, shaped like upload ids. */
export const importIdSchema = uploadIdSchema

const importJobSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('running') }),
  z.object({ state: z.literal('finished'), status: z.number().int(), body: z.unknown() }),
])
type ImportJob = z.infer<typeof importJobSchema>
type ImportJobKey = StateKey<ImportJob, 'strong'>

const importJobs = defineNamespace({
  name: 'agent-import',
  consistency: 'strong',
  schema: importJobSchema,
  expiry: { ttlMs: IMPORT_RESULT_TTL_MS, onUpdate: 'reset' },
})

const RUNNING: ImportJob = { state: 'running' }

/** The owner is part of the key, so one user cannot read another user's import. */
function importJobKey(userId: string, importId: string): ImportJobKey {
  return importJobs.key(digestKeyPart(userId), importId)
}

function answerJob(c: Context, importId: string, job: ImportJob): Response {
  if (job.state === 'running') return c.json({ status: 'importing', importId }, 202)
  return c.json(job.body as object, job.status as ContentfulStatusCode)
}

/** Keeps the job marked as running. The returned function stops that, and resolves once no write of it is left. */
function keepAlive(key: ImportJobKey): () => Promise<void> {
  let lastBeat: Promise<void> = Promise.resolve()
  const beat = async () => {
    try {
      await appState().set(key, RUNNING, { expiry: { ttlMs: IMPORT_ALIVE_MS } })
    } catch (error) {
      console.warn('[agent-import] could not mark the import as running:', error)
    }
  }
  const timer = setInterval(() => { lastBeat = lastBeat.then(beat) }, IMPORT_BEAT_MS)
  return async () => {
    clearInterval(timer)
    await lastBeat
  }
}

/** Stores the result for polls and retries. Never throws: the import itself is done, whatever happens here. */
async function storeResult(key: ImportJobKey, response: Response): Promise<void> {
  const result: ImportJob = { state: 'finished', status: response.status, body: await response.clone().json() }
  let failure: unknown
  for (const waitMs of [0, ...RESULT_RETRY_WAITS_MS]) {
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs))
    try {
      await appState().set(key, result)
      return
    } catch (error) {
      failure = error
    }
  }
  console.error('[agent-import] storing the result failed:', failure)
  captureException(failure, { tags: { component: 'agents', operation: 'import-store-result' } })
  const unknown: ImportJob = { state: 'finished', status: 500, body: { error: new UploadOutcomeUnknownError(failure).message } }
  // If this fails too, the job lapses with its last sign of life.
  await appState().set(key, unknown).catch(() => undefined)
}

export interface ImportOnceOptions {
  userId: string
  /** Null for a client that sends none: its import just runs. */
  importId: string | null
  run: () => Promise<Response>
  /** The response for a run that threw. */
  failure: (error: unknown) => Response
}

/** Runs the import, unless this user's import id was claimed before: then answers what that import has so far. */
export async function importOnce(c: Context, options: ImportOnceOptions): Promise<Response> {
  const { userId, importId, run, failure } = options
  if (importId === null) return await run()
  const key = importJobKey(userId, importId)
  const claim = await appState().insertIfAbsent(key, RUNNING, { expiry: { ttlMs: IMPORT_ALIVE_MS } })
  if (!claim.inserted) return answerJob(c, importId, claim.current.value)

  const stopBeating = keepAlive(key)
  const response = await run().catch(failure)
  await stopBeating()
  await storeResult(key, response)
  return response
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

export interface AnswerImportOptions {
  /** The import, from the moment the request starts reading the upload. */
  work: Promise<Response>
  /** Resolves when the import itself starts, after the last byte of the upload was read. */
  started: Promise<void>
  /** Null for a client that cannot poll, so its request waits for the import. */
  importId: string | null
}

/**
 * The response for an import request: the import's own response when it
 * finishes in time, else 202 while it goes on. The wait starts only once the
 * upload is read, so the request never answers while its body is still coming.
 * A runtime that cuts work off after the response waits for the import too.
 */
export async function answerImport(c: Context, options: AnswerImportOptions): Promise<Response> {
  const { work, started, importId } = options
  const early = await Promise.race([work, started.then(() => null)])
  if (early) return early
  if (importId === null || !backgroundOutlivesRequest()) return await work

  const settled = await settleWithin(work, IMPORT_ANSWER_WITHIN_MS)
  if (settled) return settled
  background(work, { name: 'agent-import' })
  return answerJob(c, importId, RUNNING)
}

/** GET /api/agents/import-template/:importId */
export async function readImport(c: Context, userId: string, importId: string): Promise<Response> {
  if (!importIdSchema.safeParse(importId).success) return c.json({ error: 'Invalid import id' }, 400)
  const job = (await appState().get(importJobKey(userId, importId)))?.value
  if (!job) {
    return c.json({ error: 'This import is no longer known. Check your agents before you import the file again.' }, 404)
  }
  return answerJob(c, importId, job)
}
