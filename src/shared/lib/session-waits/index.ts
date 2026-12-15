/**
 * Session waits: the host's record of what a session is idle on, and the only
 * module that touches the table. One row per wait, from the waiter session to
 * what it waits on. Read by waiter, it says why a session is idle; read by what
 * is waited on, it says who to tell when that resolves. A row is deleted when
 * its wait resolves.
 */
import { randomUUID } from 'crypto'
import { and, eq, or, sql } from 'drizzle-orm'
import { db } from '@shared/lib/db'
import { changesOf } from '@shared/lib/db/batch'
import { inList } from '@shared/lib/db/bound-parameters'
import { sessionWaits as table, type SessionWaitRow } from '@shared/lib/db/schema'
import {
  onKey,
  sessionWaitDataSchema,
  waiterKey,
  waitOnSchema,
  type PauseCause,
  type SessionWait,
  type SessionWaitData,
  type SessionWaiter,
  type Settle,
  type WaitOn,
  type WaitOutcome,
} from './session-wait-schema'

export * from './session-wait-schema'

export interface SessionRef {
  agentSlug: string
  sessionId: string
}

const KNOWN_KINDS: ReadonlySet<string> = new Set(waitOnSchema.options.map((option) => option.shape.kind.value))

/**
 * The rows as waits. A row of a kind this build knows that its schema refuses
 * is deleted and reported: nothing could answer it. A kind it does not know
 * is left for the build that does.
 */
async function waitsOf(rows: SessionWaitRow[]): Promise<SessionWait[]> {
  const waits: SessionWait[] = []
  for (const row of rows) {
    if (!KNOWN_KINDS.has(row.kind)) continue
    const data = sessionWaitDataSchema.safeParse(row.data)
    if (data.success) {
      waits.push({ ...data.data, id: row.id, createdAt: row.createdAt })
      continue
    }
    await db.delete(table).where(eq(table.id, row.id))
    // Loaded on a failure, as scheduled-task-service.ts loads it: it brings the Sentry SDK.
    const { captureException } = await import('@shared/lib/error-reporting')
    captureException(data.error, { tags: { area: 'x-agent', op: 'session-wait-row' }, extra: { waitId: row.id } })
  }
  return waits
}

function startsWith(column: typeof table.waiterKey | typeof table.onKey, prefix: string) {
  return sql`substr(${column}, 1, ${prefix.length}) = ${prefix}`
}

export const sessionWaits = {
  /**
   * Opens the wait, or replaces the one the waiter already holds on the same
   * thing. The replacement is a new row with a new id: a delivery of the old
   * row's notice already in flight finds its row gone and sends nothing.
   */
  async open(data: SessionWaitData): Promise<SessionWait> {
    const parsed = sessionWaitDataSchema.parse(data)
    const row = { id: randomUUID(), kind: data.on.kind, waiterKey: waiterKey(data.waiter), onKey: onKey(data.on), data: parsed, createdAt: new Date() }
    await db.insert(table)
      .values(row)
      .onConflictDoUpdate({ target: [table.waiterKey, table.kind, table.onKey], set: { id: row.id, data: row.data, createdAt: row.createdAt } })
    return { ...parsed, id: row.id, createdAt: row.createdAt }
  },

  async get(id: string): Promise<SessionWait | null> {
    return (await waitsOf(await db.select().from(table).where(eq(table.id, id))))[0] ?? null
  },

  /** Lookup 1: what is this session waiting on? */
  async heldBy(waiter: SessionWaiter): Promise<SessionWait[]> {
    return waitsOf(await db.select().from(table).where(eq(table.waiterKey, waiterKey(waiter))))
  },

  /** Lookup 2: who waits on this? Each resolver calls it with its own kind and key. */
  async waitingOn(kind: WaitOn['kind'], key: string | readonly string[]): Promise<SessionWait[]> {
    return waitsOf(await db.select().from(table).where(and(eq(table.kind, kind), typeof key === 'string' ? eq(table.onKey, key) : inList(table.onKey, key))))
  },

  async all(): Promise<SessionWait[]> {
    return waitsOf(await db.select().from(table))
  },

  /** The waits with a session of this agent at either end. */
  async touching(agentSlug: string): Promise<SessionWait[]> {
    return waitsOf(await db.select().from(table).where(or(
      startsWith(table.waiterKey, waiterKey({ type: 'session', agentSlug, sessionId: '' })),
      and(eq(table.kind, 'agent-session'), startsWith(table.onKey, onKey({ kind: 'agent-session', agentSlug, sessionId: '' }))),
    )))
  },

  /** Deletes the waits these deleted sessions held: nobody is left to tell. */
  async deleteHeldBy(agentSlug: string, sessionIds: string[]): Promise<void> {
    await db.delete(table).where(inList(table.waiterKey, sessionIds.map((sessionId) => waiterKey({ type: 'session', agentSlug, sessionId }))))
  },

  /** True when the row was still there to update. */
  async update(id: string, data: SessionWaitData): Promise<boolean> {
    return changesOf(await db.update(table).set({ data: sessionWaitDataSchema.parse(data) }).where(eq(table.id, id))) > 0
  },

  /** Deletes the row: true only for the caller whose delete removed it. */
  async close(id: string): Promise<boolean> {
    return changesOf(await db.delete(table).where(eq(table.id, id))) > 0
  },
}

