/**
 * Notification Service
 *
 * Database operations for user notifications.
 * Handles creating, listing, and marking notifications as read.
 *
 * In auth mode, list/count/mark-read queries are scoped to the user's
 * accessible agents (via agentAcl). Pass userId to scope; omit for all.
 * A targeted row (a mention, or one for a session participant) is seen only by
 * its recipient: every read for a user applies visibleTo().
 */

import { db } from '@shared/lib/db'
import { inList } from '@shared/lib/db/bound-parameters'
import { globalFeed } from '@shared/lib/notifications/global-feed'
import { notifications, agentAcl, messageAuthor, user, type Notification, type NewNotification } from '@shared/lib/db/schema'
import { eq, asc, desc, and, lt, inArray, isNull, isNotNull, or, sql, count, min } from 'drizzle-orm'
import { USER_ACTIONABLE_NOTIFICATION_TYPES } from '@shared/lib/notifications/notification-preferences'
import { NOTIFICATION_TYPES, RETIRED_NOTIFICATION_TYPES, type NotificationCounts, type NotificationTypeCounts, type NotificationTypeName } from '@shared/lib/notifications/notification-filters'

// Re-export types for external use
export type { Notification, NewNotification }

export type NotificationType = NotificationTypeName

// ============================================================================
// Types
// ============================================================================

