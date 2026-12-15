import { and, eq, notInArray, or, sql, type AnyColumn } from 'drizzle-orm'
import { db } from '@shared/lib/db'
import { inList } from '@shared/lib/db/bound-parameters'
import { user } from '@shared/lib/db/schema'
import { getUserImage, type UserImageFields } from '@shared/lib/user-profile-schema'
import { personColorOf } from '@shared/lib/person-color'

export function userProfileFields() {
  return {
    id: user.id, name: user.name, email: user.email,
    image: user.image, avatarOverride: user.avatarOverride, avatarColor: user.avatarColor, status: user.status,
  }
}

type ProfileRow = Pick<typeof user.$inferSelect, keyof ReturnType<typeof userProfileFields>>
export type UserSenderSource = { id: string; name: string; avatarColor?: string | null } & UserImageFields

/** The existing live-message/typing summary intentionally excludes email. */
export function toUserSender(profile: UserSenderSource) {
  return { id: profile.id, name: profile.name, image: getUserImage(profile), avatarColor: personColorOf(profile.avatarColor) }
}

/** `invited`: someone shared with or mentioned before joining (team directories); only present when true. */
export function toUserProfile(profile: ProfileRow) {
  return { ...toUserSender(profile), email: profile.email, ...(profile.status === 'invited' ? { invited: true as const } : {}) }
}

/** Internal read API: callers authorize IDs through their agent/session first. */
export async function getUserSummaries(userIds: readonly string[]) {
  const ids = [...new Set(userIds)]
  const profiles = ids.length
    ? await db.select(userProfileFields()).from(user).where(inList(user.id, ids)).all()
    : []
  return new Map(profiles.map(profile => [profile.id, toUserProfile(profile)]))
}

export async function userExists(userId: string): Promise<boolean> {
  return !!(await db.select({ id: user.id }).from(user).where(eq(user.id, userId)).get())
}

/** Callers authorize directory access and supply users to exclude. */
export async function searchUserSummaries(query: string | undefined, excludeIds: readonly string[]) {
  // SQLite LIKE is case-insensitive. Treat %, _ and backslash as literals.
  const escaped = query?.trim().replace(/[\\%_]/g, '\\$&') ?? ''
  const matchesQuery = (column: AnyColumn) =>
    sql`${column} LIKE ${`%${escaped}%`} ESCAPE '\\'`
  const profiles = await db.select(userProfileFields()).from(user).where(and(
    // Exclude before limiting, so existing members don't consume result slots.
    excludeIds.length ? notInArray(user.id, [...excludeIds]) : undefined,
    escaped ? or(matchesQuery(user.name), matchesQuery(user.email)) : undefined,
  )).limit(50).all()
  return profiles.map(toUserProfile)
}
