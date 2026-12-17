/**
 * What a session waiting on a session it invoked hears: a pause note, or the
 * finish notice. Each starts its turn as a wake does. The host looks at the
 * callee when it settles, when its activity changes, when a wait the callee
 * held ends, when the waiter's session is read, and once after start
 * (`judgeCallee`).
 */
import { randomUUID } from 'crypto'
import { agents, type AgentReference } from '@shared/lib/agent-actor'
import { deliveryFailure } from '@shared/lib/agent-actor/delivery-errors'
import type { SessionLiveState } from '@shared/lib/agent-actor/types'
import { trackServerEvent } from '@shared/lib/analytics/server-analytics'
import { background } from '@shared/lib/background'
import { isBackgroundWorkInitialized, taskManager } from '@shared/lib/background-work'
import type { SessionTurnOutcome } from '@shared/lib/container/session-turn-outcome-schema'
import { automatedSender } from '@shared/lib/container/types'
import { captureException } from '@shared/lib/error-reporting'
import { globalFeed } from '@shared/lib/notifications/global-feed'
import { WAKE_RETRY_WINDOW_MS } from '@shared/lib/scheduler/agent-cron-schema'
import { withClaim } from '@shared/lib/scheduler/wake-delivery'
import { getPendingWakeForSession } from '@shared/lib/services/scheduled-task-service'
import {
  judgeCallee,
  onKey,
  sessionWaits,
  type CalleeLook,
  type CalleeVerdict,
  type SessionRef,
  type SessionWait,
  type SessionWaitData,
  type Settle,
  type WaitOutcome,
} from '@shared/lib/session-waits'
import { PARKED_CALL_KINDS } from '@shared/lib/tools/requests/request-schema'
import { readLastAssistantReply, type LastAssistantReply } from './last-assistant-reply'
import { finishNotice, pauseNotice } from './wait-notice-message'

/** The note invoke_agent returns when a wait opened. */
export const INVOKE_WAIT_NOTE =
  'The target agent is working on this prompt. You will be notified in this session when it finishes, with its last message. ' +
  'Do not poll get_agent_session_transcript or sleep while you wait.'

/** The note invoke_agent returns when the prompt went but no wait opened. */
export const INVOKE_NO_WAIT_NOTE =
  'The prompt was delivered, but this session will not be notified when the target finishes. ' +
  'Read the session\'s transcript later with get_agent_session_transcript. Do not invoke again: that would start a duplicate run.'

/** The task that looks at every open wait's callee: once after start, and again after a notice that could not go. */
export const SESSION_WAITS_SWEEP_TASK = 'agent.session-waits-sweep'
const SWEEP_RETRY_MS = 60_000
/** How soon a look that found another holding the wait's claim, or failed before it, tries again with what it saw. */
const CONTENDED_RETRY_MS = 5_000

const waiterOf = ({ agentSlug, sessionId }: SessionRef) => ({ type: 'session' as const, agentSlug, sessionId })

function waitingOnSession({ agentSlug, sessionId }: SessionRef): Promise<SessionWait[]> {
  return sessionWaits.waitingOn('agent-session', onKey({ kind: 'agent-session', agentSlug, sessionId }))
}

function heldCards(live: SessionLiveState, sessionId: string): string[] {
  return live.openRequests.filter((request) => PARKED_CALL_KINDS.has(request.kind) && request.scope.sessionId === sessionId).map((request) => request.id)
}

function openAsks(live: SessionLiveState, sessionId: string): string[] {
  return live.openRequests.filter((request) => request.scope.sessionId === sessionId).map((request) => request.id)
}

/** What a wait on a continued session counts from, read before the prompt goes: its last reply and the requests it has open. */
export async function calleeBaseline(callee: AgentReference, sessionId: string): Promise<Pick<SessionWaitData, 'replyBoundary' | 'cardsBefore'>> {
  const [reply, live] = await Promise.all([callee.messages.findLastEntry(sessionId, { kind: 'assistant' }), callee.sessions.live(sessionId)])
  return { ...(reply ? { replyBoundary: reply.uuid } : {}), cardsBefore: openAsks(live, sessionId) }
}

