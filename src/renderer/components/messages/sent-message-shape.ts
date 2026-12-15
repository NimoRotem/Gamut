/**
 * The measures of a person's sent message in a shared agent, as the iOS app
 * draws it. The message row and the typing bubble both read them, so a message
 * lands exactly where its sender's typing bubble was.
 */

/** The sender's avatar beside their message. */
export const SENDER_AVATAR_SIZE = 28
export const SENDER_AVATAR_GAP = 8
/** The name over the bubble stops short of the avatar and the bubble's rounded corner. */
export const SENDER_NAME_INSET = SENDER_AVATAR_SIZE + SENDER_AVATAR_GAP + 14
/** A sent message's padding and fill, in light and dark. */
export const SENT_MESSAGE_BUBBLE_CLASS = 'px-4 py-2 bg-zinc-100 dark:bg-zinc-800/70'