/** For the deleted agent's cleanup batch: the waits its sessions held go with its other rows. */
export function deleteAgentWaitsStatement(agentSlug: string) {
  return db.delete(table).where(startsWith(table.waiterKey, waiterKey({ type: 'session', agentSlug, sessionId: '' })))
}

/** This agent's sessions at either end of a wait: cleanup must not delete them. */
export async function sessionIdsInWaits(agentSlug: string): Promise<Set<string>> {
  const ids = new Set<string>()
  for (const wait of await sessionWaits.touching(agentSlug)) {
    for (const end of [wait.waiter, wait.on]) if (end.agentSlug === agentSlug) ids.add(end.sessionId)
  }
  return ids
}

/** The callee as the rule reads it. */
export interface CalleeLook {
  /** A turn or background work is running. */
  running: boolean
  /** While its turn is held on a person, the requests it has open: a question or approval it waits for. */
  asks: string[]
  lastActivityAt: number
  /** Its pending wake and its own waits, with when each opened (epoch ms), and when a wake fires. */
  waits: Array<{ cause: 'wake' | 'wait'; openedAt: number; resumesAt?: number }>
  /** The cards its calls are held on. */
  cards: string[]
}

/** How long an idle callee with no settle heard stays unanswered before it counts as lost. */
export const LOST_AFTER_MS = 60_000

export type CalleeVerdict =
  | { kind: 'running' }
  | { kind: 'paused'; causes: PauseCause[]; resumesAt?: number }
  | { kind: 'finished'; outcome: WaitOutcome; error?: string }

/**
 * What the waiter hears about its callee: nothing while it runs, unless its
 * turn waits on a person on a request newer than the row; a pause notice
 * while it holds a wait it opened since the prompt started being delivered;
 * else the finish notice, with the settle just heard (`settled`) or, when a
 * pause ended without a new turn, the one heard before it. Idle with no settle
 * heard is lost after a minute, so a settle in flight is not taken for one.
 */
export function judgeCallee(wait: SessionWaitData, look: CalleeLook, settled: Settle | undefined, now: number): CalleeVerdict {
  if (look.running) return look.asks.some((id) => !wait.cardsBefore.includes(id)) ? { kind: 'paused', causes: ['person'] } : { kind: 'running' }
  const causes = new Set<PauseCause>()
  let resumesAt: number | undefined
  for (const held of look.waits) {
    if (held.openedAt < wait.since) continue
    causes.add(held.cause)
    resumesAt ??= held.resumesAt
  }
  if (look.cards.some((id) => !wait.cardsBefore.includes(id))) causes.add('person')
  if (causes.size > 0) return { kind: 'paused', causes: [...causes], ...(resumesAt ? { resumesAt } : {}) }
  const heard = settled ?? wait.settled
  if (heard) return { kind: 'finished', outcome: heard.outcome, ...(heard.error ? { error: heard.error } : {}) }
  return now - look.lastActivityAt > LOST_AFTER_MS ? { kind: 'finished', outcome: 'lost' } : { kind: 'running' }
}
