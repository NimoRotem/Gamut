// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { cleanup, render, renderHook } from '@testing-library/react'
import { useQuery } from '@tanstack/react-query'
import { PRESENCE_HEARTBEAT_MS, type PresentPerson } from '@shared/lib/presence/presence-schema'
import { PresenceHeartbeat, presenceLocationOf, usePeopleHereBySession } from './use-presence'
import { PresenceDetailsProvider, usePresenceDetails } from './use-presence-details'

const state = vi.hoisted(() => ({
  location: { selectedAgentSlug: 'revenue' as string | null, view: { kind: 'session', id: 's1' } as { kind: string; id?: string; slug?: string } },
  user: { isAuthMode: true },
  /** What the agent route resolves to: undefined while it has not. */
  resolve: (slug: string | undefined): string | undefined => slug,
}))
const apiFetch = vi.hoisted(() => vi.fn(async (_path: string, _init?: RequestInit) => new Response('{"ok":true}')))
vi.mock('@renderer/lib/api', () => ({ apiFetch }))
vi.mock('@renderer/router/use-route-location', () => ({ useRouteLocation: () => state.location }))
vi.mock('@renderer/context/user-context', () => ({ useUser: () => state.user }))
vi.mock('@renderer/hooks/use-agents', () => ({ useResolvedAgentId: (slug: string | undefined) => state.resolve(slug) }))
vi.mock('@tanstack/react-query', () => ({ useQuery: vi.fn(), useQueryClient: vi.fn() }))

type SentReport = { state: string; tabId: string; location?: { kind: string; agentSlug?: string; sessionId?: string; dashboardSlug?: string; page?: string }; details?: Record<string, unknown> }
/** Every report sent so far, as "state agent/where", plus details when there are any. */
function reports(): string[] {
  return apiFetch.mock.calls.map(([path, init]) => {
    expect(path).toBe('/api/presence')
    const body = JSON.parse(String(init?.body)) as SentReport
    const where = body.location
      ? ` ${body.location.agentSlug ?? 'app'}/${body.location.sessionId ?? body.location.dashboardSlug ?? body.location.page}`
      : ''
    return `${body.state}${where}${body.details ? ` ${JSON.stringify(body.details)}` : ''}`
  })
}
function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  document.dispatchEvent(new Event('visibilitychange'))
}

beforeEach(() => {
  vi.useFakeTimers()
  apiFetch.mockClear()
  vi.mocked(useQuery).mockReset()
  state.location = { selectedAgentSlug: 'revenue', view: { kind: 'session', id: 's1' } }
  state.user = { isAuthMode: true }
  state.resolve = slug => slug
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
})
afterEach(async () => {
  cleanup()
  await sent()
  vi.useRealTimers()
})

/** Lets the queued reports go out: each waits for the one before it. */
const sent = () => vi.advanceTimersByTimeAsync(0)

describe('presenceLocationOf', () => {
  it('maps every route to a location', () => {
    const at = (selectedAgentSlug: string | null, view: { kind: string; id?: string; slug?: string }) => presenceLocationOf({ selectedAgentSlug, view }, selectedAgentSlug ?? undefined)
    expect(at('revenue', { kind: 'session', id: 's1' })).toEqual({ kind: 'session', agentSlug: 'revenue', sessionId: 's1' })
    expect(at('revenue', { kind: 'dashboard', slug: 'q3' })).toEqual({ kind: 'dashboard', agentSlug: 'revenue', dashboardSlug: 'q3' })
    expect(at('revenue', { kind: 'home' })).toEqual({ kind: 'agent', agentSlug: 'revenue', page: 'home' })
    expect(at('revenue', { kind: 'secrets' })).toEqual({ kind: 'agent', agentSlug: 'revenue', page: 'secrets' })
    // A task's id is not part of the location: only the kind of page.
    expect(at('revenue', { kind: 'task', id: 'task-123' })).toEqual({ kind: 'agent', agentSlug: 'revenue', page: 'task' })
    expect(at(null, { kind: 'home' })).toEqual({ kind: 'app', page: 'home' })
    expect(at(null, { kind: 'notifications' })).toEqual({ kind: 'app', page: 'notifications' })
  })

  it('has no location while the route\'s agent has not resolved', () => {
    expect(presenceLocationOf({ selectedAgentSlug: 'revenue-display', view: { kind: 'home' } }, undefined)).toBeNull()
  })
})

