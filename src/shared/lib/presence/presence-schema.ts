/**
 * Presence: where each signed-in person is in the app right now, one record
 * per person. docs/presence.md has the rules. Everything that crosses a
 * boundary (the report a browser posts, the record AppState holds, the batch
 * read, the feed hint) is validated here.
 */
import { z } from 'zod'
import { avatarOverrideSchema, providerImageSchema } from '@shared/lib/user-profile-schema'
import { DEFAULT_PERSON_COLOR, personColorSchema } from '@shared/lib/person-color'

/** How often a visible tab renews its location. */
export const PRESENCE_HEARTBEAT_MS = 30_000
/**
 * How long a tab counts without being renewed: two heartbeats and a margin,
 * so one lost or late report does not make a person flicker to away.
 */
export const PRESENCE_TTL_MS = 75_000
/**
 * A renewal this soon after the tab's last write changes nothing worth a
 * compare-and-set (a remount, a tab shown again within seconds).
 */
export const PRESENCE_MIN_RENEW_MS = 10_000
/**
 * Tabs one person's record holds. The tab id is the browser's to choose, so
 * without a bound one person could grow their own record without end. A new
 * tab past it takes the place of their tab that runs out soonest. Well above
 * honest use: only visible tabs report.
 */
export const PRESENCE_TABS_PER_PERSON_MAX = 16
/** Agents one batch read may ask about; the client splits a longer list. */
export const MAX_PRESENCE_BATCH_SIZE = 100
/**
 * The most a tab's details may take, as JSON. Details are slow state a page
 * adds to its own report (who is typing, a choice that shows to others), sent
 * with the heartbeat and kept for every tab: a small cap keeps a person's
 * record, and every read of an agent, small.
 */
export const PRESENCE_DETAILS_MAX_BYTES = 1024

const agentSlugSchema = z.string().min(1).max(255)
/** A route's view kind (`home`, `secrets`, `notifications`, …): a short name, never an id. */
const pageNameSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,31}$/)

/**
 * Where a tab is: any route of the app. Three kinds belong to an agent: one of
 * its sessions, one of its dashboards (the places people can be in together),
 * or any other page of it (its home, its settings, a task: `page` is the
 * route's view kind). `app` is a page outside any agent (the app's home, the
 * notifications): nobody reads those yet, and they announce nothing.
 */
export const presenceLocationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('session'), agentSlug: agentSlugSchema, sessionId: z.string().min(1).max(256) }),
  z.object({ kind: z.literal('dashboard'), agentSlug: agentSlugSchema, dashboardSlug: z.string().min(1).max(256) }),
  z.object({ kind: z.literal('agent'), agentSlug: agentSlugSchema, page: pageNameSchema }),
  z.object({ kind: z.literal('app'), page: pageNameSchema }),
])
export type PresenceLocation = z.infer<typeof presenceLocationSchema>

/**
 * Where in one agent a person is, as a read of that agent returns it: a
 * location on the agent without the agent's slug, which the read is keyed by.
 */
export const presencePlaceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('session'), sessionId: z.string().min(1).max(256) }),
  z.object({ kind: z.literal('dashboard'), dashboardSlug: z.string().min(1).max(256) }),
  z.object({ kind: z.literal('agent'), page: pageNameSchema }),
])
export type PresencePlace = z.infer<typeof presencePlaceSchema>

/** The agent a location is on, or null for a page outside any agent. */
export function presenceLocationAgent(location: PresenceLocation): string | null {
  return location.kind === 'app' ? null : location.agentSlug
}

/** A location on an agent. */
export type PresenceAgentLocation = Exclude<PresenceLocation, { kind: 'app' }>

/** A location on an agent as that agent's read shows it. */
export function presencePlaceOf(location: PresenceAgentLocation): PresencePlace {
  switch (location.kind) {
    case 'session': return { kind: 'session', sessionId: location.sessionId }
    case 'dashboard': return { kind: 'dashboard', dashboardSlug: location.dashboardSlug }
    case 'agent': return { kind: 'agent', page: location.page }
  }
}

/** One string per place, for comparing and keying. */
export function presencePlaceKey(place: PresencePlace): string {
  switch (place.kind) {
    case 'session': return `session:${place.sessionId}`
    case 'dashboard': return `dashboard:${place.dashboardSlug}`
    case 'agent': return `agent:${place.page}`
  }
}

/** One string per location, for comparing and keying. */
export function presenceLocationKey(location: PresenceLocation): string {
  return location.kind === 'app' ? `app\n${location.page}` : `${location.agentSlug}\n${presencePlaceKey(presencePlaceOf(location))}`
}

/**
 * What the current page adds to its tab's report (docs/presence.md, "Details").
 * Flat and small: a few named scalars, at most PRESENCE_DETAILS_MAX_BYTES as
 * JSON. High-rate data (a cursor's position) must not go here: every change is
 * a report, a write and a refetch by everyone reading the agent. Cursors have
 * their own topic.
 */
