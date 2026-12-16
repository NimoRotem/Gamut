/**
 * Where each signed-in person is right now: one strong AppState record per
 * person, holding an entry per visible tab of theirs, wherever in the app it
 * is. Locations disappear on leave. Only the tab’s sequence survives for a TTL.
 *
 * A person writes only their own record, so the only writers that can meet
 * are that person's own tabs. Every change is still one conditional write
 * decided from what the record holds (`reduceRecord`), so two tabs reporting
 * at once cannot lose each other's entry. Each write also drops the person's
 * tabs that have run out.
 *
 * Expiry runs nothing: a tab that is not renewed just stops counting, and a
 * reader leaves it out by the clock.
 */
import { randomBytes } from 'node:crypto'
import { appState, defineNamespace, defineTopic, reduceRecord } from '@shared/lib/app-state'
import { background } from '@shared/lib/background'
import { captureMessage } from '@shared/lib/error-reporting'
import { globalFeed } from '@shared/lib/notifications/global-feed'
import {
  PRESENCE_CHANGED_EVENT, PRESENCE_MIN_RENEW_MS, PRESENCE_TABS_PER_PERSON_MAX, PRESENCE_TTL_MS,
  presenceChangedEventSchema, presenceMoveSchema, presenceDetailsKey, presenceLocationAgent, presenceLocationKey, presencePlaceOf, presenceUserRecordSchema,
  samePresenceOrder, type PresenceOrder, type PresenceDetails, type PresenceMove, type PresencePlace, type PresenceReport, type PresenceTab,
} from './presence-schema'

/**
 * Key part: the user id. The record lives as long as one of the person's
 * tabs renews it (`reset`). After the last tab leaves, only departure
 * sequences remain until the record expires.
 */
const presence = defineNamespace({
  name: 'presence:user',
  consistency: 'strong',
  schema: presenceUserRecordSchema,
  expiry: { ttlMs: PRESENCE_TTL_MS, onUpdate: 'reset' },
})

/**
 * What each agent's readers can see of this person: per agent, the places
 * they are in and what each place's tab added. A second tab in the same place
 * with the same details adds nothing; a page outside any agent shows nowhere.
 */
function visibleLocations(tabs: readonly PresenceTab[]): Map<string, PresenceTab> {
  const places = new Map<string, PresenceTab>()
  for (const tab of tabs) {
    const key = presenceLocationKey(tab.location)
    const previous = places.get(key)
    if (!previous) places.set(key, tab)
    else {
      // Last renewal supplies details, first arrival determines list order.
      const latest = tab.expiresAt >= previous.expiresAt ? tab : previous
      places.set(key, { ...latest, since: Math.min(previous.since, tab.since) })
    }
  }
  return places
}

// Equal-time places of one person cannot depend on which tab renewed last.
function orderedPlaces(tabs: PresenceTab[]) {
  return [...visibleLocations(tabs)]
    .sort(([a, x], [b, y]) => x.since - y.since || (a < b ? -1 : 1))
    .map(([, tab]) => tab)
}

function whatEachAgentShows(tabs: readonly PresenceTab[]): Map<string, Set<string>> {
  const byAgent = new Map<string, Set<string>>()
  for (const [key, tab] of visibleLocations(tabs)) {
    const slug = presenceLocationAgent(tab.location)
    if (!slug) continue
    let shown = byAgent.get(slug)
    if (!shown) byAgent.set(slug, shown = new Set())
    shown.add(JSON.stringify([key, tab.since, presenceDetailsKey(tab.details)]))
  }
  return byAgent
}

/** The agents whose readers would see something different. */
function agentsThatChanged(before: Map<string, Set<string>>, after: Map<string, Set<string>>): string[] {
  const same = (a: Set<string> | undefined, b: Set<string> | undefined) =>
    (a?.size ?? 0) === (b?.size ?? 0) && [...(a ?? [])].every(item => b?.has(item))
  return [...new Set([...before.keys(), ...after.keys()])].filter(agentSlug => !same(before.get(agentSlug), after.get(agentSlug)))
}