/**
 * Opens the waiter's wait once the callee has the prompt, replacing one it
 * held on the same session, then looks at the callee once: it may have
 * settled before the row existed. False when no row opened: the prompt went,
 * so the invoke succeeds without a notice rather than invite a duplicate run.
 */
export async function openCalleeWait(wait: Omit<SessionWaitData, 'noted'>): Promise<boolean> {
  const callee = await agents.require(wait.on.agentSlug)
  try {
    followed.add((await sessionWaits.open({ ...wait, noted: [] })).id)
  } catch (error) {
    captureException(error, { tags: { area: 'x-agent', op: 'open-wait' } })
    trackServerEvent('session_wait', { outcome: 'open_failed', agentSlug: wait.waiter.agentSlug, targetAgentSlug: wait.on.agentSlug })
    return false
  }
  // Counted when it opens only, as a schedule is when it is created.
  trackServerEvent('session_wait', { outcome: 'opened', agentSlug: wait.waiter.agentSlug, targetAgentSlug: wait.on.agentSlug })
  background(async () => {
    await announceWaits(wait)
    // Idle with a reply newer than the prompt: its settle went out before the row existed, and
    // this look answers it. Idle with none has not started, as session-run.ts's waitForSettle reads it.
    // Running, a reply is not a finish: its own settle is still to come.
    const idle = !(await callee.sessions.live(wait.on.sessionId)).isActive
    const replied = idle && await readLastAssistantReply(callee, wait.on.sessionId, { boundaryUuid: wait.replyBoundary, attempts: 1 })
    await lookAtCallee(wait.on, replied ? { outcome: 'completed', at: heardAt() } : undefined, { inferred: true })
  }, { name: 'session-waits.open-look' })
  return true
}

let lastHeardAt = 0
/** When the host heard a callee's settle or turn start: strictly increasing, so two heard in one millisecond still order. */
function heardAt(): number {
  lastHeardAt = Math.max(Date.now(), lastHeardAt + 1)
  return lastHeardAt
}

/** The callee's actor reported how a turn ended. */
export async function afterCalleeSettled({ agentSlug, sessionId, outcome }: { agentSlug: string; sessionId: string; outcome: SessionTurnOutcome }): Promise<void> {
  await lookAtCallee({ agentSlug, sessionId }, { outcome: outcome.status, ...(outcome.error ? { error: outcome.error } : {}), at: heardAt() })
}

/**
 * The callee's activity changed: it went idle (a settle's outcome came with
 * `sessionSettled`), started or stopped waiting on a person, or started a
 * turn, after which an outcome heard before is no longer its last.
 */
export async function afterCalleeEvent(event: { type: string; agentSlug: string; sessionId: string; provisional?: unknown }): Promise<void> {
  // A provisional mark and its undo are an attach replaying the last turn's end: no turn starts or ends.
  if (event.provisional === true || !['session_idle', 'session_awaiting_input', 'session_input_provided', 'session_active'].includes(event.type)) return
  await lookAtCallee({ agentSlug: event.agentSlug, sessionId: event.sessionId }, undefined, event.type === 'session_active' ? { turnAt: heardAt() } : {})
}

/** The waiter's session was read: a callee lost meanwhile answers now. */
export async function recheckWaiter(held: SessionWait[]): Promise<void> {
  for (const wait of held) await lookAtCallee(wait.on)
}

/** Every open wait's callee: once after start, and when a notice asked to be tried again. */
export async function sweepWaits(): Promise<void> {
  const waits = await sessionWaits.all()
  const open = new Set(waits.map((wait) => wait.id))
  for (const id of followed) if (!open.has(id)) followed.delete(id)
  const callees = new Map(waits.map((wait) => [`${wait.on.agentSlug}/${wait.on.sessionId}`, wait.on]))
  for (const on of callees.values()) await lookAtCallee(on)
}

/**
 * A session, or with no session id an agent, was deleted: its own waits go,
 * and whoever waited on it hears `deleted`.
 */
