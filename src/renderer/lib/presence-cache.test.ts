// @vitest-environment jsdom
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createInvalidationCoalescer } from './invalidation-coalescer'
import { agentPresenceQueryKey, handlePresenceChange, presenceRefetchInterval } from './presence-cache'

const queryKey = agentPresenceQueryKey('agent')
const hint = { type: 'agent_presence_changed', agentSlug: 'agent' }
const person = (n: number) => ({
  id: 'sam', name: 'Sam', order: { generation: 'aaaaaaaaaaaaaaaa', sequence: n }, since: n, place: { kind: 'session', sessionId: 's' + n },
})
const move = (n: number) => {
  const { id, order, since, place } = person(n)
  return { ...hint, move: { userId: id, order, places: [{ since, place }] } }
}

let client: QueryClient
let confirmations: ReturnType<typeof createInvalidationCoalescer>
const receive = (event: unknown) => handlePresenceChange(client, confirmations, event)

beforeEach(() => {
  vi.useFakeTimers()
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  confirmations = createInvalidationCoalescer(client, 500)
})

afterEach(() => {
  client.clear()
  vi.useRealTimers()
})

it.each(['initial load', 'periodic refresh'])('keeps an 800 ms %s moving forward during ten seconds of moves', async phase => {
  const pending = Promise.withResolvers<ReturnType<typeof person>[]>()
  const read = vi.fn(() => pending.promise)
  const observer = new QueryObserver(client, {
    queryKey, queryFn: read, refetchInterval: presenceRefetchInterval, staleTime: 30_000,
    initialData: phase === 'initial load' ? undefined : [person(0)],
  })
  const stop = observer.subscribe(() => {})
  try {
    if (phase === 'periodic refresh') await vi.advanceTimersByTimeAsync(60_000)
    expect(read).toHaveBeenCalledTimes(1)
    for (let i = 1; i <= 3; i++) {
      await vi.advanceTimersByTimeAsync(250)
      receive(move(i))
    }
    await vi.advanceTimersByTimeAsync(50)
    pending.resolve([person(0)])
    await vi.advanceTimersByTimeAsync(0)
    expect(observer.getCurrentResult().data).toEqual([person(3)])
    for (let i = 4; i <= 40; i++) {
      await vi.advanceTimersByTimeAsync(i === 4 ? 200 : 250)
      receive(move(i))
    }
    await vi.advanceTimersByTimeAsync(600)
    expect(observer.getCurrentResult().data).toEqual([person(40)])
    expect(read).toHaveBeenCalledTimes(1)
  } finally { stop() }
})

it.each(['legacy', 'overflow'])('coalesces one follow-up read after a pending snapshot with %s events', async reason => {
  const pending = Promise.withResolvers<ReturnType<typeof person>[]>()
  const read = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue([person(65)])
  const observer = new QueryObserver(client, { queryKey, queryFn: read })
  const stop = observer.subscribe(() => {})
  try {
    if (reason === 'overflow') {
      for (let i = 1; i <= 65; i++) receive(move(i))
    } else {
      receive(hint)
      receive(move(3))
    }
    await vi.advanceTimersByTimeAsync(800)
    expect(read).toHaveBeenCalledTimes(1)
    pending.resolve([person(0)])
    await vi.advanceTimersByTimeAsync(600)
    expect(read).toHaveBeenCalledTimes(2)
    expect(observer.getCurrentResult().data).toEqual([person(65)])
  } finally { stop() }
})

it('drops queued moves if a query is replaced before the read settles', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof person>[]>()
  const old = client.fetchQuery({ queryKey, queryFn: () => pending.promise }).catch(() => undefined)
  receive(move(1))
  client.removeQueries({ queryKey })
  client.setQueryData(queryKey, [person(0)])
  pending.resolve([person(0)])
  await old
  await vi.advanceTimersByTimeAsync(600)
  expect(client.getQueryData(queryKey)).toEqual([person(0)])
  expect(client.getQueryState(queryKey)?.isInvalidated).toBe(false)
})