// Number visible changes within the winning write. All tabs of one person
// on this agent share an order, independent of their tabs on other agents.
function orderPresenceChanges(userId: string, stored: PresenceTab[], live: PresenceTab[], next: PresenceTab[], changed: string[]) {
  let move: PresenceMove | undefined
  for (const slug of changed) {
    const onAgent = (t: PresenceTab) => presenceLocationAgent(t.location) === slug
    const before = stored.filter(onAgent)
    const after = next.filter(onAgent)
    const prior = before[0]?.order
    const continuous = prior && prior.sequence < Number.MAX_SAFE_INTEGER
      && before.every(tab => live.includes(tab) && !tab.details && samePresenceOrder(tab.order, prior))
      && !after.some(tab => tab.details)
    const order = continuous
      ? { generation: prior.generation, sequence: prior.sequence + 1 }
      : { generation: randomBytes(12).toString('base64url'), sequence: 0 }
    for (const tab of after) tab.order = order
    // A reconnect snapshot can already include this tab's first report.
    // Its order lets the reader recognize that arrival without a second read.
    const arrival = !before.length && !after.some(tab => tab.details)
    if ((continuous || arrival) && changed.length === 1) {
      const places = orderedPlaces(after).flatMap(({ location, since }) =>
        location.kind === 'app' ? [] : [{ place: presencePlaceOf(location), since }])
      move = { userId, order, places }
    }
  }
  return move
}

export interface PresenceReportOutcome {
  /**
   * The agents whose readers would now see something different, which are
   * the ones the caller announces: a tab that moves from one agent to another
   * changes both, and a page outside any agent changes none.
   */
  readonly changedAgents: readonly string[]
  readonly move?: PresenceMove
  /** Only a sequenced report that won its write may steer this tab’s stream. */
  readonly acceptedUntil?: number
}

/**
 * Records that a tab of `userId` is somewhere, or has left. A renewal can
 * change which tab supplies the details readers see in that place.
 *
 * A person holds at most PRESENCE_TABS_PER_PERSON_MAX tabs: a new tab past
 * that takes the place of their tab that runs out soonest, because the tab id
 * is the browser's to choose.
 *
 * Callers check that the person may be at the location first. Rejects with
 * `ReduceRecordExhaustedError` when the person's own tabs wrote at once more
 * often than the write retries.
 */
export async function reportPresence(userId: string, report: PresenceReport): Promise<PresenceReportOutcome> {
  return reduceRecord(presence.key(userId), (current) => {
    // Read here, not outside: a decision made again after a conflict uses the time it is made.
    const now = Date.now()
    const stored = current?.tabs ?? []
    const live = stored.filter(tab => tab.expiresAt > now)
    const mine = live.find(tab => tab.tabId === report.tabId)
    let departures = (current?.departures ?? []).filter(entry => entry.expiresAt > now)
    const lastLeave = departures.find(entry => entry.tabId === report.tabId)
    if (report.sequence !== undefined) {
      if (report.sequence <= Math.max(mine?.sequence ?? -1, lastLeave?.sequence ?? -1)) return { result: { changedAgents: [] } }
      departures = departures.filter(entry => entry !== lastLeave)
      if (report.state === 'left') departures.push({ tabId: report.tabId, sequence: report.sequence, expiresAt: now + PRESENCE_TTL_MS })
    }
    const others = live.filter(tab => tab !== mine).map(tab => ({ ...tab }))

    let next: PresenceTab[]
    if (report.state === 'left') {
      next = others
    } else {
      const sameLocation = !!mine && presenceLocationKey(mine.location) === presenceLocationKey(report.location)
      const tab: PresenceTab = {
        // A duplicate tab can join a place without any visible change.
        order: live.find(t => presenceLocationAgent(t.location) === presenceLocationAgent(report.location))?.order,
        tabId: report.tabId,
        sequence: report.sequence,
        location: report.location,
        ...(report.details ? { details: report.details } : {}),
        // When the tab came to this location: a reader lists people in the order they arrived.
        since: sameLocation ? mine.since : now,
        expiresAt: now + PRESENCE_TTL_MS,
      }
      if (mine || others.length < PRESENCE_TABS_PER_PERSON_MAX) {
        next = [...others, tab]
      } else {
        // The first of equals: tabs are stored in the order they were written.
        const soonest = others.reduce((first, other) => (other.expiresAt < first.expiresAt ? other : first))
        next = [...others.filter(other => other !== soonest), tab]
      }
    }

    const changedAgents = agentsThatChanged(whatEachAgentShows(stored), whatEachAgentShows(next))
    // Nothing to write when nothing would differ: no entry of this tab, or a
    // renewal right after the last one, with nothing run out to drop.
    const renewedJustNow = report.state === 'here' && !!mine
      && presenceLocationKey(mine.location) === presenceLocationKey(report.location)
      && presenceDetailsKey(mine.details) === presenceDetailsKey(report.details)
      && now - (mine.expiresAt - PRESENCE_TTL_MS) < PRESENCE_MIN_RENEW_MS
    const nothingToDo = (report.state === 'left' && !mine) || renewedJustNow
    if (report.sequence === undefined && changedAgents.length === 0 && nothingToDo && live.length === stored.length) return { result: { changedAgents } }
    const move = orderPresenceChanges(userId, stored, live, next, changedAgents)
    const result = move ? { changedAgents, move } : { changedAgents }
    if (next.length === 0 && departures.length === 0) return { result, value: null }
    return {
      result: report.sequence === undefined ? result : { ...result, acceptedUntil: now + PRESENCE_TTL_MS },
      value: { tabs: next, ...(departures.length ? { departures } : {}) },
    }
  })
}