describe('usePresenceHeartbeat', () => {
  it('renews on a new stream only when already visible and reporting', async () => {
    render(<PresenceHeartbeat />)
    await sent()
    window.dispatchEvent(new Event('presence-stream-ready'))
    await sent()
    expect(reports()).toEqual(['here revenue/s1', 'here revenue/s1'])
    setHidden(true)
    window.dispatchEvent(new Event('presence-stream-ready'))
    await sent()
    expect(reports()).toEqual(['here revenue/s1', 'here revenue/s1', 'left'])
  })

  it('reports on arrival and again every 30 seconds while the page is visible', async () => {
    render(<PresenceHeartbeat />)
    await sent()
    expect(reports()).toEqual(['here revenue/s1'])
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT_MS * 2)
    expect(reports()).toEqual(['here revenue/s1', 'here revenue/s1', 'here revenue/s1'])
  })

  it('uses one tab id for every report of this tab', async () => {
    const view = render(<PresenceHeartbeat />)
    await sent()
    view.unmount()
    await sent()
    const tabIds = apiFetch.mock.calls.map(([, init]) => (JSON.parse(String(init?.body)) as SentReport).tabId)
    expect(new Set(tabIds).size).toBe(1)
    expect(tabIds[0]!.length).toBeGreaterThanOrEqual(8)
  })

  it('moves between agents in one report and leaves once until an agent reopens', async () => {
    const view = render(<PresenceHeartbeat />)
    await sent()
    const go = async (selectedAgentSlug: string | null, routeView: { kind: string; id?: string; slug?: string }) => {
      state.location = { selectedAgentSlug, view: routeView }
      view.rerender(<PresenceHeartbeat />)
      await sent()
    }
    await go('revenue', { kind: 'dashboard', slug: 'q3' })
    await go('revenue', { kind: 'home' })
    await go('support', { kind: 'session', id: 's9' })
    await go(null, { kind: 'notifications' })
    await go(null, { kind: 'home' })
    setHidden(true)
    setHidden(false)
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT_MS * 3)
    expect(reports()).toEqual(['here revenue/s1', 'here revenue/q3', 'here revenue/home', 'here support/s9', 'left'])
    await go('support', { kind: 'session', id: 's9' })
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT_MS)
    expect(reports().slice(5)).toEqual(['here support/s9', 'here support/s9'])
  })

  it('sends nothing when the tab starts outside every agent', async () => {
    state.location = { selectedAgentSlug: null, view: { kind: 'home' } }
    const view = render(<PresenceHeartbeat />)
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT_MS * 2)
    view.unmount()
    expect(reports()).toEqual([])
  })

  it('sends only where the tab ended up when the route moves again before the first report went', async () => {
    const view = render(<PresenceHeartbeat />)
    state.location = { selectedAgentSlug: 'revenue', view: { kind: 'dashboard', slug: 'q3' } }
    view.rerender(<PresenceHeartbeat />)
    await sent()
    expect(reports()).toEqual(['here revenue/q3'])
  })

  it('waits for the route\'s agent to resolve before saying where it is', async () => {
    state.resolve = () => undefined
    const view = render(<PresenceHeartbeat />)
    await sent()
    expect(reports()).toEqual([])
    state.resolve = slug => slug
    view.rerender(<PresenceHeartbeat />)
    await sent()
    expect(reports()).toEqual(['here revenue/s1'])
  })

  it('says nothing for a tab hidden before its first report went', async () => {
    render(<PresenceHeartbeat />)
    setHidden(true)
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT_MS)
    expect(reports()).toEqual([])
  })

  it('leaves when the page is hidden, stops renewing, and comes back when it shows again', async () => {
    render(<PresenceHeartbeat />)
    await sent()
    setHidden(true)
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT_MS * 3)
    expect(reports()).toEqual(['here revenue/s1', 'left'])
    setHidden(false)
    await sent()
    expect(reports()).toEqual(['here revenue/s1', 'left', 'here revenue/s1'])
  })

  it('does not report a move while the page is hidden, and says where it is when it shows', async () => {
    const view = render(<PresenceHeartbeat />)
    await sent()
    setHidden(true)
    state.location = { selectedAgentSlug: 'revenue', view: { kind: 'dashboard', slug: 'q3' } }
    view.rerender(<PresenceHeartbeat />)
    await sent()
    expect(reports()).toEqual(['here revenue/s1', 'left'])
    setHidden(false)
    await sent()
    expect(reports()).toEqual(['here revenue/s1', 'left', 'here revenue/q3'])
  })

  it('does not report from a page that opens hidden', async () => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    render(<PresenceHeartbeat />)
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT_MS)
    expect(reports()).toEqual([])
  })

  it('leaves at once, with a request that outlives the page, when the page goes away', async () => {
    render(<PresenceHeartbeat />)
    await sent()
    // The arrival report is still unanswered: the leave does not wait behind it.
    let answer = (_response: Response) => {}
    apiFetch.mockImplementationOnce(() => new Promise<Response>(resolve => { answer = resolve }))
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT_MS)
    window.dispatchEvent(new Event('pagehide'))
    expect(reports()).toEqual(['here revenue/s1', 'here revenue/s1', 'left'])
    expect(apiFetch.mock.calls[2]![1]).toMatchObject({ keepalive: true })
    answer(new Response('{}'))
  })

  it('sends a keepalive leave on hide and numbers the return after it', async () => {
    render(<PresenceHeartbeat />)
    await sent()
    setHidden(true)
    window.dispatchEvent(new Event('pagehide'))
    setHidden(false)
    await sent()
    expect(reports()).toEqual(['here revenue/s1', 'left', 'here revenue/s1'])
    expect(apiFetch.mock.calls[1]![1]).toMatchObject({ keepalive: true })
    const sequences = apiFetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).sequence)
    expect(sequences[1]).toBeGreaterThan(sequences[0])
    expect(sequences[2]).toBeGreaterThan(sequences[1])
  })

  it('leaves on unmount', async () => {
    const view = render(<PresenceHeartbeat />)
    await sent()
    view.unmount()
    await sent()
    expect(reports()).toEqual(['here revenue/s1', 'left'])
  })

  it('reports nothing outside auth mode', async () => {
    state.user = { isAuthMode: false }
    render(<PresenceHeartbeat />)
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT_MS)
    expect(reports()).toEqual([])
  })

  it('swallows a failed report', async () => {
    apiFetch.mockRejectedValueOnce(new Error('offline'))
    render(<PresenceHeartbeat />)
    await sent()
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT_MS)
    // The failure does not stop the reports after it.
    expect(reports()).toEqual(['here revenue/s1', 'here revenue/s1'])
  })
})