export interface CreateNotificationParams {
  type: NotificationType
  sessionId: string
  agentSlug: string
  title: string
  body: string
  /** A targeted row: only this user sees it, and its read state is theirs. */
  recipientUserId?: string
  /** The transcript message a targeted row points at. */
  messageUuid?: string
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Get all agent slugs accessible to a user (via agentAcl entries).
 */
export async function getAccessibleAgentSlugs(userId: string): Promise<string[]> {
  const rows = await db
    .select({ agentSlug: agentAcl.agentSlug })
    .from(agentAcl)
    .where(eq(agentAcl.userId, userId))
  return rows.map((r) => r.agentSlug)
}

/**
 * The agents a device of this user may be pushed about: none for someone
 * invited who hasn't joined (they can't have signed in on a device, and a
 * row whose status somehow lags must still hear nothing).
 */
export async function getPushableAgentSlugs(userId: string): Promise<string[]> {
  const rows = await db
    .select({ agentSlug: agentAcl.agentSlug })
    .from(agentAcl)
    .innerJoin(user, eq(user.id, agentAcl.userId))
    .where(and(eq(agentAcl.userId, userId), eq(user.status, 'active')))
  return rows.map((r) => r.agentSlug)
}

/**
 * The agents a user may see, as a subquery: a query filtered by it reads `agent_acl` in the same
 * round trip instead of loading the list first.
 */
export function accessibleAgents(userId: string) {
  return db.select({ agentSlug: agentAcl.agentSlug }).from(agentAcl).where(eq(agentAcl.userId, userId))
}

/**
 * The rows a user may see: every shared row, and the targeted rows addressed
 * to them. Without a viewer (local mode) nothing is hidden.
 */
function visibleTo(viewerId: string | undefined) {
  if (viewerId === undefined) return undefined
  return or(isNull(notifications.recipientUserId), eq(notifications.recipientUserId, viewerId))
}

/** Get the users who can receive notifications for an agent in auth mode. */
export async function getAgentAccessUserIds(agentSlug: string): Promise<string[]> {
  const rows = await db
    .select({ userId: agentAcl.userId })
    .from(agentAcl)
    .where(eq(agentAcl.agentSlug, agentSlug))
  return rows.map((row) => row.userId)
}

/** Keep the roster's first-write order, checking membership once per writer in the same read. */
export async function getSessionNotificationRecipientIds(agentSlug: string, sessionId: string): Promise<string[]> {
  const writers = db
    .select({ userId: messageAuthor.userId, firstAt: min(messageAuthor.createdAt).as('first_at') })
    .from(messageAuthor)
    .where(and(
      eq(messageAuthor.agentSlug, agentSlug),
      eq(messageAuthor.sessionId, sessionId),
      isNotNull(messageAuthor.userId),
    ))
    .groupBy(messageAuthor.userId)
    .as('writers')
  const rows = await db
    .select({ userId: agentAcl.userId })
    .from(writers)
    .innerJoin(agentAcl, and(eq(agentAcl.userId, writers.userId), eq(agentAcl.agentSlug, agentSlug)))
    .orderBy(asc(writers.firstAt), asc(writers.userId))
  return rows.map(row => row.userId)
}

// Return the audience from the write itself, so deletion/retention and reads
// notify exactly the affected agents and mention recipients after committing.
const changeAudience = () => ({ agentSlug: notifications.agentSlug, recipientUserId: notifications.recipientUserId })
function publishChanges(rows: Array<{ agentSlug: string; recipientUserId: string | null }>, sourceClientId?: string) {
  const audiences = new Map(rows.map(row => [JSON.stringify([row.agentSlug, row.recipientUserId]), row]))
  for (const { agentSlug, recipientUserId } of audiences.values()) {
    globalFeed.publish({
      type: 'notifications_changed', agentSlug,
      ...(recipientUserId ? { recipientUserId } : {}),
      ...(sourceClientId ? { sourceClientId } : {}),
    })
  }
}

// ============================================================================
// Create Operations
// ============================================================================

/**
 * Create a new notification
 */
export async function createNotification(
  params: CreateNotificationParams
): Promise<string> {
  const id = crypto.randomUUID()

  const newNotification: NewNotification = {
    id,
    type: params.type,
    sessionId: params.sessionId,
    agentSlug: params.agentSlug,
    title: params.title,
    body: params.body,
    isRead: false,
    recipientUserId: params.recipientUserId ?? null,
    messageUuid: params.messageUuid ?? null,
    createdAt: new Date(),
  }

  await db.insert(notifications).values(newNotification)

  return id
}

// ============================================================================
// Read Operations
// ============================================================================

/** Narrow a query to some notification types; undefined (no filter) adds no condition. */
function ofTypes(types: readonly NotificationType[] | undefined) {
  return types && types.length > 0 ? inArray(notifications.type, [...types]) : undefined
}

/**
 * The rows a viewer can see: their agents' rows (auth mode) minus other
 * people's mentions, and never a row of a type that is no longer written (an
 * old `session_scheduled` / `session_webhook`), which no one sees.
 */
function visibleRows(userId: string | undefined) {
  const current = inArray(notifications.type, [...NOTIFICATION_TYPES])
  return userId ? and(current, inArray(notifications.agentSlug, accessibleAgents(userId)), visibleTo(userId)) : current
}

/**
 * List notifications, ordered by creation time (newest first).
 * When userId is provided, only returns notifications for agents the user has access to.
 * `types` narrows the list to those notification types (the Notifications page filters).
 */
export async function listNotifications(limit: number = 50, userId?: string, offset: number = 0, types?: readonly NotificationType[]): Promise<Notification[]> {
  return db
    .select()
    .from(notifications)
    .where(and(visibleRows(userId), ofTypes(types)))
    .orderBy(desc(notifications.createdAt))
    .limit(limit)
    .offset(offset)
}

export async function countNotifications(userId?: string, types?: readonly NotificationType[]): Promise<number> {
  const result = await db
    .select({ count: count() })
    .from(notifications)
    .where(and(visibleRows(userId), ofTypes(types)))
  return result[0]?.count ?? 0
}

/**
 * One grouped query supplies the badge and per-type tab totals. The badge
 * counts actionable types; tabs include unread automation notifications too.
 */
export async function getNotificationCounts(userId?: string): Promise<Required<NotificationCounts>> {
  const rows = await db
    .select({
      type: notifications.type,
      total: count(),
      unread: sql<number>`coalesce(sum(case when ${notifications.isRead} = 0 then 1 else 0 end), 0)`,
      mentions: userId
        ? sql<number>`coalesce(sum(case when ${unreadMentionsOf(userId)} then 1 else 0 end), 0)`
        : sql<number>`0`,
    })
    .from(notifications)
    .where(visibleRows(userId))
    .groupBy(notifications.type)
  const types = Object.fromEntries(NOTIFICATION_TYPES.map((type) => [type, { total: 0, unread: 0 }])) as NotificationTypeCounts
  for (const row of rows) types[row.type] = { total: Number(row.total), unread: Number(row.unread) }
  // A desktop older than the retired types expects every type it knows: they
  // go out zeroed, and this app's own clients drop them.
  const retired = Object.fromEntries(RETIRED_NOTIFICATION_TYPES.map((type) => [type, { total: 0, unread: 0 }]))
  return {
    count: USER_ACTIONABLE_NOTIFICATION_TYPES.reduce((sum, type) => sum + types[type].unread, 0),
    mentions: rows.reduce((sum, row) => sum + Number(row.mentions), 0),
    types: { ...retired, ...types },
  }
}

/**
 * Notification types that drive any unread dot or count in the UI.
 * Definition lives in the renderer-safe notification-preferences leaf (this
 * module imports the DB and cannot be pulled into the renderer); re-exported
 * here for the existing server-side consumers.
 */
export { USER_ACTIONABLE_NOTIFICATION_TYPES }

/**
 * Get session IDs that have unread notifications for a given agent.
 * Useful for showing "unseen" indicators in the sidebar. `viewerId` hides
 * other people's mentions without the ACL check `userId` adds.
 */
export async function getSessionIdsWithUnreadNotifications(agentSlug: string, userId?: string, viewerId = userId): Promise<Set<string>> {
  const conditions = [
    eq(notifications.agentSlug, agentSlug),
    eq(notifications.isRead, false),
    inArray(notifications.type, [...USER_ACTIONABLE_NOTIFICATION_TYPES]),
    visibleTo(viewerId),
  ]

  if (userId) conditions.push(inArray(notifications.agentSlug, accessibleAgents(userId)))

  const rows = await db
    .select({ sessionId: notifications.sessionId })
    .from(notifications)
    .where(and(...conditions))

  return new Set(rows.map(r => r.sessionId))
}

/**
 * Batch version: get unread notification session IDs for multiple agents in a single query.
 * Returns a Map from agentSlug to Set of sessionIds with unread notifications.
 */
export async function getUnreadNotificationsByAgents(agentSlugs: string[], viewerId?: string): Promise<Map<string, Set<string>>> {
  if (agentSlugs.length === 0) return new Map()

  const rows = await db
    .select({ agentSlug: notifications.agentSlug, sessionId: notifications.sessionId })
    .from(notifications)
    .where(and(
      inArray(notifications.agentSlug, agentSlugs),
      eq(notifications.isRead, false),
      inArray(notifications.type, [...USER_ACTIONABLE_NOTIFICATION_TYPES]),
      visibleTo(viewerId),
    ))

  const result = new Map<string, Set<string>>()
  for (const row of rows) {
    let set = result.get(row.agentSlug)
    if (!set) { set = new Set(); result.set(row.agentSlug, set) }
    set.add(row.sessionId)
  }
  return result
}

export interface UnreadNotificationPreview {
  id: string
  sessionId: string
  type: NotificationType
  /** The start of the body, enough for one truncated line. */
  text: string
}

/**
 * The unread rows behind getUnreadNotificationsByAgents with the start of each
 * body, newest first per agent, so a list can show what the latest one says.
 */
export async function getUnreadNotificationPreviewsByAgents(agentSlugs: string[], viewerId?: string): Promise<Map<string, UnreadNotificationPreview[]>> {
  if (agentSlugs.length === 0) return new Map()

  const rows = await db
    .select({
      agentSlug: notifications.agentSlug,
      sessionId: notifications.sessionId,
      type: notifications.type,
      text: sql<string>`substr(${notifications.body}, 1, 200)`,
      id: notifications.id,
    })
    .from(notifications)
    .where(and(
      inArray(notifications.agentSlug, agentSlugs),
      eq(notifications.isRead, false),
      inArray(notifications.type, [...USER_ACTIONABLE_NOTIFICATION_TYPES]),
      visibleTo(viewerId),
    ))
    .orderBy(desc(notifications.createdAt))

  const result = new Map<string, UnreadNotificationPreview[]>()
  for (const { agentSlug, ...preview } of rows) {
    let list = result.get(agentSlug)
    if (!list) { list = []; result.set(agentSlug, list) }
    list.push(preview)
  }
  return result
}

/** A viewer's own unread mentions: the rows that draw an @ instead of a dot. */
function unreadMentionsOf(viewerId: string) {
  return and(
    eq(notifications.recipientUserId, viewerId),
    eq(notifications.type, 'session_mention'),
    eq(notifications.isRead, false),
  )
}

/** Sessions of an agent where the viewer was mentioned and has not looked yet. */
export async function getSessionIdsWithUnreadMentions(agentSlug: string, viewerId: string): Promise<Set<string>> {
  const rows = await db
    .select({ sessionId: notifications.sessionId })
    .from(notifications)
    .where(and(eq(notifications.agentSlug, agentSlug), unreadMentionsOf(viewerId)))
  return new Set(rows.map((row) => row.sessionId))
}

/** Batch version of getSessionIdsWithUnreadMentions, one query for many agents. */
export async function getUnreadMentionsByAgents(agentSlugs: string[], viewerId: string): Promise<Map<string, Set<string>>> {
  if (agentSlugs.length === 0) return new Map()
  const rows = await db
    .select({ agentSlug: notifications.agentSlug, sessionId: notifications.sessionId })
    .from(notifications)
    .where(and(inArray(notifications.agentSlug, agentSlugs), unreadMentionsOf(viewerId)))
  const result = new Map<string, Set<string>>()
  for (const row of rows) {
    let set = result.get(row.agentSlug)
    if (!set) { set = new Set(); result.set(row.agentSlug, set) }
    set.add(row.sessionId)
  }
  return result
}

/**
 * List unread notifications.
 * When userId is provided, only returns notifications for agents the user has access to.
 */
export async function listUnreadNotifications(limit: number = 50, userId?: string): Promise<Notification[]> {
  if (userId) {
    return db
      .select()
      .from(notifications)
      .where(and(eq(notifications.isRead, false), inArray(notifications.agentSlug, accessibleAgents(userId)), visibleTo(userId)))
      .orderBy(desc(notifications.createdAt))
      .limit(limit)
  }
  return db
    .select()
    .from(notifications)
    .where(eq(notifications.isRead, false))
    .orderBy(desc(notifications.createdAt))
    .limit(limit)
}

/**
 * Get a single notification by ID
 */
export async function getNotification(notificationId: string): Promise<Notification | null> {
  const results = await db
    .select()
    .from(notifications)
    .where(eq(notifications.id, notificationId))

  return results[0] || null
}

// ============================================================================
// Update Operations
// ============================================================================

/**
 * A session's waits are read together: each participant has their own row,
 * but the wait is the session's, and one of them dealing with it (opening the
 * session, or acting on its notification) deals with it for all.
 */
const WAITING: NotificationTypeName = 'session_waiting'

/**
 * Mark a notification as read, and with a wait the session's other waits.
 * Answers the notification's agent, taken from the write itself, or null when
 * there is no such notification.
 */
export async function markAsRead(notificationId: string, sourceClientId?: string): Promise<string | null> {
  const waitOf = (column: typeof notifications.sessionId | typeof notifications.agentSlug) =>
    inArray(column, db.select({ value: column }).from(notifications).where(and(eq(notifications.id, notificationId), eq(notifications.type, WAITING))))
  const result = await db
    .update(notifications)
    .set({
      isRead: true,
      readAt: new Date(),
    })
    .where(or(
      eq(notifications.id, notificationId),
      and(eq(notifications.isRead, false), eq(notifications.type, WAITING), waitOf(notifications.sessionId), waitOf(notifications.agentSlug)),
    ))
    .returning(changeAudience())

  publishChanges(result, sourceClientId)
  return result[0]?.agentSlug ?? null
}

/**
 * Mark all notifications for a session as read.
 * When userId is provided, only marks notifications for agents the user has
 * access to: the ones they see, and the session's waits, which are read together.
 */
export async function markSessionNotificationsRead(sessionId: string, userId?: string, sourceClientId?: string): Promise<number> {
  const conditions = [
    eq(notifications.sessionId, sessionId),
    eq(notifications.isRead, false),
  ]

  if (userId) conditions.push(inArray(notifications.agentSlug, accessibleAgents(userId)), or(visibleTo(userId), eq(notifications.type, WAITING))!)

  const result = await db
    .update(notifications)
    .set({
      isRead: true,
      readAt: new Date(),
    })
    .where(and(...conditions))
    .returning(changeAudience())

  publishChanges(result, sourceClientId)
  return result.length
}

/**
 * Mark all notifications as read.
 * When userId is provided, only marks notifications for agents the user has access to.
 * `types` narrows the write to those notification types (read-all on a filtered tab).
 */
export async function markAllAsRead(userId?: string, types?: readonly NotificationType[], sourceClientId?: string): Promise<number> {
  const result = await db
    .update(notifications)
    .set({
      isRead: true,
      readAt: new Date(),
    })
    .where(and(eq(notifications.isRead, false), visibleRows(userId), ofTypes(types)))
    .returning(changeAudience())
  publishChanges(result, sourceClientId)
  return result.length
}

// ============================================================================
// Delete Operations
// ============================================================================

/**
 * Delete a notification
 */
export async function deleteNotification(notificationId: string): Promise<boolean> {
  const result = await db
    .delete(notifications)
    .where(eq(notifications.id, notificationId))
    .returning(changeAudience())

  publishChanges(result)
  return result.length > 0
}

/**
 * Delete all notifications for the given session IDs.
 *
 * Used by session retention cleanup (SessionAutoDeleteMonitor) and manual
 * session deletion so that notification history does not retain rows pointing
 * at sessions that no longer exist. Notifications are stored in BOTH auth and
 * non-auth modes (userId is nullable), so callers should invoke this
 * unconditionally — not gated on auth mode.
 *
 * No-op (returns 0) when the input list is empty.
 */
export async function deleteNotificationsBySessionIds(agentSlug: string, sessionIds: string[]): Promise<number> {
  if (sessionIds.length === 0) return 0

  const result = await db
    .delete(notifications)
    .where(and(eq(notifications.agentSlug, agentSlug), inList(notifications.sessionId, sessionIds)))
    .returning(changeAudience())

  publishChanges(result)
  return result.length
}

/**
 * Delete the targeted rows a message made (its mentions), for a message that
 * never reached the transcript. Returns who each row was for.
 */
export async function deleteMessageNotifications(messageUuid: string): Promise<Array<{ recipientUserId: string; agentSlug: string; sessionId: string }>> {
  const rows = await db
    .select({ recipientUserId: notifications.recipientUserId, agentSlug: notifications.agentSlug, sessionId: notifications.sessionId })
    .from(notifications)
    .where(eq(notifications.messageUuid, messageUuid))
  if (rows.length === 0) return []
  await db.delete(notifications).where(eq(notifications.messageUuid, messageUuid))
  return rows.flatMap((row) => row.recipientUserId ? [{ ...row, recipientUserId: row.recipientUserId }] : [])
}

/**
 * Delete old notifications (older than specified days)
 */
export async function deleteOldNotifications(olderThanDays: number = 30): Promise<number> {
  const cutoffDate = new Date()
  cutoffDate.setDate(cutoffDate.getDate() - olderThanDays)

  const result = await db
    .delete(notifications)
    .where(lt(notifications.createdAt, cutoffDate))
    .returning(changeAudience())

  publishChanges(result)
  return result.length
}
