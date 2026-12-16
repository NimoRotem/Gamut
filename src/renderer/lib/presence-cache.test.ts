// @vitest-environment jsdom
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createInvalidationCoalescer } from './invalidation-coalescer'
import { agentPresenceQueryKey, handlePresenceChange, presenceRefetchInterval } from './presence-cache'

const queryKey = agentPresenceQueryKey('agent')
const hint = { type: 'agent_presence_changed', agentSlug: 'agent' }
const version = (n: number) => String(n).padStart(16, '0')
const person = (n: number) => ({
  id: 'sam', name: 'Sam', version: version(n), since: n, place: { kind: 'session', sessionId: 's' + n },
})
const move = (n: number) => {
  const { id, version, since, place } = person(n)
  return { ...hint, move: { userId: id, previous: person(n - 1).version, version, since, place } }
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

it.each(['legacy', 'gap', 'overflow'])('coalesces one follow-up read after a pending snapshot with %s events', async reason => {
  const pending = Promise.withResolvers<ReturnType<typeof person>[]>()
  const read = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue([person(65)])
  const observer = new QueryObserver(client, { queryKey, queryFn: read })
  const stop = observer.subscribe(() => {})
  try {
    if (reason === 'overflow') {
      for (let i = 1; i <= 65; i++) receive(move(i))
    } else {
      receive(reason === 'legacy' ? hint : move(2))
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
