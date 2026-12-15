import { z } from 'zod'
import { sessionTurnOutcomeSchema } from '@shared/lib/container/session-turn-outcome-schema'

const sessionAddress = z.object({ agentSlug: z.string(), sessionId: z.string() })

/** Who is waiting. */
export const waiterSchema = z.discriminatedUnion('type', [
  sessionAddress.extend({ type: z.literal('session') }),
])
export type SessionWaiter = z.infer<typeof waiterSchema>

/** What it waits on. */
export const waitOnSchema = z.discriminatedUnion('kind', [
  /** Another session settling. `toolUseId` is the invoke_agent call, for the caller's card. */
  sessionAddress.extend({ kind: z.literal('agent-session'), toolUseId: z.string().optional() }),
])
export type WaitOn = z.infer<typeof waitOnSchema>

/** How a turn of the waited-on session ended, as its actor reported it, and when the host heard it (epoch ms). */
export const settleSchema = z.object({ outcome: sessionTurnOutcomeSchema.shape.status, error: z.string().optional(), at: z.number() })
export type Settle = z.infer<typeof settleSchema>

/** Why a callee that settled has not finished: each gets the waiter one note. */
const pauseCauseSchema = z.enum(['wake', 'wait', 'person'])
export type PauseCause = z.infer<typeof pauseCauseSchema>

export const WAIT_OUTCOMES = [...sessionTurnOutcomeSchema.shape.status.options, 'deleted', 'lost'] as const
export type WaitOutcome = (typeof WAIT_OUTCOMES)[number]

export const sessionWaitDataSchema = z.object({
  waiter: waiterSchema,
  on: waitOnSchema,
  /** Epoch ms the prompt started being delivered: only waits the callee opened since then pause it. */
  since: z.number(),
  /** The callee's last reply before the prompt: an older one is not its answer. */
  replyBoundary: z.string().optional(),
  /** The requests the callee already had open when the row opened: none of them pauses it. */
  cardsBefore: z.array(z.string()),
  /** The pause causes the waiter has had its note for. */
  noted: z.array(pauseCauseSchema),
  /** The latest settle heard after the latest turn start: it answers once the callee has no pause left. */
  settled: settleSchema.optional(),
  /** Epoch ms the host heard the callee's latest turn start: a settle heard before it is an earlier turn's. */
  turnAt: z.number().optional(),
  /** The finish notice, composed once under the wait's claim: a retry sends it as it was, whatever the callee did since. */
  notice: z.object({ text: z.string(), outcome: z.enum(WAIT_OUTCOMES) }).optional(),
  /** Epoch ms a notice that certainly did not go first failed: retries stop a wake's retry window later. */
  firstFailedAt: z.number().optional(),
  /** The notice went, or may have: a later look only deletes the row, it never sends again. */
  delivered: z.boolean().optional(),
})
export type SessionWaitData = z.infer<typeof sessionWaitDataSchema>
export type SessionWait = SessionWaitData & { id: string; createdAt: Date }

/** The `waiter_key` column. */
export function waiterKey(waiter: SessionWaiter): string {
  switch (waiter.type) {
    case 'session': return `session:${waiter.agentSlug}/${waiter.sessionId}`
  }
}

/** The `on_key` column: how each kind's resolver finds the rows waiting on it. */
export function onKey(on: WaitOn): string {
  switch (on.kind) {
    case 'agent-session': return `${on.agentSlug}/${on.sessionId}`
  }
}
