import type { PersonColor } from '@shared/lib/person-color'

/** Someone typing in a shared session, as the `user_typing` event carries them. */
export interface TypingUser {
  id: string
  name?: string
  image?: string | null
  avatarColor?: PersonColor
}

/**
 * How long a person stays in the list after their last `user_typing` event.
 * The composer reports at most once every 3 seconds while its owner types, so
 * five seconds bridges two reports and a person never blinks between them.
 */
export const TYPING_EXPIRY_MS = 5000

/**
 * Adds a person, or refreshes them in place. The list stays in the order
 * people started typing, so nobody changes place while they type. Returns the
 * same list when the person is already in it unchanged, which is what every
 * report after their first is: nothing has to draw again for it.
 */
export function withTypingUser(typingUsers: readonly TypingUser[], sender: TypingUser): readonly TypingUser[] {
  const known = typingUsers.find((typist) => typist.id === sender.id)
  if (!known) return [...typingUsers, sender]
  const unchanged = known.name === sender.name && known.image === sender.image && known.avatarColor === sender.avatarColor
  return unchanged ? typingUsers : typingUsers.map((typist) => (typist === known ? sender : typist))
}

/** Removes one person and leaves everyone else. Returns the same list when they were not in it. */
export function withoutTypingUser<T extends TypingUser>(typingUsers: readonly T[], userId: string | undefined): readonly T[] {
  return typingUsers.some((typist) => typist.id === userId)
    ? typingUsers.filter((typist) => typist.id !== userId)
    : typingUsers
}

/**
 * The sentence a screen reader hears and a hover shows: full names for up to
 * three people, then the first two and a count. Empty when nobody is typing.
 */
export function describeTypingUsers(typingUsers: readonly TypingUser[]): string {
  const names = typingUsers.map((typist) => typist.name?.trim() || 'Someone')
  if (names.length === 0) return ''
  if (names.length === 1) return `${names[0]} is typing`
  if (names.length === 2) return `${names[0]} and ${names[1]} are typing`
  if (names.length === 3) return `${names[0]}, ${names[1]} and ${names[2]} are typing`
  return `${names[0]}, ${names[1]} and ${names.length - 2} others are typing`
}
