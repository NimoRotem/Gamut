import type { Query, QueryClient } from '@tanstack/react-query'
import {
  PRESENCE_HEARTBEAT_MS, presenceChangedEventSchema, samePresenceOrder,
  type PresenceMove, type PresentPerson,
} from '@shared/lib/presence/presence-schema'
import type { InvalidationCoalescer } from './invalidation-coalescer'
import { writeSnapshotPatch, type SnapshotChange } from './query-snapshot'

export const agentPresenceQueryKey = (agentSlug: string) => ['agent-presence', agentSlug] as const

const REFRESH_MS = 2 * PRESENCE_HEARTBEAT_MS

// TanStack restarts the interval on every setQueryData. Anchor it to the
// last real snapshot or a busy agent could postpone expiry checks forever.
export function presenceRefetchInterval({ state }: { state: { dataUpdatedAt: number; status: string } }) {
  if (state.status !== 'success') return REFRESH_MS
  return Math.max(1000, REFRESH_MS - (Date.now() - state.dataUpdatedAt))
}

function applyMove(here: PresentPerson[], move: PresenceMove): SnapshotChange<PresentPerson[]> {
  const matches = here.filter(person => person.id === move.userId)
  // The last departure removes the row that carried its sequence.
  if (!matches.length && !move.places.length) return { action: 'ignore' }
  const prior = matches[0]?.order
  if (!prior || prior.generation !== move.order.generation
    || matches.some(row => row.details || !samePresenceOrder(row.order, prior))
    || here.some(row => row.since === undefined)) return { action: 'refetch' }
  // Each move replaces all this person's places on this agent, so gaps are safe.
  if (move.order.sequence <= prior.sequence) return { action: 'ignore' }
  const value = here.filter(row => row.id !== move.userId)
  for (const place of move.places) value.push({ ...matches[0], ...place, order: move.order })
  value.sort((a, b) => a.since! - b.since! || a.id.localeCompare(b.id))
  return { action: 'patch', value }
}

// When moves arrive faster than the roster can load, canceling every read
// can leave the page empty indefinitely. Hold one bounded batch per fetch.
// A plain hint or overflow means the entire batch needs a fresh snapshot.
const pendingMoves = new WeakMap<Promise<unknown>, PresenceMove[] | null>()

function reconcile(client: QueryClient, query: Query, confirmations: InvalidationCoalescer, moves: PresenceMove[] | null) {
  const { data, status, isInvalidated, dataUpdatedAt } = query.state
  const refresh = () => {
    // Don't let a delayed move update this snapshot while its replacement is queued.
    query.invalidate()
    confirmations.invalidate(query.queryKey, {
      exact: true,
      // A remount or focus may already have started or completed the read.
      predicate: current => current === query && current.state.isInvalidated && current.state.fetchStatus === 'idle',
    })
  }
  if (!moves || status !== 'success' || isInvalidated || Date.now() - dataUpdatedAt >= REFRESH_MS) return refresh()

  // Commit once, and only if every change is compatible with the snapshot.
  let here = data as PresentPerson[]
  for (const move of moves) {
    const change = applyMove(here, move)
    if (change.action === 'refetch') return refresh()
    if (change.action === 'patch') here = change.value
  }
  if (here !== data) writeSnapshotPatch(client, query, here)
}

export function handlePresenceChange(client: QueryClient, confirmations: InvalidationCoalescer, event: unknown) {
  const parsed = presenceChangedEventSchema.safeParse(event)
  if (!parsed.success) return
  const { agentSlug, move } = parsed.data
  const cache = client.getQueryCache()
  const query = cache.find({ queryKey: agentPresenceQueryKey(agentSlug), exact: true })
  if (!query) return
  const read = query.promise
  if (!read || query.state.fetchStatus === 'idle') return reconcile(client, query, confirmations, move ? [move] : null)

  const pending = pendingMoves.get(read)
  if (pending !== undefined) {
    if (pending && move && pending.length < 64) pending.push(move)
    else pendingMoves.set(read, null)
    return
  }
  pendingMoves.set(read, move ? [move] : null)
  // TanStack commits the snapshot before this continuation. A reconnect,
  // revocation or workspace switch can cancel it or replace the query.
  void read.then(() => {
    if (cache.get(query.queryHash) !== query || query.state.fetchStatus !== 'idle') return
    reconcile(client, query, confirmations, pendingMoves.get(read) ?? null)
  }, () => {
    // A canceled background fetch can restore its old, apparently fresh
    // roster. Mark it stale for remount without restarting a canceled read.
    if (cache.get(query.queryHash) === query && query.state.fetchStatus === 'idle') query.invalidate()
  })
}