it.each(['idle', 'pending'])('ignores a repeated last departure with the roster %s without delaying another person', async phase => {
  const roster = [person(0), { ...person(0), id: 'lee', name: 'Lee' }]
  client.setQueryData(queryKey, roster)
  const snapshot = Promise.withResolvers<typeof roster>()
  const read = vi.fn(() => snapshot.promise)
  const observer = new QueryObserver(client, { queryKey, queryFn: read, staleTime: 30_000 })
  const stop = observer.subscribe(() => {})
  try {
    const pending = phase === 'pending' ? observer.refetch() : undefined
    const left = { ...hint, move: { ...move(1).move, userId: 'lee', places: [] } }
    receive(left)
    receive(left)
    receive(move(2))
    snapshot.resolve(roster)
    await pending
    expect(client.getQueryData(queryKey)).toEqual([person(2)])
    await vi.advanceTimersByTimeAsync(600)
    expect(read).toHaveBeenCalledTimes(phase === 'pending' ? 1 : 0)
  } finally { stop() }
})

it('ignores a duplicate already covered by the response and applies the next move', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof person>[]>()
  const result = client.fetchQuery({ queryKey, queryFn: () => pending.promise })
  receive(move(1))
  receive(move(2))
  receive(move(2))
  pending.resolve([person(1)])
  await result
  await vi.advanceTimersByTimeAsync(600)
  expect(client.getQueryData(queryKey)).toEqual([person(2)])
  expect(client.getQueryState(queryKey)?.isInvalidated).toBe(false)
})

it.each(['failure', 'cancellation'])('leaves the previous roster stale after a pending read ends in %s', async reason => {
  client.setQueryData(queryKey, [person(0)])
  const pending = Promise.withResolvers<ReturnType<typeof person>[]>()
  const read = vi.fn(() => pending.promise)
  const result = client.fetchQuery({ queryKey, queryFn: read })
  receive(move(1))
  if (reason === 'failure') pending.reject(new Error('offline'))
  else await client.cancelQueries({ queryKey })
  await result.catch(() => undefined)
  await vi.advanceTimersByTimeAsync(600)
  expect(read).toHaveBeenCalledTimes(1)
  expect(client.getQueryData(queryKey)).toEqual([person(0)])
  expect(client.getQueryState(queryKey)?.isInvalidated).toBe(true)
})

it('holds the last snapshot when an old move follows a return hint during the confirmation delay', async () => {
  const read = vi.fn().mockResolvedValue([person(3)])
  const observer = new QueryObserver(client, { queryKey, initialData: [person(1)], queryFn: read, staleTime: Infinity })
  const stop = observer.subscribe(() => {})
  try {
    receive(hint)
    await vi.advanceTimersByTimeAsync(30)
    receive(move(2))
    expect(client.getQueryData(queryKey)).toEqual([person(1)])
    expect(client.getQueryState(queryKey)?.isInvalidated).toBe(true)
    await vi.advanceTimersByTimeAsync(470)
    expect(client.getQueryData(queryKey)).toEqual([person(3)])
    expect(read).toHaveBeenCalledTimes(1)
  } finally { stop() }
})

it.each(['completed', 'pending'])('does not restart a %s remount read for a prior confirmation', async state => {
  client.setQueryData(queryKey, [person(1)])
  receive(hint)
  const pending = Promise.withResolvers<ReturnType<typeof person>[]>()
  const read = vi.fn(() => pending.promise)
  const observer = new QueryObserver(client, { queryKey, queryFn: read, staleTime: Infinity })
  const stop = observer.subscribe(() => {})
  try {
    expect(read).toHaveBeenCalledTimes(1)
    if (state === 'completed') pending.resolve([person(3)])
    await vi.advanceTimersByTimeAsync(600)
    pending.resolve([person(3)])
    await vi.advanceTimersByTimeAsync(0)
    expect(client.getQueryData(queryKey)).toEqual([person(3)])
    expect(read).toHaveBeenCalledTimes(1)
    expect(client.getQueryState(queryKey)?.isInvalidated).toBe(false)
  } finally { stop() }
})

it('treats old random versions, invalid counters and duplicate places as plain hints', () => {
  const { move: change } = move(2)
  for (const invalid of [
    { userId: change.userId, previous: 'aaaaaaaaaaaa0000', version: 'aaaaaaaaaaaa0001', ...change.places[0] },
    { ...change, order: { ...change.order, sequence: -1 } },
    { ...change, order: { ...change.order, sequence: Number.MAX_SAFE_INTEGER + 1 } },
    { ...change, places: [...change.places, ...change.places] },
  ]) {
    client.setQueryData(queryKey, [person(1)])
    receive({ ...hint, move: invalid })
    expect(client.getQueryData(queryKey)).toEqual([person(1)])
    expect(client.getQueryState(queryKey)?.isInvalidated).toBe(true)
  }
})
