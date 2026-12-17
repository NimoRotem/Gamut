/**
 * The browser half of presence (docs/presence.md).
 *
 * `usePresenceHeartbeat` tells the server where this tab is while the page is
 * visible on an agent, with what the page added through `usePresenceDetails`.
 * `useAgentPresence` reads who is on an agent.
 */
import { useEffect, useMemo, useRef } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useUser } from '@renderer/context/user-context'
import { useResolvedAgentId } from '@renderer/hooks/use-agents'
import { usePresenceDetailsStore } from '@renderer/hooks/use-presence-details'
import { apiFetch } from '@renderer/lib/api'
import { agentPresenceQueryKey, presenceRefetchInterval } from '@renderer/lib/presence-cache'
import { PRESENCE_READY, TAB_ID } from '@renderer/lib/presence-tab'
import { loadAgentPresence } from '@renderer/lib/presence-loader'
import { useRouteLocation } from '@renderer/router/use-route-location'
import {
  PRESENCE_HEARTBEAT_MS, presenceDetailsKey, presenceLocationKey,
  type PresenceDetails, type PresenceLocation, type PresenceReport, type PresentPerson,
} from '@shared/lib/presence/presence-schema'

// Monotonic within TAB_ID, including across heartbeat remounts. A browser
// may deliver the keepalive leave before an earlier arrival or renewal.
let sequence = 0

function send(report: PresenceReport): void {
  void apiFetch('/api/presence', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...report, sequence: ++sequence }),
    keepalive: report.state === 'left',
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {}) // A missed report expires or is renewed at the next heartbeat.
}

/**
 * The route as a presence location: a session or a dashboard of an agent,
 * another page of an agent (its home, its settings: `page` is the view's
 * kind), or a page outside any agent. `agentSlug` is the agent's resolved id;
 * null while the route names an agent that has not resolved yet, which is
 * reported once it has.
 */
export function presenceLocationOf(
  route: { selectedAgentSlug: string | null; view: { kind: string; id?: string; slug?: string } },
  agentSlug: string | undefined,
): PresenceLocation | null {
  const { view } = route
  if (!route.selectedAgentSlug) return { kind: 'app', page: view.kind }
  if (!agentSlug) return null
  if (view.kind === 'session' && view.id) return { kind: 'session', agentSlug, sessionId: view.id }
  if (view.kind === 'dashboard' && view.slug) return { kind: 'dashboard', agentSlug, dashboardSlug: view.slug }
  return { kind: 'agent', agentSlug, page: view.kind }
}

function hereReport(location: PresenceLocation, details: PresenceDetails | undefined): PresenceReport {
  return { state: 'here', tabId: TAB_ID, location, ...(details ? { details } : {}) }
}

/**
 * Reports where this tab is: on arrival, every 30 s while the page stays
 * visible, at once when the route or the page's details change, and "left"
 * when the tab leaves agent pages, hides or closes. The router is the one place that
 * says where a tab is: this is mounted once, at the root, and follows it. A
 * move is one report, the new location: the server moves the tab in the
 * person's own record and announces it on the agents it left and reached.
 *
 * "Here" means visible, not merely open: a hidden tab stops reporting at once
 * instead of renewing on the slowed timers browsers give background tabs,
 * which would make a person flicker between here and away.
 *
 * Auth mode only: with one person there is nobody to show it to.
 */