export async function closeWaitsOf(agentSlug: string, sessionId?: string): Promise<void> {
  const waits = sessionId
    ? [...await sessionWaits.heldBy(waiterOf({ agentSlug, sessionId })), ...await waitingOnSession({ agentSlug, sessionId })]
    : await sessionWaits.touching(agentSlug)
  for (const wait of waits) {
    const deletedWaiter = wait.waiter.agentSlug === agentSlug && (!sessionId || wait.waiter.sessionId === sessionId)
    if (deletedWaiter) await closeWait(wait)
    // Sent in the background: a delete never waits on waking the waiter.
    else background(() => deliverWait(wait.id, { kind: 'finished', outcome: 'deleted' }), { name: 'session-waits.deleted-notice' })
  }
}

/**
 * The person stopped the waiter's waits: they close, the waiter hears
 * nothing, and the sessions it waited on run on. The waiter may itself be a
 * callee paused on these waits, so it is looked at again. With `waitId`, only
 * that wait, and only if the waiter holds it. True when a wait closed.
 */
export async function stopWaitsOf(waiter: SessionRef, waitId?: string): Promise<boolean> {
  let closed = false
  for (const wait of await sessionWaits.heldBy(waiterOf(waiter))) {
    if (waitId && wait.id !== waitId) continue
    if (await closeWait(wait)) closed = true
  }
  if (closed) await lookAtCallee(waiter)
  return closed
}

/**
 * The waits whose callee this process follows: it opened them, or attached
 * their callee once. A wait from before a restart is not here until a look
 * attaches its callee.
 */
const followed = new Set<string>()
/** The callees a look is attaching now: another look waits for it rather than read them as idle. */
const attaching = new Set<string>()

/**
 * Looks at the callee for the sessions waiting on it: after a settle
 * (`settled`, or `inferred` from its reply, which judges but is never
 * stored), when it started a turn (`turnAt`, when the host heard it), when its
 * activity changed, or when a wait it held ended. A finish notice already
 * composed is sent as it is, without looking again. A look with no settle in
 * hand first attaches the callee of a wait this process does not follow.
 */
export async function lookAtCallee(on: SessionRef, settled?: Settle, { turnAt, inferred = false }: { turnAt?: number; inferred?: boolean } = {}): Promise<void> {
  const waits = await waitingOnSession(on)
  if (waits.length === 0) return
  const key = `${on.agentSlug}/${on.sessionId}`
  if (!settled && attaching.has(key)) {
    // The attaching look judges the callee; a turn start heard meanwhile is still recorded.
    if (turnAt) for (const wait of waits) await deliverWait(wait.id, undefined, { turnAt })
    await lookAgainSoon()
    return
  }
  const attachNow = !settled && waits.some((wait) => !followed.has(wait.id))
  if (attachNow) {
    attaching.add(key)
    for (const wait of waits) followed.add(wait.id)
  }
  let look: Awaited<ReturnType<typeof calleeLook>> | undefined
  try {
    look = waits.every((wait) => wait.notice) ? undefined : await calleeLook(on, attachNow)
  } finally {
    if (attachNow) attaching.delete(key)
  }
  for (const wait of waits) {
    if (wait.notice || !look) {
      await deliverWait(wait.id, undefined)
      continue
    }
    // Just attached: its replayed settle, or the next look, judges it.
    if (look === 'attached') continue
    const verdict: CalleeVerdict = look === 'deleted' ? { kind: 'finished', outcome: 'deleted' } : judgeCallee(wait, look, settled, Date.now())
    // Idle inside the lost rule's minute: no event will come, so the sweep looks again and the rule fires.
    if (verdict.kind === 'running' && look !== 'deleted' && !look.running) await lookAgainSoon()
    await deliverWait(wait.id, verdict, { ...(settled && !inferred ? { settled } : {}), ...(turnAt ? { turnAt } : {}) })
  }
  if (look === 'attached') await lookAgainSoon()
}