/** A person on an agent: the place they are in, and what that tab added. */
export interface PersonOnAgent {
  readonly userId: string
  readonly place: PresencePlace
  readonly since: number
  readonly order?: PresenceOrder
  readonly details?: PresenceDetails
}

/**
 * Who is on each agent now, a person once per place. `audience` names, per
 * agent, the people who can open it (presence-audience.ts): only their
 * records are read, all of them in one `getMany`, and of each only the tabs
 * whose location is on that agent are kept. That second filter is the privacy
 * rule: a person's record says where they are everywhere, and a reader of one
 * agent must never learn of a location on another.
 *
 * Listed in the order people arrived at their place. Callers authorize the
 * reader on every agent first.
 */
export async function readPresence(audience: ReadonlyMap<string, readonly string[]>): Promise<Map<string, PersonOnAgent[]>> {
  const userIds = [...new Set([...audience.values()].flat())]
  const records = userIds.length ? await appState().getMany(userIds.map(userId => presence.key(userId))) : []
  const tabsOf = new Map(userIds.map((userId, index) => [userId, records[index]?.value.tabs ?? []]))
  const now = Date.now()
  return new Map([...audience].map(([agentSlug, people]) => {
    const found: PersonOnAgent[] = []
    for (const userId of new Set(people)) {
      const live = (tabsOf.get(userId) ?? []).filter(tab => tab.expiresAt > now && presenceLocationAgent(tab.location) === agentSlug)
      for (const tab of orderedPlaces(live)) {
        if (tab.location.kind === 'app') continue
        found.push({ userId, place: presencePlaceOf(tab.location), details: tab.details, since: tab.since, order: tab.order })
      }
    }
    found.sort((a, b) => a.since - b.since || a.userId.localeCompare(b.userId))
    return [agentSlug, found]
  }))
}

// Old SSE servers forward every field on the agent channel using a cached
// access list. Only streams with the fresh access check follow this channel.
export const presenceMoves = defineTopic({
  name: 'events:feed:presence:state',
  schema: presenceChangedEventSchema.extend({ move: presenceMoveSchema }),
})

export function announcePresenceChanged(agentSlug: string, move?: PresenceMove): void {
  const hint = { type: PRESENCE_CHANGED_EVENT, agentSlug } as const
  if (!move) return globalFeed.publish(hint)
  // Previous relays skip boolean true and listen on the old topic. They need this hint.
  globalFeed.publish({ ...hint, legacyOnly: 'state' })
  background(appState().publish(presenceMoves.channel(agentSlug), { ...hint, move }), { name: 'presence.publish-move' })
}

/**
 * A report that was not kept, as a signal someone can alarm on: without it a
 * person missing from the row looks exactly like a person who is not there.
 * `write-contended` is a write that lost every attempt to the same person's
 * other tabs.
 *
 * Tagged with the agent the report was on, when it was on one, and nothing
 * about who reported, from which tab or in which session. Never throws:
 * `captureMessage` swallows its own failures.
 */
export function signalPresenceReportDropped(reason: 'write-contended', agentSlug: string | null): void {
  captureMessage(`Presence report dropped: ${reason}`, {
    level: 'warning',
    tags: { service: 'presence', operation: 'report', reason, ...(agentSlug ? { agentSlug } : {}) },
  })
}
