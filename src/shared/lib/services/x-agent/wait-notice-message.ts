import type { SessionRef } from '@shared/lib/session-waits'
import { WAIT_OUTCOMES, type PauseCause, type WaitOutcome } from '@shared/lib/session-waits/session-wait-schema'
import { SYSTEM_MESSAGE_PREFIX } from '@shared/lib/utils/system-message'

const PREFIX = `${SYSTEM_MESSAGE_PREFIX}Agent `
const LOST_DETAIL = 'went idle without a result the app heard. You will not be notified again: read its transcript to see where it stopped.'
const LINE_BREAK = /\r\n|\r|\n|\u2028|\u2029/
const NAME_LIMIT = 80
const ERROR_LIMIT = 200

const PAUSE_REASONS: Record<Exclude<PauseCause, 'wake'>, string> = {
  wait: 'it is waiting on another agent',
  person: 'it is waiting for a person',
}

/** Keep the host's label on one line and quote each line of the callee's reply. */
function calleeLabel(on: SessionRef, name: string | undefined): string {
  return name ? `${JSON.stringify(name.replace(/\s+/g, ' ').trim().slice(0, NAME_LIMIT))} (${on.agentSlug}, session ${on.sessionId})` : `${on.agentSlug} (session ${on.sessionId})`
}

function quoted(lastMessage: string): string {
  return `\nIts last message:\n${lastMessage.split(LINE_BREAK).map((line) => `> ${line}`).join('\n')}`
}

export function finishNotice(on: SessionRef, name: string | undefined, outcome: WaitOutcome, { error, lastMessage, unread = false }: { error?: string; lastMessage?: string; unread?: boolean } = {}): string {
  // Lost is only what the host knows: no settle heard. The callee may have finished, or its script may run on.
  const detail = outcome === 'lost'
    ? LOST_DETAIL
    : `finished: ${outcome}${error ? ` (${JSON.stringify(error.replace(/\s+/g, ' ').trim().slice(0, ERROR_LIMIT))})` : ''}.`
  const header = `${PREFIX}${calleeLabel(on, name)} ${detail}`
  if (unread) return `${header}\nIts last message could not be read.`
  return lastMessage === undefined ? header : `${header}${quoted(lastMessage)}`
}

export function pauseNotice(on: SessionRef, name: string | undefined, causes: PauseCause[], resumesAt: number | undefined, lastMessage: string | undefined): string {
  const reasons = causes.map((cause) => cause !== 'wake'
    ? PAUSE_REASONS[cause]
    : `it scheduled a wake-up${resumesAt ? ` for ${new Date(resumesAt).toISOString()}` : ''}`).join('; ')
  const header = `${PREFIX}${calleeLabel(on, name)} paused: ${reasons}. You will be notified when it finishes.`
  return lastMessage === undefined ? header : `${header}${quoted(lastMessage)}`
}

interface WaitFinishNotice extends SessionRef {
  name?: string
  outcome: WaitOutcome
}

/** Read the host's header in a persisted notice. The callee's quoted reply is for the caller agent. */
export function parseWaitFinishNotice(text: string): WaitFinishNotice | null {
  if (!text.startsWith(PREFIX)) return null
  const [header] = text.slice(PREFIX.length).split(LINE_BREAK, 1)
  const match = /^(?:("(?:[^"\\]|\\.)*") \(([^,()\s]+), session ([^()\s]+)\)|([^()\s]+) \(session ([^()\s]+)\)) (.+)$/.exec(header)
  if (!match) return null
  const [, nameJson, namedSlug, namedSession, unnamedSlug, unnamedSession, detail] = match
  const status = /^finished: (\w+)(?: \("(?:[^"\\]|\\.)*"\))?\.$/.exec(detail)?.[1]
  const outcome = detail === LOST_DETAIL ? 'lost' : WAIT_OUTCOMES.find(value => value !== 'lost' && value === status)
  if (!outcome) return null
  try {
    const name: unknown = nameJson === undefined ? undefined : JSON.parse(nameJson)
    if (name !== undefined && typeof name !== 'string') return null
    return { name: name?.trim() || undefined, agentSlug: namedSlug ?? unnamedSlug, sessionId: namedSession ?? unnamedSession, outcome }
  } catch {
    return null
  }
}