describe('usePresenceDetails', () => {
  function Page({ details }: { details: Record<string, string | number | boolean | null> | null }) {
    usePresenceDetails(details)
    return null
  }
  const app = (page: ReactNode) => (
    <PresenceDetailsProvider>
      <PresenceHeartbeat />
      {page}
    </PresenceDetailsProvider>
  )

  it('sends what the page adds with the report, at once when it changes, and with every renewal', async () => {
    const view = render(app(<Page details={{ typing: false }} />))
    await sent()
    expect(reports()).toEqual(['here revenue/s1 {"typing":false}'])
    view.rerender(app(<Page details={{ typing: true }} />))
    await sent()
    expect(reports()).toEqual(['here revenue/s1 {"typing":false}', 'here revenue/s1 {"typing":true}'])
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT_MS)
    expect(reports().at(-1)).toBe('here revenue/s1 {"typing":true}')
  })

  it('sends nothing new for the same details in a new object', async () => {
    const view = render(app(<Page details={{ typing: true, mode: 'edit' }} />))
    await sent()
    view.rerender(app(<Page details={{ mode: 'edit', typing: true }} />))
    await sent()
    expect(reports()).toHaveLength(1)
  })

  it('drops the details when the page that added them goes, and reports that at once', async () => {
    const view = render(app(<Page details={{ typing: true }} />))
    await sent()
    view.rerender(app(null))
    await sent()
    expect(reports()).toEqual(['here revenue/s1 {"typing":true}', 'here revenue/s1'])
  })

  it('leaves out details the server would refuse, so the person still shows', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    render(app(<Page details={{ note: 'x'.repeat(2000) }} />))
    await sent()
    expect(reports()).toEqual(['here revenue/s1'])
    expect(warn).toHaveBeenCalledOnce()
    warn.mockRestore()
  })
})

describe('usePeopleHereBySession', () => {
  const person = (id: string, place: PresentPerson['place']): PresentPerson => ({ id, name: id, email: `${id}@example.test`, image: null, avatarColor: 'tonal-blue', place })
  const read = (data: PresentPerson[] | undefined) => vi.mocked(useQuery).mockReturnValue({ data } as ReturnType<typeof useQuery>)

  it('groups the people in sessions by session, in the order they were read, and leaves out dashboards', () => {
    read([
      person('sam', { kind: 'session', sessionId: 's1' }),
      person('nora', { kind: 'dashboard', dashboardSlug: 'q3' }),
      person('priya', { kind: 'session', sessionId: 's2' }),
      person('maya', { kind: 'session', sessionId: 's1' }),
    ])
    const { result } = renderHook(() => usePeopleHereBySession('revenue', true))
    expect([...result.current].map(([sessionId, here]) => [sessionId, here.map(p => p.id)])).toEqual([['s1', ['sam', 'maya']], ['s2', ['priya']]])
    // One read, of this agent.
    expect(vi.mocked(useQuery)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(useQuery).mock.calls[0][0]).toMatchObject({ queryKey: ['agent-presence', 'revenue'], enabled: true })
  })

  it.each([
    ['for an agent only one person can open', () => {}, false],
    ['outside auth mode', () => { state.user = { ...state.user, isAuthMode: false } }, true],
  ])('reads nothing %s', (_name, arrange, enabled) => {
    arrange()
    read(undefined)
    const { result } = renderHook(() => usePeopleHereBySession('revenue', enabled))
    expect(result.current.size).toBe(0)
    expect(vi.mocked(useQuery).mock.calls[0][0]).toMatchObject({ enabled: false })
  })
})