export const presenceDetailsSchema = z
  .record(z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/), z.union([z.string().max(256), z.number(), z.boolean(), z.null()]))
  .refine(details => Object.keys(details).length <= 16, 'At most 16 details')
  .refine(details => new TextEncoder().encode(JSON.stringify(details)).length <= PRESENCE_DETAILS_MAX_BYTES, `At most ${PRESENCE_DETAILS_MAX_BYTES} bytes of details`)
export type PresenceDetails = z.infer<typeof presenceDetailsSchema>

/** One string per set of details, the same for the same keys and values in any order. */
export function presenceDetailsKey(details: PresenceDetails | undefined): string {
  if (!details) return ''
  return JSON.stringify(Object.keys(details).sort().map(key => [key, details[key]]))
}

const sequenceSchema = z.number().int().nonnegative().optional()
export const tabIdSchema = z.string().min(8).max(64)

/**
 * What a tab posts. `tabId` is random per tab and tells one person's tabs
 * apart, so closing one does not remove another. `left` needs no location: a
 * tab is in one place at a time.
 */
export const presenceReportSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('here'), tabId: tabIdSchema, sequence: sequenceSchema, location: presenceLocationSchema, details: presenceDetailsSchema.optional() }),
  z.object({ state: z.literal('left'), tabId: tabIdSchema, sequence: sequenceSchema }),
])
export type PresenceReport = z.infer<typeof presenceReportSchema>

// An older writer can drop this optional field. Never interpret its opaque
// version token or a browser's per-tab report sequence as server ordering.
const presenceOrderSchema = z.object({
  generation: z.string().regex(/^[A-Za-z0-9_-]{16}$/),
  sequence: z.number().int().nonnegative(),
})
export type PresenceOrder = z.infer<typeof presenceOrderSchema>

export function samePresenceOrder(a: PresenceOrder | undefined, b: PresenceOrder) {
  return a?.generation === b.generation && a.sequence === b.sequence
}

const presenceTabSchema = z.object({
  tabId: z.string().min(1),
  order: presenceOrderSchema.optional(),
  sequence: sequenceSchema,
  location: presenceLocationSchema,
  details: presenceDetailsSchema.optional(),
  /** Epoch ms the tab came to this location, kept through renewals: readers list people in the order they arrived. */
  since: z.number().int(),
  /** Epoch ms, from the clock of the process that wrote it: when the tab stops counting. */
  expiresAt: z.number().int(),
})
export type PresenceTab = z.infer<typeof presenceTabSchema>

/** One person's record in AppState: every visible tab of theirs, wherever it is. */
export const presenceUserRecordSchema = z.object({
  tabs: z.array(presenceTabSchema).max(PRESENCE_TABS_PER_PERSON_MAX),
  // Retain leave order for one TTL so a delayed arrival cannot recreate the tab.
  departures: z.array(z.object({ tabId: tabIdSchema, sequence: z.number().int(), expiresAt: z.number() })).optional(),
})
export type PresenceUserRecord = z.infer<typeof presenceUserRecordSchema>

/** A person who is on an agent, with what a face needs, the place they are in and what that tab added. */
export const presentPersonSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  image: z.union([avatarOverrideSchema, providerImageSchema]).nullable(),
  /** Their stored color, as a member carries it (agent-members-schema.ts). */
  avatarColor: personColorSchema.default(DEFAULT_PERSON_COLOR),
  place: presencePlaceSchema,
  // Older hosts may omit either. Arrival order comes from the server, never receipt time.
  since: z.number().int().optional(),
  order: presenceOrderSchema.optional(),
  details: presenceDetailsSchema.optional(),
})
export type PresentPerson = z.infer<typeof presentPersonSchema>

export const presenceBatchRequestSchema = z.object({
  agentSlugs: z.array(z.string().min(1).max(255)).min(1).max(MAX_PRESENCE_BATCH_SIZE),
})
export const presenceBatchResponseSchema = z.record(z.string(), z.discriminatedUnion('status', [
  z.object({ status: z.literal(200), here: z.array(presentPersonSchema) }),
  z.object({ status: z.literal(403) }),
  z.object({ status: z.literal(404) }),
]))

// The entire visible, deduplicated state for this person on one agent. Empty means departure.
export const presenceMoveSchema = z.object({
  userId: z.string().min(1),
  order: presenceOrderSchema,
  places: z.array(z.object({ place: presencePlaceSchema, since: z.number().int() })).max(PRESENCE_TABS_PER_PERSON_MAX),
}).refine(({ places }) => new Set(places.map(row => presencePlaceKey(row.place))).size === places.length)
export type PresenceMove = z.infer<typeof presenceMoveSchema>

export const PRESENCE_CHANGED_EVENT = 'agent_presence_changed'
export const presenceChangedEventSchema = z.object({
  type: z.literal(PRESENCE_CHANGED_EVENT),
  agentSlug: agentSlugSchema,
  // An unusable extension still tells the reader to refresh.
  move: presenceMoveSchema.optional().catch(undefined),
})
