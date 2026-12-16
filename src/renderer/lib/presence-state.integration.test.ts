import { QueryClient } from '@tanstack/react-query'
import { expect, it, vi } from 'vitest'
import { handlePresenceChange, agentPresenceQueryKey } from './presence-cache'
import { readPresence, reportPresence } from '@shared/lib/presence/presence-store'

const agentSlug = 'agent'
const key = agentPresenceQueryKey(agentSlug)
function fixture(id: string) {
  const client = new QueryClient()
  const invalidate = vi.fn()
  const enter = (sessionId: string, tabId = 'primary-1') =>
    reportPresence(id, { state: 'here', tabId, location: { kind: 'session', sessionId, agentSlug } })
  const leave = (tabId: string) => reportPresence(id, { state: 'left', tabId, sequence: 20 })
  const read = async () => (await readPresence(new Map([[agentSlug, [id]]]))).get(agentSlug)!.map(
    ({ place, since, order }) => ({ id, place, since, order, name: id }))
  const receive = ({ move }: Awaited<ReturnType<typeof enter>>) =>
    handlePresenceChange(client, { invalidate, flush() {} }, { type: 'agent_presence_changed', agentSlug, move })
  const prime = async () => { await enter('A'); client.setQueryData(key, await read()) }
  return { client, enter, leave, receive, prime, read, current: () => client.getQueryData(key), invalidate }
}

it('accepts C followed by delayed B, without an intermediate B or another read', async () => {
  const f = fixture('reverse')
  await f.prime()
  const b = await f.enter('B')
  f.receive(await f.enter('C'))
  expect(f.current()).toEqual(await f.read())
  f.receive(b)
  expect(f.current()).toEqual(await f.read())
  expect(f.invalidate).not.toHaveBeenCalled()
})

it('replaces all and only this agent’s places, including the last departure', async () => {
  const f = fixture('overlap')
  await f.prime()
  const both = await f.enter('B', 'other-22')
  f.receive(both)
  expect(f.current()).toEqual(await f.read())
  f.receive(await f.leave('primary-1'))
  f.receive(both)
  expect(f.current()).toEqual(await f.read())
  f.receive(await f.leave('other-22'))
  expect(f.current()).toEqual([])
  expect(f.invalidate).not.toHaveBeenCalled()
  f.receive(both)
  expect(f.current()).toEqual([])
})

it('keeps equal-time places ordered across silent renewals and duplicate tabs', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    const f = fixture('same-time')
    await f.prime()
    f.receive(await f.enter('B', 'tab-extra'))
    const before = await f.read()
    vi.setSystemTime(Date.now() + 12_000)
    expect((await f.enter('A')).changedAgents).toEqual([])
    expect(await f.read()).toEqual(before)
    expect((await f.enter('A', 'tab-spare')).changedAgents).toEqual([])
    expect((await f.enter('A')).changedAgents).toEqual([])
    expect(await f.read()).toEqual(before)
    expect(f.current()).toEqual(before)
  } finally { vi.useRealTimers() }
})

it('keeps the order when a second tab silently shares a place with details', async () => {
  const post = (tabId: string) => reportPresence('dupe-details', {
    state: 'here', tabId, location: { kind: 'agent', page: 'home', agentSlug }, details: { typing: true },
  })
  const read = () => readPresence(new Map([[agentSlug, ['dupe-details']]]))
  await post('tab-first')
  const initial = await read()
  expect((await post('tab-extra')).changedAgents).toEqual([])
  expect(await read()).toEqual(initial)
})

it('recognizes an arrival already included in a reconnect snapshot and still accepts later moves', async () => {
  const f = fixture('reconnect')
  const arrival = await f.enter('A')
  f.client.setQueryData(key, await f.read())
  f.receive(arrival)
  f.receive(await f.enter('B'))
  expect(f.current()).toEqual(await f.read())
  expect(f.invalidate).not.toHaveBeenCalled()
})