export function usePresenceHeartbeat(): void {
  const route = useRouteLocation()
  const { isAuthMode } = useUser()
  const agentSlug = useResolvedAgentId(route.selectedAgentSlug ?? undefined)
  const details = usePresenceDetailsStore()
  // Only agents have presence readers. Leaving the last agent page tears
  // down the heartbeat, sending the same ordered departure as hiding the tab.
  const shouldReport = isAuthMode && !!route.selectedAgentSlug
  const location = shouldReport ? presenceLocationOf(route, agentSlug) : null
  const locationKey = location ? presenceLocationKey(location) : null

  // Where the tab is, kept current by the first effect of each commit, so the
  // effects below and the timer always send the latest.
  const latest = useRef<PresenceLocation | null>(null)
  /** Sends a report if what this tab would say differs from what it last said. Set while reporting. */
  const reportIfChanged = useRef<() => void>(() => {})
  useEffect(() => {
    latest.current = location
  })

  useEffect(() => {
    if (!shouldReport) return
    /** The page is visible and this tab reports. */
    let active = false
    /** What this tab last said it was at; null when it has said nothing since it last left. */
    let said: string | null = null
    let timer: ReturnType<typeof setInterval> | undefined
    // The page's details are read when a report goes, not when this renders:
    // a page sets them in its own effect, after this one in the same commit.
    const now = () => {
      const at = latest.current
      if (!at) return null
      const added = details?.get()
      return { report: hereReport(at, added), key: `${presenceLocationKey(at)}\n${presenceDetailsKey(added)}` }
    }
    const renew = () => {
      const next = now()
      if (!next) return
      said = next.key
      send(next.report)
    }
    const changed = () => {
      const next = now()
      if (!active || !next || next.key === said) return
      said = next.key
      send(next.report)
    }
    // After the commit's other effects, so a page's details go with the first report.
    // A route that names an agent not resolved yet has no location: nothing
    // goes until it has one.
    const changedSoon = () => queueMicrotask(changed)
    const start = () => {
      if (active || document.hidden) return
      active = true
      changedSoon()
      timer = setInterval(renew, PRESENCE_HEARTBEAT_MS)
    }
    const stop = () => {
      if (!active) return
      active = false
      clearInterval(timer)
      if (said === null) return
      said = null
      send({ state: 'left', tabId: TAB_ID })
    }
    const onVisibility = () => (document.hidden ? stop() : start())
    reportIfChanged.current = changedSoon
    const unsubscribe = details?.subscribe(changedSoon)
    start()
    // A preopened stream may have missed the first report. A new connection
    // after a network gap has no interest until its next report either.
    const onReady = () => { if (active && said && !document.hidden) renew() }
    window.addEventListener(PRESENCE_READY, onReady)
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', stop)
    return () => {
      window.removeEventListener(PRESENCE_READY, onReady)
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', stop)
      unsubscribe?.()
      reportIfChanged.current = () => {}
      stop()
    }
  }, [shouldReport, details])

  // A new route goes out at once, not at the next heartbeat. Nothing while
  // the page is hidden: it says where it is when it shows again.
  useEffect(() => {
    reportIfChanged.current()
  }, [locationKey])
}

/** Renders nothing: the heartbeat as a leaf, so route changes re-render only it. */
export function PresenceHeartbeat(): null {
  usePresenceHeartbeat()
  return null
}

/**
 * Who is on an agent now, and where. Kept current by the feed's
 * `agent_presence_changed` hint. The slow refetch is for what no hint
 * announces: an entry that ran out (a closed laptop) in an agent nobody else
 * is reporting to.
 */
export function useAgentPresence(agentSlug: string, enabled = true) {
  const { isAuthMode } = useUser()
  const queryClient = useQueryClient()
  return useQuery<PresentPerson[]>({
    queryKey: agentPresenceQueryKey(agentSlug),
    queryFn: ({ signal }) => loadAgentPresence(queryClient, agentSlug, signal),
    enabled: isAuthMode && enabled,
    staleTime: PRESENCE_HEARTBEAT_MS,
    refetchInterval: presenceRefetchInterval,
  })
}

const NOBODY: readonly PresentPerson[] = []

/**
 * Who has each session of an agent open now, by session id: what the session
 * rows on an agent's home mark. One read for the whole list, not one per row.
 * The viewer is in it like anyone else when a tab of theirs is in a session.
 */
export function usePeopleHereBySession(agentSlug: string, enabled: boolean): ReadonlyMap<string, readonly PresentPerson[]> {
  const { data } = useAgentPresence(agentSlug, enabled)
  return useMemo(() => {
    const bySession = new Map<string, PresentPerson[]>()
    for (const person of data ?? NOBODY) {
      if (person.place.kind !== 'session') continue
      const here = bySession.get(person.place.sessionId)
      if (here) here.push(person)
      else bySession.set(person.place.sessionId, [person])
    }
    return bySession
  }, [data])
}
