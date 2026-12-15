import { cn } from '@shared/lib/utils'
import { UserAvatarStack } from '@renderer/components/ui/user-avatar-stack'
import { describeTypingUsers, type TypingUser } from '@renderer/lib/typing-users'
import { SENDER_AVATAR_GAP, SENDER_AVATAR_SIZE, SENDER_NAME_INSET, SENT_MESSAGE_BUBBLE_CLASS } from './sent-message-shape'

/** Circles beside the bubble at most: faces, and "+N" as the last when not everyone fits. */
const MAX_CIRCLES = 3
/** The `lg` avatar stack's overlap and the gap it cuts between circles (user-avatar-stack.tsx). */
const STACK_OVERLAP = 6
const STACK_CUTOUT_GAP = 1.5

// Cuts the "+N" circle's outline out of the last face, as the stack cuts each
// face for the next one, so the row's own surface shows between them.
const COUNT_CUTOUT_RADIUS = SENDER_AVATAR_SIZE / 2 + STACK_CUTOUT_GAP
const COUNT_CUTOUT_MASK = `radial-gradient(circle at calc(100% + ${SENDER_AVATAR_SIZE / 2 - STACK_OVERLAP}px) 50%, transparent ${COUNT_CUTOUT_RADIUS}px, #000 ${COUNT_CUTOUT_RADIUS + 0.5}px)`

function TypingDots() {
  return (
    // As tall as one line of a message, so the bubble is as tall as a one-line message.
    <span className="flex h-6 items-center gap-1 text-muted-foreground">
      <span data-testid="typing-dot" className="typing-dot size-[5px] rounded-full bg-current" />
      <span data-testid="typing-dot" className="typing-dot size-[5px] rounded-full bg-current" />
      <span data-testid="typing-dot" className="typing-dot size-[5px] rounded-full bg-current" />
    </span>
  )
}

/**
 * The people typing in a shared session, drawn as a sent message's row (the
 * same margins, name line, fill and avatar place as message-item.tsx): one
 * bubble with three dots, and the typists' avatars overlapped beside it.
 * Decorative for assistive technology: `TypingAnnouncement` says who is typing.
 *
 * `typingUsers` is everyone but the reader, in the order they started.
 */
export function TypingBubble({ typingUsers }: { typingUsers: readonly TypingUser[] }) {
  if (typingUsers.length === 0) return null
  const faces = typingUsers.length > MAX_CIRCLES ? typingUsers.slice(0, MAX_CIRCLES - 1) : typingUsers
  const notDrawn = typingUsers.length - faces.length
  return (
    <div
      data-testid="typing-indicator"
      aria-hidden="true"
      className="typing-bubble-enter group/typing flex flex-row-reverse gap-3 !my-6"
    >
      <div className="flex min-w-0 max-w-[80%] flex-1 flex-col items-end gap-2">
        {/* Who it is, shown as a message shows its sender: on hover, and always
            on touch screens. The line is held either way, so nothing moves.
            Neutral text, never a person's color. */}
        <span
          className="-mb-[5px] max-w-full truncate text-xs text-muted-foreground opacity-0 transition-opacity group-hover/typing:opacity-100 touch:opacity-100"
          style={{ marginRight: SENDER_NAME_INSET }}
          data-testid="typing-names"
        >
          {describeTypingUsers(typingUsers)}
        </span>
        <div className="flex max-w-full items-end" style={{ gap: SENDER_AVATAR_GAP }}>
          <div className={cn('rounded-card', SENT_MESSAGE_BUBBLE_CLASS)}>
            <TypingDots />
          </div>
          <span className="flex shrink-0 items-center">
            {/* The stack draws exactly these faces. Its own overflow circle
                gives the total; here the circle says how many are not drawn. */}
            <span className="flex" style={notDrawn > 0 ? { maskImage: COUNT_CUTOUT_MASK } : undefined}>
              <UserAvatarStack users={faces} maxFaces={faces.length} size="lg" />
            </span>
            {notDrawn > 0 && (
              <span
                className="inline-flex shrink-0 items-center justify-center rounded-full bg-zinc-200 px-[3px] text-[11px] font-medium leading-none tabular-nums text-foreground dark:bg-zinc-700"
                style={{ minWidth: SENDER_AVATAR_SIZE, height: SENDER_AVATAR_SIZE, marginLeft: -STACK_OVERLAP }}
                data-testid="typing-more"
              >
                +{notDrawn}
              </span>
            )}
          </span>
        </div>
      </div>
    </div>
  )
}

/**
 * Says who is typing to a screen reader, once each time the people change. It
 * stays mounted while empty: a live region that appears with its text already
 * in it is not reliably read. Keep it outside the message log, which is a live
 * region of its own and would read the text a second time.
 */
export function TypingAnnouncement({ typingUsers }: { typingUsers: readonly TypingUser[] }) {
  return (
    <div role="status" aria-live="polite" className="sr-only" data-testid="typing-announcement">
      {describeTypingUsers(typingUsers)}
    </div>
  )
}