async function calleeLook(on: SessionRef, attach: boolean): Promise<CalleeLook | 'deleted' | 'attached'> {
  const actor = await agents.get(on.agentSlug)
  const session = actor && await actor.sessions.get(on.sessionId)
  if (!actor || !session) return 'deleted'
  // A host that restarted follows no session yet: one still running in its
  // container would read as idle. Attach, replaying its last turn's end.
  if (attach && !(await actor.sessions.live(on.sessionId)).streamAttached && (await actor.container.status()).status === 'running') {
    try {
      await actor.sessions.attach(on.sessionId, { replayTerminal: true })
    } catch (error) {
      captureException(error, { tags: { area: 'x-agent', op: 'wait-attach' }, extra: { agentSlug: on.agentSlug } })
    }
    return 'attached'
  }
  const [live, wake, ownWaits] = await Promise.all([
    actor.sessions.live(on.sessionId),
    getPendingWakeForSession(on.agentSlug, on.sessionId),
    sessionWaits.heldBy(waiterOf(on)),
  ])
  return {
    running: live.isActive,
    asks: live.isActive && live.isAwaitingInput ? openAsks(live, on.sessionId) : [],
    lastActivityAt: session.lastActivityAt.getTime(),
    waits: [
      ...(wake ? [{ cause: 'wake' as const, openedAt: wake.createdAt.getTime(), resumesAt: wake.nextExecutionAt.getTime() }] : []),
      ...ownWaits.map((own) => ({ cause: 'wait' as const, openedAt: own.createdAt.getTime() })),
    ],
    cards: heldCards(live, on.sessionId),
  }
}

/** What a look changes on the row besides its notices: the settle it heard, or when the callee started a new turn. */
interface HeardChange {
  settled?: Settle
  turnAt?: number
  /** A look that failed before the claim tries again once with what it heard. */
  retried?: boolean
}

/**
 * The one deliverer of a wait's notices, every row write under the wait's
 * claim, as `deliverSessionWake` delivers a wake. It re-reads the row and
 * records the latest settle heard after the latest turn start, by when the
 * host heard each; a pause sends one note per new cause, then records it; a
 * finish composes its notice once, saying so if the reply cannot be read, and
 * stores it, and every try sends that stored notice. A row Stop deleted or a
 * re-invoke replaced meanwhile sends nothing. Delivered: a receipt, with its
 * event, then the row goes, so a failed delete is retried as a delete. A
 * failure is classed by what the delivery says (`deliveryFailure`):
 * unreachable is tried again by the sweep for a wake's retry window, counted
 * from the first failed send (a pause note past it is recorded as given);
 * refused or possibly delivered is not sent again. A look that finds another
 * holding the claim tries again shortly with what it saw, and one that fails
 * before reaching it, once.
 */
async function deliverWait(id: string, verdict: CalleeVerdict | undefined, heard: HeardChange = {}): Promise<void> {
  if (verdict?.kind === 'running' && !heard.settled && !heard.turnAt) return
  const tryAgainShortly = (next: HeardChange) => background(async () => {
    await new Promise((resolve) => setTimeout(resolve, CONTENDED_RETRY_MS))
    await deliverWait(id, verdict, next)
  }, { name: 'session-waits.contended-look' })
  try {
    const row = await sessionWaits.get(id)
    if (!row) return
    // The waiter's agent is gone: nothing holds its claim, and nobody is left to tell.
    if (!(await agents.get(row.waiter.agentSlug))) {
      await closeWait(row)
      return
    }
    // A pause note's reply is read outside the claim.
    const pauseReply = verdict?.kind === 'paused' && !row.notice && verdict.causes.some((cause) => !row.noted.includes(cause)) ? await calleeReply(row, { attempts: 1 }) : undefined
    const result = await withClaim(row.waiter.agentSlug, `wait:${id}`, async (actor) => {
      let wait = await sessionWaits.get(id)
      if (!wait) return
      const { waiter, on } = wait
      // Its notice went, or may have, and only the delete failed: delete, never send again.
      if (wait.delivered || !(await actor.sessions.metadata(waiter.sessionId))) {
        await closeWait(wait)
        return
      }
      const save = async (changes: Partial<SessionWaitData>) => {
        wait = { ...wait!, ...changes }
        return sessionWaits.update(id, wait)
      }
      // Ordered by when the host heard each, not by which look saves first: a settle heard before the latest turn start is an earlier turn's.
      if (!wait.notice && heard.turnAt && heard.turnAt > (wait.turnAt ?? 0)) await save({ turnAt: heard.turnAt, settled: wait.settled && wait.settled.at > heard.turnAt ? wait.settled : undefined })
      if (!wait.notice && heard.settled && heard.settled.at > (wait.turnAt ?? 0)) await save({ settled: heard.settled })
      if ((!verdict || verdict.kind === 'running') && !wait.notice) return
      // A host notice joins the waiter's turn without settling the asks it has open. Stop deletes
      // the row outside this claim: a wait it closed while the notice was composed sends nothing.
      const deliver = async (content: string) => {
        if (!(await sessionWaits.get(id))) return false
        await actor.messages.deliver({
          sessionId: waiter.sessionId,
          content,
          uuid: randomUUID(),
          options: { shouldQuery: true },
          cancelAwaiting: false,
          keepOpenRequests: true,
          context: { sender: automatedSender(id) },
        })
        return true
      }
      try {
        if (!wait.notice && verdict?.kind === 'paused') {
          const fresh = verdict.causes.filter((cause) => !wait!.noted.includes(cause))
          if (fresh.length === 0 || !pauseReply) return
          const { callee, reply } = pauseReply
          try {
            if (!(await deliver(pauseNotice(on, callee?.name, fresh, verdict.resumesAt, reply?.content)))) return
          } catch (error) {
            captureException(error, { tags: { area: 'x-agent', op: 'wait-notice' }, extra: { waitId: id } })
            const failure = deliveryFailure(error)
            // Certainly not sent: its causes stay unnoted and the sweep tries again, for a window. Refused or possibly sent: noted, never sent twice.
            if ((!failure || failure.code === 'unavailable') && (await retryInWindow(wait))) return
          }
          // Noted: a later notice that fails counts its own window, as the finish notice does.
          await save({ noted: [...wait.noted, ...fresh], firstFailedAt: undefined })
          return
        }
        if (!wait.notice && verdict?.kind === 'finished') {
          // Composed once with the outcome heard: a reply that cannot be read is said so, never a reason to judge again.
          const { callee, reply, unread } = verdict.outcome === 'deleted' ? { callee: await agents.get(on.agentSlug).catch(() => undefined), reply: null, unread: false } : await calleeReply(wait)
          // A settle nobody heard (it went out before the row existed) shows its error in the reply.
          const outcome: WaitOutcome = verdict.outcome === 'completed' && reply?.isApiErrorMessage ? 'failed' : verdict.outcome
          await save({ notice: { text: finishNotice(on, callee?.name, outcome, { error: verdict.error, lastMessage: reply?.content, unread }), outcome }, firstFailedAt: undefined })
        }
        if (!wait.notice || !(await deliver(wait.notice.text))) return
      } catch (error) {
        await afterFailedSend(wait, error)
        return
      }
      // Sent: the receipt first, so a failed delete is retried as a delete.
      await save({ delivered: true })
      await closeWait(wait)
    })
    // The claim is a try-lock: this look runs again once the holder is likely done.
    if (result && 'outcome' in result) tryAgainShortly(heard)
  } catch (error) {
    // The row or the waiter could not be read: the sweep looks again, and a settle or turn start heard is not dropped meanwhile.
    captureException(error, { tags: { area: 'x-agent', op: 'wait-notice' }, extra: { waitId: id } })
    if ((heard.settled || heard.turnAt) && !heard.retried) tryAgainShortly({ ...heard, retried: true })
    await lookAgainSoon()
  }
}

/** The callee and its last reply since the prompt. A failed read is reported and said so, never a reason to judge again. */
async function calleeReply(wait: SessionWait, options: { attempts?: number } = {}): Promise<{ callee?: AgentReference; reply: LastAssistantReply | null; unread: boolean }> {
  try {
    const callee = await agents.get(wait.on.agentSlug)
    if (!callee) return { reply: null, unread: false }
    try {
      return { callee, reply: await readLastAssistantReply(callee, wait.on.sessionId, { boundaryUuid: wait.replyBoundary, ...options }), unread: false }
    } catch (error) {
      captureException(error, { tags: { area: 'x-agent', op: 'wait-reply' }, extra: { waitId: wait.id } })
      return { callee, reply: null, unread: true }
    }
  } catch (error) {
    // The notice names the slug instead: a failed lookup never costs the outcome heard.
    captureException(error, { tags: { area: 'x-agent', op: 'wait-reply' }, extra: { waitId: wait.id } })
    return { reply: null, unread: true }
  }
}

/** Under the claim: what a failed send leaves, by what the delivery says about it. */
async function afterFailedSend(wait: SessionWait, error: unknown): Promise<void> {
  captureException(error, { tags: { area: 'x-agent', op: 'wait-notice' }, extra: { waitId: wait.id } })
  const failure = deliveryFailure(error)
  // The waiter may have the notice: it is not sent twice.
  if (failure?.accepted === 'unknown') {
    await sessionWaits.update(wait.id, { ...wait, delivered: true })
    await closeWait(wait)
    return
  }
  // Refused: not sent again. Unreachable, or not a delivery failure: tried again by the sweep for a wake's retry window.
  if ((failure && failure.code !== 'unavailable') || !(await retryInWindow(wait))) await closeWait(wait)
}

/** Under the claim: a notice that certainly did not go is tried again by the sweep, until a wake's retry window after its first failure. False once past it. */
async function retryInWindow(wait: SessionWait): Promise<boolean> {
  const firstFailedAt = wait.firstFailedAt ?? Date.now()
  if (Date.now() - firstFailedAt > WAKE_RETRY_WINDOW_MS) return false
  if (firstFailedAt !== wait.firstFailedAt) await sessionWaits.update(wait.id, { ...wait, firstFailedAt })
  await lookAgainSoon()
  return true
}

/**
 * A row opening or closing changes what two sessions show: the waiter's (what
 * it waits on, refetched as for a pending wake), and the one it waits on,
 * whose header shows the waiting agent as here. Best effort: a failure here
 * must not undo or cut short what changed the row.
 */
async function announceWaits(wait: Pick<SessionWaitData, 'waiter' | 'on'>): Promise<void> {
  try {
    globalFeed.publish({ type: 'session_updated', agentSlug: wait.waiter.agentSlug, sessionId: wait.waiter.sessionId })
    // On the waited-on agent's channel: only people who can open it hear of it.
    globalFeed.publish({ type: 'session_updated', agentSlug: wait.on.agentSlug, sessionId: wait.on.sessionId })
    await (await agents.get(wait.waiter.agentSlug))?.sessions.broadcastUpdate(wait.waiter.sessionId)
  } catch (error) {
    captureException(error, { tags: { area: 'x-agent', op: 'announce-wait' } })
  }
}

/** Deletes the row and tells both sessions: true for the one call that deleted it. */
async function closeWait(wait: Pick<SessionWait, 'id' | 'waiter' | 'on'>): Promise<boolean> {
  const closed = await sessionWaits.close(wait.id)
  followed.delete(wait.id)
  if (closed) await announceWaits(wait)
  return closed
}

/** When this process last asked the sweep to run: a later ask never postpones it, as `at` replaces the job. */
let sweepDueAt = 0

/** The sweep looks at every open wait again in a minute, or sooner if it is already due sooner. */
export async function lookAgainSoon(): Promise<void> {
  if (!isBackgroundWorkInitialized() || !taskManager().handles(SESSION_WAITS_SWEEP_TASK)) return
  const at = Date.now() + SWEEP_RETRY_MS
  if (sweepDueAt > Date.now() && sweepDueAt <= at) return
  sweepDueAt = at
  await taskManager().at(at, SESSION_WAITS_SWEEP_TASK, { taskType: SESSION_WAITS_SWEEP_TASK, payload: {} })
}

export async function cancelSweep(): Promise<void> {
  sweepDueAt = 0
  await taskManager().cancel(SESSION_WAITS_SWEEP_TASK)
}
